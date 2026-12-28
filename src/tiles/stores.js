// Persistent stores for tile levels (graph.js): records {version, value,
// bytes, owners} by key. IndexedDBStore for the app, MemoryStore for tests
// (and as a stand-in where IndexedDB is unavailable).
//
// Ownership: a record's `owners` maps each owner (e.g. a map layer) that
// used it to when it last did. Owners have their own policies ({maximum}
// records and `bytes` (the records' own), most recently used kept, or with `by: 'cost'` the dearest to
// recompute, weighed against disuse (GreedyDual: a record's priority is the
// policy's floor when it was last used plus its own `cost`; the lowest goes
// first and the floor rises to it); the store's `maximum` for owners without
// one). Pruning or clearing removes an owner from records; a record is
// deleted once no owner is left. Records stored without an owner belong to
// '' (anonymous).
//
// A store's `name` identifies its records across tabs (graph.js announces
// changes by it); a store without one is private to its tab.
export const ANONYMOUS=''
const TOUCH_MS=5000,PRUNE_EVERY=32
const MAX_BATCH_READS=8,READ_BATCH_MS=1

// Shared by both stores: ownership bookkeeping over plain records.
class Ownership{
 // flush(): the store's, writing the batched touches.
 constructor({maximum=Infinity,now=()=>Date.now(),flush,touchMs=TOUCH_MS}){this.maximum=maximum;this.now=now;this.flushStore=flush;this.touchMs=touchMs;this.policies=new Map();this.touches=new Map();this.timer=null;this.writes=0}
 /** owner's policy: {maximum, bytes, by}: at most `maximum` records and `bytes` bytes (Infinity: keep everything it used; by 'cost': GreedyDual over the records' `cost`, not the least recently used). */
 setPolicy(owner,policy){this.policies.set(owner,policy)}
 // What a use of a record of `cost` writes as its owner's value: the time, or (by 'cost') the policy's floor plus the cost.
 stamp(cost,time){return owner=>this.policies.get(owner)?.by==='cost'?(this.policies.get(owner).floor??0)+(cost??0):time}
 limit(owner){return this.policies.get(owner)?.maximum??this.maximum}
 limited(){return Number.isFinite(this.maximum)||[...this.policies.values()].some(policy=>Number.isFinite(policy.maximum)||Number.isFinite(policy.bytes))}
 /** Records `owner` used `key` now; written in batches. */
 touch(key,owner=ANONYMOUS){
  if(!this.touches.has(key))this.touches.set(key,new Set())
  this.touches.get(key).add(owner)
  if(!this.timer){this.timer=setTimeout(()=>{this.timer=null;this.flushStore().catch(()=>{})},this.touchMs);this.timer.unref?.()}
 }
 takeTouches(){const touches=this.touches;this.touches=new Map();clearTimeout(this.timer);this.timer=null;return touches}
 // The records to change so each owner keeps at most its limit: [{id, owners}]
 // (owners null: delete), from [{id, owners}].
 pruning(records){
  const byOwner=new Map()
  for(const record of records)for(const [owner,time] of Object.entries(record.owners??{[ANONYMOUS]:0})){if(!byOwner.has(owner))byOwner.set(owner,[]);byOwner.get(owner).push([time,record])}
  const changed=new Map()
  for(const [owner,used] of byOwner){
   const policy=this.policies.get(owner),limit=this.limit(owner),room=policy?.bytes??Infinity
   let total=0;for(const [,record] of used)total+=record.bytes??0
   if(used.length<=limit&&total<=room)continue
   used.sort((a,b)=>a[0]-b[0])
   let count=0;while(count<used.length&&(used.length-count>limit||total>room)){total-=used[count][1].bytes??0;count++}
   const dropped=used.slice(0,count)
   // By 'cost' the value is the priority; the floor, never above any kept priority, rises to the last one dropped.
   if(policy?.by==='cost')policy.floor=Math.max(policy.floor??0,used[0][0],dropped[dropped.length-1][0])
   for(const [,record] of dropped){
    const owners=changed.get(record.id)??{...(record.owners??{[ANONYMOUS]:0})}
    delete owners[owner];changed.set(record.id,owners)
   }
  }
  return [...changed].map(([id,owners])=>({id,owners:Object.keys(owners).length?owners:null}))
 }
}
const withOwners=(owners,list,stamp)=>{const result={...(owners??{})};for(const owner of list)result[owner]=stamp(owner);return result}
const ownerList=owner=>owner===undefined||owner===null?[ANONYMOUS]:[].concat(owner)

