// The loader of the service worker (sw.js): answers each request from local
// storage when that has the file, else from the network.
//
// - Files that never change (a ?v= tag, pinned CDN URLs, offline map tiles):
//   storage alone is asked. The network follows when storage does not have the
//   file, or when it has not answered within `patience` ms: a storage can stop
//   answering at all, which must not hold the start. From then on (`stuck`)
//   requests ask the network at once, until a read of that storage finishes.
//   A healthy start therefore makes no network request for them, which on a
//   weak connection would only delay the requests that matter, and without a
//   connection makes a phone show its "no connection" message.
// - `race` (data files, the index page): storage and network at once; the
//   first good answer is used, and the network's is stored even when it comes
//   later (the next start has it). With `preferStorage` (the index page) a
//   network answer waits for storage, at most `patience` ms.
// - The network is skipped when the device is provably offline (`online()` is
//   false). A request with `networkCache` may then still be answered by the
//   HTTP cache (sw.js decides how), so it is made when storage does not have
//   the file or has not answered for OFFLINE_PATIENCE ms.
// - A network request storage has overtaken with a file that never changes
//   is stopped, and so is one its page has given up (`signal`).
// - Otherwise a network request stops only when it fails, or when a request
//   someone is waiting for needs the slot of one that only refreshes storage.
// - Every source has a budget of requests in flight; the rest queue, by
//   priority (lower is more urgent, PRIORITY below) and then in order
//   (`newestFirst`, map tiles: the current view's before those of views left).
// - Writes are best effort and never keep anything waiting: a few at a time,
//   the oldest dropped when too many queue (a stuck storage holds none up).
//
// Loaded by sw.js with importScripts (a classic script: no modules there), and
// by tests/loader-core-node.mjs. Exposes `FrostLoader` on the global object.
;(root=>{
 // The app's priority scale (as src/core/priority.js), most urgent first.
 const PRIORITY=Object.freeze({FRAME:0,FRAME_VISUAL:1,RESPONSIVE:2,VISUAL_SOON:3,PREFETCH:4,BACKGROUND:5})
 const PATIENCE=1500,OFFLINE_PATIENCE=3000

 class Queue{
  // Ordered by priority, then by arrival.
  constructor(){this.items=[]}
  get length(){return this.items.length}
  push(item,priority,newestFirst=false){
   let i=this.items.length
   while(i>0&&(this.items[i-1].priority>priority||newestFirst&&this.items[i-1].priority===priority))i--
   this.items.splice(i,0,{item,priority})
  }
  shift(){return this.items.shift()?.item}
  remove(item){const i=this.items.findIndex(entry=>entry.item===item);if(i>=0)this.items.splice(i,1);return i>=0}
 }

 /**
  * @param {object} options
  * @param {Record<string,{read:(key:string,options:{anyVersion:boolean})=>Promise<Response|null>,write?:(key:string,response:Response)=>Promise<void>,reads?:number}>} options.stores
  * @param {(request:Request|string,options:{signal:AbortSignal})=>Promise<Response>} options.fetch
  * @param {()=>boolean} [options.online]
  */
 function createLoader({stores,fetch,online=()=>true,network:networkSlots=24,writes:writeSlots=4,writeQueue:writeLimit=500,timer=(run,ms)=>setTimeout(run,ms),log=()=>{}}){
  const backends=new Map(Object.entries(stores).map(([name,store])=>[name,{name,store,limit:store.reads??24,active:new Set(),queue:new Queue(),proven:false,stuck:false,waiting:new Set()}]))
  const net={active:new Set(),queue:new Queue()}
  const write={active:0,queue:[]}
  const stats={requests:0,fromStorage:0,fromNetwork:0,failed:0,networkStarted:0,aborted:0,writesDropped:0}

  /**
   * One request. `versioned`: the file never changes. `awaited`: someone waits
   * for the answer (precaching does not). `store`: the network answer is kept.
   * `race`, `preferStorage`, `patience`, `networkCache` (the fetch's cache
   * mode), `newestFirst`, `signal`: see above.
   */
  function load({key,request=key,backend='app',versioned=false,priority=PRIORITY.RESPONSIVE,awaited=true,store=true,race=false,preferStorage=false,patience=PATIENCE,networkCache=null,newestFirst=false,signal=null}){
   stats.requests++
   const storage=backends.get(backend)
   const entry={key,request,storage,versioned,priority,awaited,store,networkCache,newestFirst,preferStorage,settled:false,hit:false,impatient:false,
    read:'queued',missed:false,net:'none',controller:null,networkFailed:null,networkAnswer:null,held:null,fallback:false}
   const answer=new Promise((resolve,reject)=>{entry.resolve=resolve;entry.reject=reject})
   storage.waiting.add(entry);const done=()=>{storage.waiting.delete(entry)};answer.then(done,done)
   queueRead(entry)
   if(race&&online())startNetwork(entry)
   if(awaited){
    if(storage.stuck)losePatience(entry)
    else timer(()=>losePatience(entry),online()?patience:Math.max(patience,OFFLINE_PATIENCE))
   }
   signal?.addEventListener('abort',()=>giveUp(entry),{once:true})
   return answer
  }

  const reachable=entry=>online()||entry.networkCache==='force-cache'

  // Storage has not answered in time: whatever the network has or gets is used.
  function losePatience(entry){
   if(entry.settled||entry.read==='done')return
   entry.storage.stuck=true;entry.impatient=true
   const answer=entry.held??entry.networkAnswer
   if(answer)settle(entry,answer)
   else if(entry.net==='none'&&reachable(entry))startNetwork(entry)
  }
  // The page no longer wants it.
  function giveUp(entry){
   if(entry.settled)return
   entry.settled=true;entry.reject(new DOMException('Aborted','AbortError'))
   if(entry.read==='queued'&&entry.storage.queue.remove(entry))entry.read='done'
   stopNetwork(entry)
  }
  /** Gives up every unanswered request of a storage (their page is gone). */
  const giveUpAll=backend=>{for(const entry of [...backends.get(backend).waiting])giveUp(entry)}
  function stopNetwork(entry){
   if(entry.net==='queued'&&net.queue.remove(entry))entry.net='done'
   else if(entry.net==='fetching'){entry.controller.abort();stats.aborted++}
  }

  // Storage reads.
  function queueRead(entry){
   const storage=entry.storage
   storage.queue.push(entry,entry.priority)
   pumpReads(storage)
  }
  function pumpReads(storage){
   while(storage.active.size<storage.limit&&storage.queue.length){
    const entry=storage.queue.shift();if(entry.settled)continue
    entry.read='reading';storage.active.add(entry)
    let result
    try{result=storage.store.read(entry.key,{anyVersion:entry.fallback})}catch(error){result=Promise.reject(error)}
    Promise.resolve(result).then(hit=>readDone(entry,hit??null),()=>readDone(entry,null))
   }
  }
  function readDone(entry,hit){
   const storage=entry.storage
   storage.active.delete(entry);storage.proven=true;storage.stuck=false
   entry.read='done'
   if(hit){
    entry.hit=true
    if(!entry.settled){stats.fromStorage++;settle(entry,hit)}
    // The network only refreshes now, and there is nothing to refresh in a file that never changes.
    entry.awaited=false
    if(entry.versioned)stopNetwork(entry)
    else if(entry.net==='queued'&&net.queue.remove(entry))net.queue.push(entry,networkRank(entry))
   }else{
    entry.missed=true
    if(entry.held&&!entry.settled)settle(entry,entry.held)
    else if(entry.fallback||entry.settled)finish(entry)
    else if(entry.net==='none'&&reachable(entry))startNetwork(entry)
    else finish(entry)
   }
   pumpReads(storage)
  }

  // The network.
  function startNetwork(entry){
   entry.net='queued';stats.networkStarted++
   net.queue.push(entry,networkRank(entry),entry.newestFirst)
   pumpNetwork()
  }
  // Requests someone waits for go before refreshes, each by priority.
  const networkRank=entry=>(entry.awaited&&!entry.settled?0:PRIORITY.BACKGROUND+1)+entry.priority
  function pumpNetwork(){
   // A waiting request may take the slot of one that only refreshes storage
   // (its answer was already given). Precaching is not a refresh: it is how
   // a missing file gets stored.
   const head=net.queue.items[0]?.item
   if(net.active.size>=networkSlots&&head?.awaited&&!head.settled){
    const refresh=[...net.active].reverse().find(entry=>entry.settled)
    if(refresh){refresh.controller.abort();stats.aborted++}
   }
   while(net.active.size<networkSlots&&net.queue.length){
    const entry=net.queue.shift()
    // Nobody waits for it and storage has it: nothing to refresh for a versioned file.
    if(entry.settled&&entry.versioned){entry.net='done';continue}
    entry.net='fetching';entry.controller=new AbortController();net.active.add(entry)
    let response
    const options={signal:entry.controller.signal};if(entry.networkCache)options.cache=entry.networkCache
    try{response=fetch(entry.request,options)}catch(error){response=Promise.reject(error)}
    Promise.resolve(response).then(answer=>networkDone(entry,answer,null),error=>networkDone(entry,null,error))
   }
  }
  function networkDone(entry,response,error){
   net.active.delete(entry);entry.net='done'
   // A cross-origin answer without CORS (a stylesheet link) is opaque: not
   // `ok` to look at, but a real answer.
   if(response?.ok||response?.type==='opaque'){
    // A versioned file storage already has needs no new copy.
    if(entry.store&&entry.storage.store.write&&!(entry.versioned&&entry.hit))queueWrite(entry.storage,entry.key,response.clone())
    if(!entry.settled){
     if(entry.preferStorage&&entry.read!=='done'&&!entry.impatient)entry.held=response
     else{stats.fromNetwork++;settle(entry,response)}
    }
   }else{
    entry.networkFailed=error??response
    // An answer that is not a file (404, 500): used if storage has nothing
    // either, or once this storage has not answered in time.
    if(response){
     entry.networkAnswer=response
     if(!entry.settled&&entry.impatient){settle(entry,response);return void pumpNetwork()}
    }
    finish(entry)
   }
   pumpNetwork()
  }

  // An entry that has no answer yet and no source left: the network's own
  // answer (a 404), else an older version of the file, else a failure.
  function finish(entry){
   if(entry.settled)return
   const storageLeft=entry.read!=='done',networkLeft=entry.net==='queued'||entry.net==='fetching'
   if(storageLeft||networkLeft)return
   if(entry.networkAnswer){settle(entry,entry.networkAnswer);return}
   if(!entry.fallback&&entry.missed){
    entry.fallback=true;entry.read='queued'
    entry.storage.queue.push(entry,entry.priority);pumpReads(entry.storage);return
   }
   stats.failed++;entry.settled=true
   entry.reject(entry.networkFailed instanceof Error?entry.networkFailed:new TypeError(`No source answered for ${entry.key}`))
  }
  function settle(entry,response){
   entry.settled=true;entry.resolve(response)
   // Not read yet: storage need not answer it at all.
   if(entry.read==='queued'&&entry.storage.queue.remove(entry))entry.read='done'
  }

  // Writes.
  function queueWrite(storage,key,response){
   write.queue.push({storage,key,response})
   if(write.queue.length>writeLimit){write.queue.shift();stats.writesDropped++}
   pumpWrites()
  }
  function pumpWrites(){
   while(write.active<writeSlots&&write.queue.length){
    const {storage,key,response}=write.queue.shift();write.active++
    let done
    try{done=storage.store.write(key,response)}catch(error){done=Promise.reject(error)}
    Promise.resolve(done).catch(error=>log('write failed',key,error)).finally(()=>{write.active--;pumpWrites()})
   }
  }

  const state=()=>({...stats,
   reading:Object.fromEntries([...backends.values()].map(storage=>[storage.name,{active:storage.active.size,queued:storage.queue.length,proven:storage.proven}])),
   network:{active:net.active.size,queued:net.queue.length},writes:{active:write.active,queued:write.queue.length}})
  return {load,giveUpAll,state}
 }

 root.FrostLoader={createLoader,PRIORITY,PATIENCE,OFFLINE_PATIENCE}
})(typeof self!=='undefined'?self:globalThis)
