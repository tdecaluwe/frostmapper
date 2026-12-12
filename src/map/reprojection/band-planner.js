// Tile band masks, planned by the distortion spline's worker (remote-spline.js,
// band-mask.js) and kept here (LRU) by key: the page only waits for them and
// composites (band-tile.js). A tile with no valued pixel has no mask (null):
// the caller reprojects it as a whole.
//
// A plan asked for by several tiles at once is requested once; it is dropped
// (if still queued) once every tile waiting for it has given up.
const abortError=()=>Object.assign(new Error('Band plan cancelled'),{name:'AbortError'})

export class BandPlanner {
 constructor({cacheSize=8192}={}){this.cache=new Map();this.cacheSize=cacheSize;this.pending=new Map()}
 /** The plan of `key` if known: packed spans [x,y,width,band,…], null (no mask), or undefined (not planned yet). */
 cached(key){
  if(!this.cache.has(key))return undefined
  const spans=this.cache.get(key);this.cache.delete(key);this.cache.set(key,spans);return spans
 }
 /**
  * The plan of `key` (a promise): known, or planned by `spline` (a RemoteSpline)
  * for {extent,width,height,steps}. demand(): how soon it is needed (lower
  * first, tile-demand.js); signal: aborts this caller's interest.
  */
 plan(spline,key,request,{demand=()=>0,signal=null}={}){
  if(this.cache.has(key))return Promise.resolve(this.cached(key))
  if(signal?.aborted)return Promise.reject(abortError())
  let pending=this.pending.get(key)
  if(!pending){
   const controller=new AbortController(),demands=new Set()
   pending={demands,controller,promise:null}
   const most=()=>{let d=Infinity;for(const f of demands){const v=Number(f());if(v<d)d=v}return d}
   pending.promise=spline.spans(request,{demand:most,signal:controller.signal}).then(spans=>{this.store(key,spans);return spans},error=>{
    if(error?.name==='AbortError')throw error
    console.error('Band plan failed:',error);this.store(key,null);return null
   }).finally(()=>{if(this.pending.get(key)===pending)this.pending.delete(key)})
   this.pending.set(key,pending)
  }
  pending.demands.add(demand)
  return new Promise((resolve,reject)=>{
   const leave=()=>{pending.demands.delete(demand);if(!pending.demands.size){pending.controller.abort();if(this.pending.get(key)===pending)this.pending.delete(key)}}
   const abort=()=>{leave();reject(abortError())}
   signal?.addEventListener('abort',abort,{once:true})
   pending.promise.then(spans=>{signal?.removeEventListener('abort',abort);resolve(spans)},error=>{signal?.removeEventListener('abort',abort);reject(error)})
  })
 }
 store(key,spans){
  this.cache.delete(key);this.cache.set(key,spans)
  while(this.cache.size>this.cacheSize)this.cache.delete(this.cache.keys().next().value)
 }
}
