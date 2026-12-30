// The loader of the service worker (sw.js): answers each request from local
// storage or the network, whichever answers first, with no timers.
//
// - Unversioned files (data): storage and network at once; the
//   first good answer is used, and the network's is stored even when it comes
//   later (the next start has it).
// - Versioned files (a ?v= tag, pinned CDN URLs) never change: storage first,
//   once that storage has proven to answer (a read of it finished, in this
//   worker); until then they ask both, as unversioned files do. Modules load
//   one after another, so a store that stops answering at its first read
//   would otherwise hold the start with nothing to show it. After that, the
//   network is asked only when storage does not have the file, when
//   storage is congested (requests are queuing for its slots: every versioned
//   request still waiting on it then also goes to the network), or when the
//   read is overtaken (OVERTAKE later reads of the same storage have finished
//   while this one waits). A storage that stops answering therefore fills its
//   slots and the next requests go to the network, at network speed.
// - The network is skipped only when the device is provably offline
//   (`online()` is false: navigator.onLine false is reliable, true is not).
//   A 'force-cache' request may still be answered by the HTTP cache, but goes
//   to the network when that has evicted the file, which makes a phone show
//   its "no connection" message. Offline it is therefore made only when
//   storage has not proven to answer, does not have the file, or is stuck.
// - Network requests stop only when they fail, or when a request someone is
//   waiting for needs the slot of one that only refreshes storage.
// - Every source has a budget of requests in flight; the rest queue, by
//   priority (lower is more urgent, PRIORITY below) and then in order.
// - Writes are best effort and never keep anything waiting: a few at a time,
//   the oldest dropped when too many queue (a stuck storage holds none up).
//
// Loaded by sw.js with importScripts (a classic script: no modules there), and
// by tests/loader-core-node.mjs. Exposes `FrostLoader` on the global object.
;(root=>{
 // The app's priority scale (as src/core/priority.js), most urgent first.
 const PRIORITY=Object.freeze({FRAME:0,FRAME_VISUAL:1,RESPONSIVE:2,VISUAL_SOON:3,PREFETCH:4,BACKGROUND:5})
 const OVERTAKE=4

 class Queue{
  // Ordered by priority, then by arrival.
  constructor(){this.items=[]}
  get length(){return this.items.length}
  push(item,priority){
   let i=this.items.length
   while(i>0&&this.items[i-1].priority>priority)i--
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
 function createLoader({stores,fetch,online=()=>true,network:networkSlots=24,writes:writeSlots=4,writeQueue:writeLimit=500,log=()=>{}}){
  const backends=new Map(Object.entries(stores).map(([name,store])=>[name,{name,store,limit:store.reads??24,active:new Set(),queue:new Queue(),completed:0,proven:false}]))
  const net={active:new Set(),queue:new Queue()}
  const write={active:0,queue:[]}
  let sequence=0
  const stats={requests:0,fromStorage:0,fromNetwork:0,failed:0,networkStarted:0,aborted:0,writesDropped:0}

  /**
   * One request. `versioned`: the file never changes. `awaited`: someone waits
   * for the answer (precaching does not). `store`: the network answer is kept.
   * `race`: the network starts at once, whatever storage does. `networkCache`:
   * the fetch's cache mode; with 'force-cache' the browser's HTTP cache answers
   * without a connection, so that request may be made offline (see above).
   * `signal`: nobody wants it any more; a stalled request gives back its slot.
   */
  function load({key,request=key,backend='app',versioned=false,priority=PRIORITY.RESPONSIVE,awaited=true,store=true,race=false,networkCache=null,signal=null}){
   stats.requests++
   const storage=backends.get(backend)
   const entry={id:++sequence,key,request,storage,versioned,priority,awaited,store,race,networkCache,settled:false,hit:false,
    read:'queued',readStart:0,missed:false,net:'none',controller:null,networkFailed:null,networkAnswer:null,fallback:false,late:null}
   const answer=new Promise((resolve,reject)=>{entry.resolve=resolve;entry.reject=reject})
   signal?.addEventListener('abort',()=>abandon(entry),{once:true})
   queueRead(entry)
   if(race?online()||(networkCache==='force-cache'&&!storage.proven):(!versioned||!storage.proven)&&online())startNetwork(entry)
   return answer
  }

  function abandon(entry){
   if(entry.net==='queued'&&net.queue.remove(entry))entry.net='done'
   else if(entry.net==='fetching'){entry.controller.abort();stats.aborted++}
   if(!entry.settled){entry.settled=true;entry.reject(new TypeError(`Cancelled: ${entry.key}`))}
   if(entry.read==='queued'&&entry.storage.queue.remove(entry))entry.read='done'
  }

  const reachable=entry=>online()||entry.networkCache==='force-cache'

  // Storage reads.
  function queueRead(entry){
   const storage=entry.storage
   storage.queue.push(entry,entry.priority)
   pumpReads(storage)
   // Requests are queuing for this storage: it is congested.
   if(storage.queue.length)congested(storage)
  }
  function pumpReads(storage){
   while(storage.active.size<storage.limit&&storage.queue.length){
    const entry=storage.queue.shift();if(entry.settled)continue
    entry.read='reading';entry.readStart=storage.completed;storage.active.add(entry)
    let result
    try{result=storage.store.read(entry.key,{anyVersion:entry.fallback})}catch(error){result=Promise.reject(error)}
    Promise.resolve(result).then(hit=>readDone(entry,hit??null),()=>readDone(entry,null))
   }
  }
  function readDone(entry,hit){
   const storage=entry.storage
   storage.active.delete(entry);storage.completed++;storage.proven=true
   entry.read='done'
   if(hit){
    entry.hit=true
    if(!entry.settled){stats.fromStorage++;settle(entry,hit)}
    // The network only refreshes now, and a versioned file needs no refresh:
    // its request would only take bandwidth from the others.
    entry.awaited=false;entry.late=null
    if(entry.versioned&&entry.net==='fetching'){entry.controller.abort();stats.aborted++}
   }else{
    entry.missed=true
    if(entry.late){queueWrite(storage,entry.key,entry.late);entry.late=null}
    if(entry.fallback)finish(entry)
    else if(entry.net==='none'&&reachable(entry))startNetwork(entry)
    else finish(entry)
   }
   overtaken(storage)
   pumpReads(storage)
  }
  // Every versioned request still waiting on a congested storage also goes to the network.
  function congested(storage){
   for(const entry of [...storage.active,...storage.queue.items.map(({item})=>item)])
    if(entry.awaited&&!entry.settled&&entry.net==='none'&&reachable(entry))startNetwork(entry)
  }
  // A read OVERTAKE later reads have passed goes to the network as well.
  function overtaken(storage){
   for(const entry of storage.active)
    if(entry.awaited&&!entry.settled&&entry.net==='none'&&reachable(entry)&&storage.completed-entry.readStart>=OVERTAKE)startNetwork(entry)
  }

  // The network.
  function startNetwork(entry){
   entry.net='queued';stats.networkStarted++
   net.queue.push(entry,networkRank(entry))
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
    // A versioned file storage already has needs no new copy: while storage
    // is still reading, the copy waits for what it says.
    if(entry.store&&entry.storage.store.write&&!(entry.versioned&&entry.hit)){
     if(entry.versioned&&entry.read==='reading')entry.late=response.clone()
     else queueWrite(entry.storage,entry.key,response.clone())
    }
    if(!entry.settled){stats.fromNetwork++;settle(entry,response)}
   }else{
    entry.networkFailed=error??response
    // An answer that is not a file (404, 500): used if storage has nothing
    // either, or at once if this storage has not answered anything yet
    // (waiting for it could be waiting for good).
    if(response){
     entry.networkAnswer=response
     if(!entry.settled&&!entry.storage.proven){settle(entry,response);return void pumpNetwork()}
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
  return {load,state}
 }

 root.FrostLoader={createLoader,PRIORITY,OVERTAKE}
})(typeof self!=='undefined'?self:globalThis)