export class MemoryStore{
 constructor({name=null,maximum=Infinity,now,touchMs}={}){this.records=new Map();this.name=name;this.ownership=new Ownership({maximum,now,touchMs,flush:()=>this.flush()})}
 async get(key){return this.records.get(key)}
 /** Stores a record; `owner` (one or several) are added to its owners. */
 async put(key,record,{owner}={}){
  const time=this.ownership.now()
  this.records.set(key,{...record,owners:withOwners(this.records.get(key)?.owners,ownerList(owner),this.ownership.stamp(record.cost,time))})
  if(this.ownership.limited()&&++this.ownership.writes%PRUNE_EVERY===0)await this.prune()
 }
 touch(key,owner){this.ownership.touch(key,owner)}
 async flush(){
  const time=this.ownership.now()
  for(const [key,owners] of this.ownership.takeTouches()){const record=this.records.get(key);if(record)record.owners=withOwners(record.owners,owners,this.ownership.stamp(record.cost,time))}
 }
 setPolicy(owner,policy){this.ownership.setPolicy(owner,policy)}
 async delete(key){this.records.delete(key)}
 async clear(){this.records.clear()}
 async prune(){
  await this.flush()
  for(const {id,owners} of this.ownership.pruning([...this.records].map(([id,record])=>({id,owners:record.owners,cost:record.cost,bytes:record.bytes}))))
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
// prefix. Records are split in two object stores with the same keys: the
// store itself holds {id, version, value, bytes}, and its meta store
// (metaStoreName) the bookkeeping {id, version, bytes, cost, owners}. Pruning,
// usage and ownership read only the meta store, so their cost does not grow
// with the size of the values (tiles of 50 KB and more: a gigabyte of offline
// tiles used to be read in full on every prune).
// Version 1 databases kept everything in one record; the upgrade to version 2
// writes the meta records once (the old records keep their stale `owners`,
// which nothing reads any more).
export const DATABASE_VERSION=2
export const metaStoreName=store=>`${store}-meta`
export class IndexedDBStore{
 // implementation, keyRange and now can be replaced (tests use an in-memory
 // IndexedDB and a controlled clock).
 constructor({database,store='tiles',prefix,maximum=Infinity,implementation=globalThis.indexedDB,keyRange=globalThis.IDBKeyRange,now=()=>Date.now(),touchMs,batchReads=false}){
  Object.assign(this,{database,store,prefix,implementation,keyRange});this.meta=metaStoreName(store);this.opening=null
  this.ownership=new Ownership({maximum,now,touchMs,flush:()=>this.flush()})
  this.name=`${database}/${store}/${prefix}`
  this.pendingReads=batchReads?[]:null
  this.readTimer=null
 }
 get maximum(){return this.ownership.maximum}
 id(key){return `${this.prefix}/${key}`}
 /** Where the records are, for reading them elsewhere (e.g. a worker). */
 location(){return {database:this.database,store:this.store,prefix:this.prefix}}
 open(){
  return this.opening??=new Promise((resolve,reject)=>{
   if(!this.implementation){resolve(null);return}
   const request=this.implementation.open(this.database,DATABASE_VERSION)
   request.onupgradeneeded=event=>{
    const db=request.result,tx=request.transaction
    for(const name of [...db.objectStoreNames])if(!name.endsWith('-meta')&&!db.objectStoreNames.contains(metaStoreName(name))){db.createObjectStore(metaStoreName(name),{keyPath:'id'});migrate(tx.objectStore(name),tx.objectStore(metaStoreName(name)))}
    if(!db.objectStoreNames.contains(this.store))db.createObjectStore(this.store,{keyPath:'id'})
    if(!db.objectStoreNames.contains(this.meta))db.createObjectStore(this.meta,{keyPath:'id'})
   }
   request.onsuccess=()=>{const db=request.result;db.onversionchange=()=>{db.close();this.opening=null};resolve(db)}
   request.onerror=()=>{this.opening=null;reject(request.error)}
   request.onblocked=()=>{this.opening=null;reject(new Error('IndexedDB blocked'))}
  })
 }
 // work(store, done, meta): the object store and its meta store, in one transaction.
 async transaction(mode,work){
  const db=await this.open();if(!db)return undefined
  return new Promise((resolve,reject)=>{
   const tx=db.transaction([this.store,this.meta],mode);let result
   work(tx.objectStore(this.store),value=>{result=value},tx.objectStore(this.meta))
   tx.oncomplete=()=>resolve(result);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error??new Error('Transaction aborted'))
  })
 }
 async get(key){
  if(!this.pendingReads){
   const [record]=await this.readRecords([key])
   return record
  }
  return new Promise((resolve,reject)=>{
   this.pendingReads.push({key,resolve,reject})
   if(this.pendingReads.length===MAX_BATCH_READS)this.dispatchReads()
   else this.readTimer??=setTimeout(()=>this.dispatchReads(),READ_BATCH_MS)
  })
 }
 dispatchReads(){
  if(!this.pendingReads?.length)return
  clearTimeout(this.readTimer);this.readTimer=null
  const reads=this.pendingReads.splice(0)
  // A failed read rejects its own callers. A later write can still proceed.
  return this.readRecords(reads.map(({key})=>key)).then(records=>{
   reads.forEach(({resolve},i)=>resolve(records[i]))
  },async error=>{
   if(reads.length===1){reads[0].reject(error);return}
   // Recover each result independently if the batched transaction aborts.
   await Promise.all(reads.map(async ({key,resolve,reject})=>{
    try{const [record]=await this.readRecords([key]);resolve(record)}
    catch(failure){reject(failure)}
   }))
  })
 }
 async readRecords(keys){
  const found=keys.map(()=>({}))
  await this.transaction('readonly',(store,done,meta)=>{
   for(const [i,key] of keys.entries()){
    const id=this.id(key)
    const record=store.get(id),info=meta.get(id)
    record.onsuccess=()=>{found[i].record=record.result}
    info.onsuccess=()=>{found[i].info=info.result}
   }
  })
  return found.map(({record,info})=>record&&{
   version:info?.version??record.version,value:record.value,bytes:info?.bytes??record.bytes,owners:info?.owners,
  })
 }
 /** Stores a record; `owner` (one or several) are added to its owners. */
 async put(key,{version,value,bytes,cost},{owner}={}){
  const time=this.ownership.now(),list=ownerList(owner),id=this.id(key)
  // Start any queued read transaction before starting this write.
  this.dispatchReads()
  await this.transaction('readwrite',(store,done,meta)=>{
   store.put({id,version,value,bytes})
   const request=meta.get(id)
   request.onsuccess=()=>meta.put({id,version,bytes,...cost===undefined?{}:{cost},owners:withOwners(request.result?.owners,list,this.ownership.stamp(cost,time))})
  })
  if(this.ownership.limited()&&++this.ownership.writes%PRUNE_EVERY===0)await this.prune()
 }
 touch(key,owner){this.ownership.touch(key,owner)}
 /** Writes the batched touches. */
 async flush(){
  const touches=this.ownership.takeTouches();if(!touches.size)return
  const time=this.ownership.now()
  this.dispatchReads()
  await this.transaction('readwrite',(store,done,meta)=>{
   for(const [key,owners] of touches){const request=meta.get(this.id(key));request.onsuccess=()=>{const record=request.result;if(record){record.owners=withOwners(record.owners,owners,this.ownership.stamp(record.cost,time));meta.put(record)}}}
  })
  if(this.ownership.limited()&&++this.ownership.writes%PRUNE_EVERY===0)await this.prune()
 }
 setPolicy(owner,policy){this.ownership.setPolicy(owner,policy)}
 async delete(key){this.dispatchReads();await this.transaction('readwrite',(store,done,meta)=>{store.delete(this.id(key));meta.delete(this.id(key))})}
 range(start=''){const from=this.id(start);return this.keyRange.bound(from,from+'￿')}
 async clear(){this.ownership.takeTouches();this.dispatchReads();await this.transaction('readwrite',(store,done,meta)=>{store.delete(this.range());meta.delete(this.range())})}
 /** This level's keys starting with `start`, in order (without loading values). */
 async keys(start=''){
  const keys=await this.transaction('readonly',(store,done)=>{
   const found=[],request=(store.openKeyCursor??store.openCursor).call(store,this.range(start))
   request.onsuccess=()=>{const cursor=request.result;if(!cursor){done(found);return}found.push(String(cursor.primaryKey).slice(this.prefix.length+1));cursor.continue()}
  })
  return keys??[]
 }
 // Every record of this level: [{id, owners, bytes, cost}], from the meta store (values are not read).
 async records(){
  return await this.transaction('readonly',(store,done,meta)=>{
   const found=[],request=meta.openCursor(this.range())
   request.onsuccess=()=>{const cursor=request.result;if(!cursor){done(found);return}const {id,owners,bytes,cost}=cursor.value;found.push({id,owners,bytes,cost});cursor.continue()}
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
  this.dispatchReads()
  return await this.transaction('readwrite',(store,done,meta)=>{
   const request=meta.get(this.id(key))
   request.onsuccess=()=>{
    const record=request.result;if(!record?.owners||!(owner in record.owners)){done(false);return}
    delete record.owners[owner]
    if(Object.keys(record.owners).length){meta.put(record);done(false)}else{meta.delete(record.id);store.delete(record.id);done(true)}
   }
  })??false
 }
 // Removes owners beyond their limits from their least recently used records.
 async prune(){
  this.dispatchReads()
  const changes=this.ownership.pruning(await this.records());if(!changes.length)return
  await this.transaction('readwrite',(store,done,meta)=>{
   for(const {id,owners} of changes){
    if(!owners){store.delete(id);meta.delete(id);continue}
    const request=meta.get(id);request.onsuccess=()=>{const record=request.result;if(record){record.owners=owners;meta.put(record)}}
   }
  })
 }
 /** Removes `owner` from every record; returns the keys deleted (no owner left). */
 async clearOwner(owner){
  await this.flush()
  this.dispatchReads()
  const removed=await this.transaction('readwrite',(store,done,meta)=>{
   const keys=[],request=meta.openCursor(this.range())
   request.onsuccess=()=>{
    const cursor=request.result;if(!cursor){done(keys);return}
    const record=cursor.value
    if(record.owners&&owner in record.owners){
     delete record.owners[owner]
     if(Object.keys(record.owners).length)cursor.update(record);else{cursor.delete();store.delete(record.id);keys.push(record.id.slice(this.prefix.length+1))}
    }
    cursor.continue()
   }
  })
  return removed??[]
 }
}

// Upgrade from version 1: a meta record for every record of `store`. Values
// are read this once; records without owners stay so (they belong to '').
function migrate(store,meta){
 const request=store.openCursor()
 request.onsuccess=()=>{
  const cursor=request.result;if(!cursor)return
  const {id,version,bytes,cost,owners}=cursor.value
  meta.put({id,version,bytes,...cost===undefined?{}:{cost},...owners===undefined?{}:{owners}})
  cursor.continue()
 }
}
