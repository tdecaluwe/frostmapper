// Persistent stores for tile levels (graph.js): records {version, value,
// bytes, owners} by key. IndexedDBStore for the app, MemoryStore for tests
// (and as a stand-in where IndexedDB is unavailable).
//
// Ownership: a record's `owners` maps each owner (e.g. a map layer) that
// used it to when it last did. Owners have their own policies ({maximum}
// records, most recently used kept; the store's `maximum` for owners without
// one). Pruning or clearing removes an owner from records; a record is
// deleted once no owner is left. Records stored without an owner belong to
// '' (anonymous).
//
// A store's `name` identifies its records across tabs (graph.js announces
// changes by it); a store without one is private to its tab.
export const ANONYMOUS=''
const TOUCH_MS=5000,PRUNE_EVERY=32

// Shared by both stores: ownership bookkeeping over plain records.
class Ownership{
 // flush(): the store's, writing the batched touches.
 constructor({maximum=Infinity,now=()=>Date.now(),flush,touchMs=TOUCH_MS}){this.maximum=maximum;this.now=now;this.flushStore=flush;this.touchMs=touchMs;this.policies=new Map();this.touches=new Map();this.timer=null;this.writes=0}
 /** owner's policy: {maximum} (Infinity: keep everything it used). */
 setPolicy(owner,policy){this.policies.set(owner,policy)}
 limit(owner){return this.policies.get(owner)?.maximum??this.maximum}
 limited(){return Number.isFinite(this.maximum)||[...this.policies.values()].some(policy=>Number.isFinite(policy.maximum))}
 /** Records `owner` used `key` now; written in batches. */
 touch(key,owner=ANONYMOUS){
  if(!this.touches.has(key))this.touches.set(key,new Set())
  this.touches.get(key).add(owner)
  if(!this.timer){this.timer=setTimeout(()=>{this.timer=null;this.flushStore().catch(()=>{})},this.touchMs);this.timer.unref?.()}
 }
 /** Counts `n` writes; whether a prune is due (every PRUNE_EVERY writes). */
 async wrote(n){if(!this.limited())return false;const before=this.writes;this.writes+=n;return Math.floor(before/PRUNE_EVERY)!==Math.floor(this.writes/PRUNE_EVERY)}
 takeTouches(){const touches=this.touches;this.touches=new Map();clearTimeout(this.timer);this.timer=null;return touches}
 // The records to change so each owner keeps at most its limit: [{id, owners}]
 // (owners null: delete), from [{id, owners}].
 pruning(records){
  const byOwner=new Map()
  for(const record of records)for(const [owner,time] of Object.entries(record.owners??{[ANONYMOUS]:0})){if(!byOwner.has(owner))byOwner.set(owner,[]);byOwner.get(owner).push([time,record])}
  const changed=new Map()
  for(const [owner,used] of byOwner){
   const limit=this.limit(owner);if(used.length<=limit)continue
   used.sort((a,b)=>a[0]-b[0])
   for(const [,record] of used.slice(0,used.length-limit)){
    const owners=changed.get(record.id)??{...(record.owners??{[ANONYMOUS]:0})}
    delete owners[owner];changed.set(record.id,owners)
   }
  }
  return [...changed].map(([id,owners])=>({id,owners:Object.keys(owners).length?owners:null}))
 }
}
const withOwners=(owners,list,time)=>{const result={...(owners??{})};for(const owner of list)result[owner]=time;return result}
const ownerList=owner=>owner===undefined||owner===null?[ANONYMOUS]:[].concat(owner)

