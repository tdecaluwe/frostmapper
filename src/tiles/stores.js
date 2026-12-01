// Persistent stores for tile levels (graph.js): records {version,value,bytes}
// by key. IndexedDBStore for the app, MemoryStore for tests (and as a
// stand-in where IndexedDB is unavailable).
// A store's `name` identifies its records across tabs (graph.js announces
// changes by it); a store without one is private to its tab.
export class MemoryStore{
 constructor({name=null}={}){this.records=new Map();this.name=name}
 async get(key){return this.records.get(key)}
 async put(key,record){this.records.set(key,record)}
 async delete(key){this.records.delete(key)}
 async clear(){this.records.clear()}
 async usage(){let bytes=0;for(const record of this.records.values())bytes+=record.bytes||0;return {bytes,entries:this.records.size}}
 async keys(start=''){return [...this.records.keys()].filter(key=>key.startsWith(start)).sort()}
}

// One object store per database holds several levels, told apart by a key
// prefix. Records are {id, version, value, bytes, used}; `used` orders
// pruning (oldest first) once a level exceeds `maximum` records.
export class IndexedDBStore{
 // implementation, keyRange and now can be replaced (tests use an in-memory
 // IndexedDB and a controlled clock).
 constructor({database,store='tiles',prefix,maximum=Infinity,implementation=globalThis.indexedDB,keyRange=globalThis.IDBKeyRange,now=()=>Date.now()}){
  Object.assign(this,{database,store,prefix,maximum,implementation,keyRange,now});this.opening=null;this.writes=0
  this.name=`${database}/${store}/${prefix}`
 }
 id(key){return `${this.prefix}/${key}`}
 /** Where the records are, for reading them elsewhere (e.g. a worker). */
 location(){return {database:this.database,store:this.store,prefix:this.prefix}}
 open(){
  return this.opening??=new Promise((resolve,reject)=>{
   if(!this.implementation){resolve(null);return}
   const request=this.implementation.open(this.database,1)
   request.onupgradeneeded=()=>{const db=request.result;if(!db.objectStoreNames.contains(this.store)){const store=db.createObjectStore(this.store,{keyPath:'id'});store.createIndex('used','used')}}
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
  return record&&{version:record.version,value:record.value,bytes:record.bytes}
 }
 async put(key,{version,value,bytes}){
  await this.transaction('readwrite',store=>store.put({id:this.id(key),version,value,bytes,used:this.now()}))
  if(Number.isFinite(this.maximum)&&++this.writes%32===0)await this.prune()
 }
 async delete(key){await this.transaction('readwrite',store=>store.delete(this.id(key)))}
 range(){return this.keyRange.bound(`${this.prefix}/`,`${this.prefix}/￿`)}
 async clear(){await this.transaction('readwrite',store=>store.delete(this.range()))}
 /** This level's keys starting with `start`, in order (without loading values). */
 async keys(start=''){
  const keys=await this.transaction('readonly',(store,done)=>{
   const found=[],from=this.id(start),request=(store.openKeyCursor??store.openCursor).call(store,this.keyRange.bound(from,from+'\uffff'))
   request.onsuccess=()=>{const cursor=request.result;if(!cursor){done(found);return}found.push(String(cursor.primaryKey).slice(this.prefix.length+1));cursor.continue()}
  })
  return keys??[]
 }
 async usage(){
  return this.transaction('readonly',(store,done)=>{
   let bytes=0,entries=0;const request=store.openCursor(this.range())
   request.onsuccess=()=>{const cursor=request.result;if(!cursor){done({bytes,entries});return}bytes+=cursor.value.bytes||0;entries++;cursor.continue()}
  })
 }
 // Drop this level's least recently written records beyond `maximum`.
 async prune(){
  const records=await this.transaction('readonly',(store,done)=>{
   const found=[],request=store.openCursor(this.range())
   request.onsuccess=()=>{const cursor=request.result;if(!cursor){done(found);return}found.push([cursor.value.used,cursor.value.id]);cursor.continue()}
  })
  if(!records||records.length<=this.maximum)return
  records.sort((a,b)=>a[0]-b[0])
  const remove=records.slice(0,records.length-this.maximum).map(([,id])=>id)
  await this.transaction('readwrite',store=>{for(const id of remove)store.delete(id)})
 }
}
