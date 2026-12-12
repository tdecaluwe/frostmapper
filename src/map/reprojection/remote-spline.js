// A projection pair's distortion spline as the page sees it: the spline
// itself lives in a dedicated worker (spline-worker.js, spline-host.js), which
// loads it from IndexedDB or builds it, keeps it, and plans tile band masks
// (band-mask.js) on request. The page holds no copy (debugging views ask for
// one: copy()).
//
// Why a dedicated worker rather than the shared pool (src/workers/pool.js):
// the spline is state that cannot move, so every request would be a pinned
// job on one pool worker, queued behind whatever that worker runs (terrain,
// routes, sun: jobs of seconds). Its own worker answers within one mask's
// time, and the worker that built the spline is the one that keeps it.
//
// Requests are queued here, not in the worker: at most IN_FLIGHT are posted at
// a time (so the worker never waits for the next one), the next one is the
// most needed (each request's demand(), lower first, asked when the worker
// takes work: tile-demand.js), and an aborted request still queued is simply
// dropped. One already posted completes (a mask takes milliseconds).
const IN_FLIGHT=2
const abortError=()=>Object.assign(new Error('Band plan cancelled'),{name:'AbortError'})

export class RemoteSpline{
 /** @param {Object} options worker: a Worker (or anything with postMessage, addEventListener and terminate) running spline-worker.js. */
 constructor({worker}){
  this.worker=worker;this.info=null;this.queue=[];this.posted=new Map();this.calls=new Map();this.sequence=0;this.failure=null
  // Counters for diagnostics and benchmarks: requests, answered, dropped
  // (aborted while queued), worker time and request-to-answer time (ms), and
  // where answers came from (computed, or the worker's tile cache: disk).
  this.stats={requested:0,answered:0,dropped:0,workerMs:0,latencyMs:0,computed:0,disk:0}
  worker.addEventListener('message',event=>this.receive(event.data))
  worker.addEventListener('error',event=>this.fail(Error(event.message||'Spline worker failed')))
 }
 /** Loads or builds the spline in the worker: resolves with its info once it is ready there. */
 init(options){
  this.ready??=new Promise((resolve,reject)=>{this.started={resolve,reject}})
  this.worker.postMessage({type:'init',...options})
  return this.ready
 }
 /** Packed spans [x,y,width,band,…] of a tile ({extent,width,height,steps}), or null where it has no valued pixel. */
 spans(request,{demand=()=>0,signal=null}={}){
  if(signal?.aborted)return Promise.reject(abortError())
  if(this.failure)return Promise.reject(this.failure)
  return new Promise((resolve,reject)=>{
   const item={id:++this.sequence,request,demand,resolve,reject,since:performance.now()}
   this.stats.requested++
   if(signal)signal.addEventListener('abort',()=>{
    const index=this.queue.indexOf(item);if(index<0)return
    this.queue.splice(index,1);this.stats.dropped++;reject(abortError())
   },{once:true})
   this.queue.push(item);this.pump()
  })
 }
 pump(){
  while(this.posted.size<IN_FLIGHT&&this.queue.length){
   let best=0,bestDemand=Infinity
   for(let i=0;i<this.queue.length;i++){let d;try{d=Number(this.queue[i].demand())}catch{d=0}if(!(d>=bestDemand)){best=i;bestDemand=d}}
   const [item]=this.queue.splice(best,1)
   this.posted.set(item.id,item)
   this.worker.postMessage({type:'spans',id:item.id,...item.request})
  }
 }
 /** A copy of the spline on the page (a TriangularSpline), for debugging views. */
 copy(){
  return this.copied??=Promise.all([import('../../../spline/index.js'),this.call('copy')]).then(([{TriangularSpline},data])=>TriangularSpline.fromData(data))
  // a failed copy is not kept: the next ask tries again
  .catch(error=>{this.copied=undefined;throw error})
 }
 /** The modules the worker loaded (for the offline cache). */
 resources(){return this.call('resources')}
 call(type){
  if(this.failure)return Promise.reject(this.failure)
  return new Promise((resolve,reject)=>{const id=++this.sequence;this.calls.set(id,{resolve,reject});this.worker.postMessage({type,id})})
 }
 receive(message){
  if(message.type==='ready'){this.info=message.info;this.started?.resolve(message.info);return}
  if(message.type==='failed'){this.fail(Error(message.error));return}
  const call=this.calls.get(message.id)
  if(call){this.calls.delete(message.id);message.type==='error'?call.reject(Error(message.error)):call.resolve(message.data);return}
  const item=this.posted.get(message.id);if(!item)return
  this.posted.delete(message.id)
  if(message.type==='spans'){
   const stats=this.stats;stats.answered++;stats.workerMs+=message.ms;stats.latencyMs+=performance.now()-item.since;stats[message.source]=(stats[message.source]||0)+1
   item.resolve(message.spans)
  }
  else item.reject(Error(message.error))
  this.pump()
 }
 fail(error){
  if(this.failure)return
  this.failure=error;this.started?.reject(error)
  for(const item of [...this.queue,...this.posted.values()])item.reject(error)
  for(const call of this.calls.values())call.reject(error)
  this.queue=[];this.posted.clear();this.calls.clear()
 }
 dispose(){this.fail(Object.assign(new Error('Spline disposed'),{name:'AbortError'}));this.worker.terminate?.()}
}