export class MemoryStore{
 constructor({name=null,maximum=Infinity,now,touchMs}={}){this.records=new Map();this.name=name;this.ownership=new Ownership({maximum,now,touchMs,flush:()=>this.flush()})}
 async get(key){return this.records.get(key)}
 /** Stores a record; `owner` (one or several) are added to its owners. */
 async put(key,record,{owner}={}){
  const time=this.ownership.now()
  this.records.set(key,{...record,owners:withOwners(this.records.get(key)?.owners,ownerList(owner),time)})
  if(this.ownership.limited()&&++this.ownership.writes%PRUNE_EVERY===0)await this.prune()
 }
 /** Stores several records ([{key, version, value, bytes}]) at once. */
 async putMany(entries,{owner}={}){
  const time=this.ownership.now(),list=ownerList(owner)
  for(const {key,...record} of entries)this.records.set(key,{...record,owners:withOwners(this.records.get(key)?.owners,list,time)})
  if(await this.ownership.wrote(entries.length))await this.prune()
 }
 touch(key,owner){this.ownership.touch(key,owner)}
 async flush(){
  const time=this.ownership.now()
  for(const [key,owners] of this.ownership.takeTouches()){const record=this.records.get(key);if(record)record.owners=withOwners(record.owners,owners,time)}
 }
 setPolicy(owner,policy){this.ownership.setPolicy(owner,policy)}
 async delete(key){this.records.delete(key)}
 async clear(){this.records.clear()}
 async prune(){
  await this.flush()
  for(const {id,owners} of this.ownership.pruning([...this.records].map(([id,record])=>({id,owners:record.owners}))))
   if(owners)this.records.get(id).owners=owners;else this.records.delete(id)
 }
 /** Removes `owner` from every record; returns the keys deleted (no owner left). */
 async clearOwner(owner){
  await this.flush();const removed=[]
  for(const [key,record] of this.records){if(!record.owners||!(owner in record.owners))continue;delete record.owners[owner];if(!Object.keys(record.owners).length){this.records.delete(key);removed.push(key)}}
  return removed
 }
 /** {bytes, entries, owners: {owner: {bytes, entries}}} */
 async usage(){await this.flush();return usageOf(this.records.values())}
 /** Keys `owner` holds, with their bytes: [{key, bytes}]. */
 async owned(owner){await this.flush();return [...this.records].filter(([,record])=>record.owners&&owner in record.owners).map(([key,record])=>({key,bytes:record.bytes||0}))}
 /** Removes `owner` from one record (deleted if no owner is left); true when deleted. */
 async release(key,owner){
  const record=this.records.get(key);if(!record?.owners||!(owner in record.owners))return false
  delete record.owners[owner]
  if(Object.keys(record.owners).length)return false
  this.records.delete(key);return true
 }
 async keys(start=''){return [...this.records.keys()].filter(key=>key.startsWith(start)).sort()}
}
/** The owner a claim counts for in usage: a layer's offline download
 * ('offline:<layer>') counts with the layer. */
export const ownerFamily=owner=>owner.startsWith('offline:')?owner.slice(8):owner
/** Usage over records, in total and by owner (families: ownerFamily):
 * {bytes, entries, owners: {owner: {bytes, entries, sharedBytes}}},
 * sharedBytes being in records other owners have too. */
export function usageOf(records){
 let bytes=0,entries=0;const owners={}
 for(const record of records){
  bytes+=record.bytes||0;entries++
  const list=[...new Set(Object.keys(record.owners??{[ANONYMOUS]:0}).map(ownerFamily))]
  for(const owner of list){const own=owners[owner]??={bytes:0,entries:0,sharedBytes:0};own.bytes+=record.bytes||0;own.entries++;if(list.length>1)own.sharedBytes+=record.bytes||0}
 }
 return {bytes,entries,owners}
}

