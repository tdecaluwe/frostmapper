// A minimal in-memory IndexedDB for Node tests: open (with upgrades), object
// stores with a key path, readonly/readwrite transactions, get, put, delete
// (by key or range), cursors over key ranges. An upgrade gets `oldVersion`
// and an upgrade transaction over every store; success follows its requests. Requests and transactions
// complete asynchronously, in order, as in a browser. Values are cloned.
// Indexes are accepted but not queried.
const later=callback=>setTimeout(callback,0)

export class MemoryKeyRange{
 constructor(lower,upper,lowerOpen=false,upperOpen=false){Object.assign(this,{lower,upper,lowerOpen,upperOpen})}
 static bound(lower,upper,lowerOpen,upperOpen){return new MemoryKeyRange(lower,upper,lowerOpen,upperOpen)}
 static only(key){return new MemoryKeyRange(key,key)}
 includes(key){
  if(this.lower!==undefined&&(key<this.lower||(this.lowerOpen&&key===this.lower)))return false
  if(this.upper!==undefined&&(key>this.upper||(this.upperOpen&&key===this.upper)))return false
  return true
 }
}

class Request{constructor(){this.result=undefined;this.error=null;this.onsuccess=null;this.onerror=null}}

class Transaction{
 constructor(database,names,mode){
  Object.assign(this,{database,names,mode});this.oncomplete=null;this.onerror=null;this.onabort=null;this.error=null;this.pending=0;this.done=false
  this.check()
 }
 objectStore(name){
  if(this.names&&!this.names.includes(name))throw new DOMException(`${name} is not in this transaction`,'NotFoundError')
  return new ObjectStore(this,this.database.stores.get(name))
 }
 // Run an operation as a request, after the current task (like a browser).
 request(operation){
  if(this.done)throw new DOMException('Transaction has finished','TransactionInactiveError')
  const request=new Request();this.pending++
  later(()=>{
   try{request.result=operation();request.onsuccess?.({target:request})}
   catch(error){request.error=error;request.onerror?.({target:request,preventDefault(){}});this.error=error;this.done=true;this.onerror?.({target:this});this.onabort?.({target:this})}
   finally{this.pending--;this.check()}
  })
  return request
 }
 check(){later(()=>{if(!this.done&&this.pending===0){this.done=true;this.oncomplete?.({target:this})}})}
}

class ObjectStore{
 constructor(transaction,store){this.transaction=transaction;this.store=store}
 writable(){if(this.transaction.mode==='readonly')throw new DOMException('Read-only transaction','ReadOnlyError')}
 get(key){return this.transaction.request(()=>structuredClone(this.store.records.get(key)))}
 put(value){this.writable();return this.transaction.request(()=>{const key=value[this.store.keyPath];this.store.records.set(key,structuredClone(value));return key})}
 delete(query){
  this.writable()
  return this.transaction.request(()=>{
   if(query instanceof MemoryKeyRange){for(const key of [...this.store.records.keys()])if(query.includes(key))this.store.records.delete(key)}
   else this.store.records.delete(query)
  })
 }
 createIndex(name){return {name}}
 openCursor(range){
  const keys=[...this.store.records.keys()].filter(key=>!range||range.includes(key)).sort((a,b)=>a<b?-1:a>b?1:0)
  let index=0
  const request=this.transaction.request(()=>this.cursor(keys,index,request))
  return request
 }
 cursor(keys,index,request){
  while(index<keys.length&&!this.store.records.has(keys[index]))index++
  if(index>=keys.length)return null
  const key=keys[index]
  return {key,primaryKey:key,value:structuredClone(this.store.records.get(key)),
   update:value=>{this.writable();return this.transaction.request(()=>{this.store.records.set(key,structuredClone(value));return key})},
   delete:()=>{this.writable();return this.transaction.request(()=>{this.store.records.delete(key)})},
   continue:()=>{
   this.transaction.pending++
   later(()=>{try{request.result=this.cursor(keys,index+1,request);request.onsuccess?.({target:request})}finally{this.transaction.pending--;this.transaction.check()}})
  }}
 }
}

class Database{
 constructor(name){this.name=name;this.version=0;this.stores=new Map();this.onversionchange=null;this.onclose=null;this.closed=false}
 get objectStoreNames(){const names=[...this.stores.keys()];return {contains:name=>names.includes(name),length:names.length,[Symbol.iterator]:()=>names[Symbol.iterator]()}}
 createObjectStore(name,{keyPath}={}){const store={keyPath,records:new Map()};this.stores.set(name,store);return {createIndex:index=>({name:index})}}
 transaction(names,mode='readonly'){
  if(this.closed)throw new DOMException('Database closed','InvalidStateError')
  names=[].concat(names);for(const name of names)if(!this.stores.has(name))throw new DOMException(`No object store ${name}`,'NotFoundError')
  return new Transaction(this,names,mode)
 }
 close(){this.closed=true}
}

/** An IndexedDB factory whose databases live as long as the factory: a new
 * store or connection on the same factory sees the same data (a new session). */
export function memoryIndexedDB(){
 const databases=new Map()
 return {
  open(name,version=1){
   const request=new Request();request.onupgradeneeded=null;request.onblocked=null
   later(()=>{
    let stored=databases.get(name)
    if(!stored){stored=new Database(name);databases.set(name,stored)}
    // Each connection shares the stored data but has its own closed state.
    const connection=Object.create(stored);connection.closed=false
    request.result=connection
    if(version>stored.version){
     const oldVersion=stored.version;stored.version=version
     // The upgrade transaction (names null: every store, created ones too); success once it completes.
     // abort() keeps the earlier behaviour of this fake: the request still succeeds.
     const upgrade=new Transaction(stored,null,'versionchange')
     upgrade.oncomplete=()=>request.onsuccess?.({target:request})
     upgrade.abort=()=>{if(upgrade.done)return;upgrade.done=true;later(()=>request.onsuccess?.({target:request}))}
     request.transaction=upgrade
     request.onupgradeneeded?.({target:request,oldVersion,newVersion:version})
     return
    }
    request.onsuccess?.({target:request})
   })
   return request
  },
  databases
 }
}