// One object store per database holds several levels, told apart by a key
// prefix. Records are {id, version, value, bytes, owners}.
export class IndexedDBStore{
 // implementation, keyRange and now can be replaced (tests use an in-memory
 // IndexedDB and a controlled clock).
 constructor({database,store='tiles',prefix,maximum=Infinity,implementation=globalThis.indexedDB,keyRange=globalThis.IDBKeyRange,now=()=>Date.now(),touchMs}){
  Object.assign(this,{database,store,prefix,implementation,keyRange});this.opening=null
  this.ownership=new Ownership({maximum,now,touchMs,flush:()=>this.flush()})
  this.name=`${database}/${store}/${prefix}`
 }
 get maximum(){return this.ownership.maximum}
 id(key){return `${this.prefix}/${key}`}
 /** Where the records are, for reading them elsewhere (e.g. a worker). */
 location(){return {database:this.database,store:this.store,prefix:this.prefix}}
 open(){
  return this.opening??=new Promise((resolve,reject)=>{
   if(!this.implementation){resolve(null);return}
   const request=this.implementation.open(this.database,1)
   request.onupgradeneeded=()=>{const db=request.result;if(!db.objectStoreNames.contains(this.store))db.createObjectStore(this.store,{keyPath:'id'})}
   request.onsuccess=()=>{const db=request.result;db.onversionchange=()=>{db.close();this.opening=null};resolve(db)}
   request.onerror=()=>{this.opening=null;reject(request.error)}
   request.onblocked=()=>{this.opening=null;reject(new Error('IndexedDB blocked'))}
  })
 }
 async transaction(mode,work){
  const db=await this.open();if(!db)return undefined
  return new Promise((resolve,reject)=>{
   const tx=db.transaction(this.store,mode);let result
   work(tx.objectStore(this.store),value=>{result=value})
   tx.oncomplete=()=>resolve(result);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error??new Error('Transaction aborted'))
  })
 }
 async get(key){
  const record=await this.transaction('readonly',(store,done)=>{const request=store.get(this.id(key));request.onsuccess=()=>done(request.result)})
  return record&&{version:record.version,value:record.value,bytes:record.bytes,owners:record.owners}
 }
 /** Stores a record; `owner` (one or several) are added to its owners. */
 async put(key,{version,value,bytes},{owner}={}){
  const time=this.ownership.now(),list=ownerList(owner)
  await this.transaction('readwrite',store=>{
   const request=store.get(this.id(key))
   request.onsuccess=()=>store.put({id:this.id(key),version,value,bytes,owners:withOwners(request.result?.owners,list,time)})
  })
  if(this.ownership.limited()&&++this.ownership.writes%PRUNE_EVERY===0)await this.prune()
 }
 /** Stores several records ([{key, version, value, bytes}]) in one transaction. */
 async putMany(entries,{owner}={}){
  if(!entries.length)return
  const time=this.ownership.now(),list=ownerList(owner)
  await this.transaction('readwrite',store=>{
   for(const {key,version,value,bytes} of entries){
    const id=this.id(key),request=store.get(id)
    request.onsuccess=()=>store.put({id,version,value,bytes,owners:withOwners(request.result?.owners,list,time)})
   }
  })
  if(await this.ownership.wrote(entries.length))await this.prune()
 }
 touch(key,owner){this.ownership.touch(key,owner)}
 /** Writes the batched touches. */
 async flush(){
  const touches=this.ownership.takeTouches();if(!touches.size)return
  const time=this.ownership.now()
  await this.transaction('readwrite',store=>{
   for(const [key,owners] of touches){const request=store.get(this.id(key));request.onsuccess=()=>{const record=request.result;if(record){record.owners=withOwners(record.owners,owners,time);store.put(record)}}}
  })
  if(this.ownership.limited()&&++this.ownership.writes%PRUNE_EVERY===0)await this.prune()
 }
 setPolicy(owner,policy){this.ownership.setPolicy(owner,policy)}
 async delete(key){await this.transaction('readwrite',store=>store.delete(this.id(key)))}
 range(start=''){const from=this.id(start);return this.keyRange.bound(from,from+'￿')}
 async clear(){this.ownership.takeTouches();await this.transaction('readwrite',store=>store.delete(this.range()))}
 /** This level's keys starting with `start`, in order (without loading values). */
 async keys(start=''){
  const keys=await this.transaction('readonly',(store,done)=>{
   const found=[],request=(store.openKeyCursor??store.openCursor).call(store,this.range(start))
   request.onsuccess=()=>{const cursor=request.result;if(!cursor){done(found);return}found.push(String(cursor.primaryKey).slice(this.prefix.length+1));cursor.continue()}
  })
  return keys??[]
 }
 // Every record of this level: [{id, owners, bytes}] (values not kept).
 async records(){
  return await this.transaction('readonly',(store,done)=>{
   const found=[],request=store.openCursor(this.range())
   request.onsuccess=()=>{const cursor=request.result;if(!cursor){done(found);return}const {id,owners,bytes}=cursor.value;found.push({id,owners,bytes});cursor.continue()}
  })??[]
 }
 /** {bytes, entries, owners: {owner: {bytes, entries}}} */
 async usage(){
  // Unknown (not zero) without IndexedDB.
  if(!await this.open().catch(()=>null))return undefined
  await this.flush();return usageOf(await this.records())
 }
 /** Keys `owner` holds, with their bytes: [{key, bytes}]. */
 async owned(owner){
  await this.flush()
  return (await this.records()).filter(record=>record.owners&&owner in record.owners).map(record=>({key:record.id.slice(this.prefix.length+1),bytes:record.bytes||0}))
 }
 /** Removes `owner` from one record (deleted if no owner is left); true when deleted. */
 async release(key,owner){
  await this.flush()
  return await this.transaction('readwrite',(store,done)=>{
   const request=store.get(this.id(key))
   request.onsuccess=()=>{
    const record=request.result;if(!record?.owners||!(owner in record.owners)){done(false);return}
    delete record.owners[owner]
    if(Object.keys(record.owners).length){store.put(record);done(false)}else{store.delete(record.id);done(true)}
   }
  })??false
 }
 // Removes owners beyond their limits from their least recently used records.
 async prune(){
  const changes=this.ownership.pruning(await this.records());if(!changes.length)return
  await this.transaction('readwrite',store=>{
   for(const {id,owners} of changes){
    if(!owners){store.delete(id);continue}
    const request=store.get(id);request.onsuccess=()=>{const record=request.result;if(record){record.owners=owners;store.put(record)}}
   }
  })
 }
 /** Removes `owner` from every record; returns the keys deleted (no owner left). */
 async clearOwner(owner){
  await this.flush()
  const removed=await this.transaction('readwrite',(store,done)=>{
   const keys=[],request=store.openCursor(this.range())
   request.onsuccess=()=>{
    const cursor=request.result;if(!cursor){done(keys);return}
    const record=cursor.value
    if(record.owners&&owner in record.owners){
     delete record.owners[owner]
     if(Object.keys(record.owners).length)cursor.update(record);else{cursor.delete();keys.push(record.id.slice(this.prefix.length+1))}
    }
    cursor.continue()
   }
  })
  return removed??[]
 }
}
