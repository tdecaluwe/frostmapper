// Warps reprojected tiles in the worker (gpu-worker.js). The page prepares each tile's triangles in
// double precision (source coordinates are too large for a GPU's floats), hands them over with the
// source images, and gets the tile back as an ImageBitmap: the GPU, the wait for it and the bitmap
// all stay off the main thread. The core in the worker draws all triangles in one call per source
// image, a texture per source image (the same inputs as OpenLayers' warp, ol/reproj.js).
//
// A source image the worker decoded itself (worker-tile-load.js) is already there; any other crosses
// once, as an ImageBitmap. The queue is the worker's: a job is posted as soon as it is prepared, with its
// rank (demand(), tile-demand.js), and the worker draws the most urgent one next without waiting for the
// page; the page re-ranks the queued jobs whenever one is posted or answered and cancels one when its tile is released
// (submit()'s promise has cancel()). submit() resolves to the tile's ImageBitmap, to null (the tile cannot be drawn:
// the tile cannot be drawn, or the manager is out of use) or to CANCELLED (the tile was released before
// its turn came). The two subclasses name the core: WebGLWarpManager, WebGPUWarpManager.
import {createEmpty,extend,getHeight,getWidth} from 'ol/extent.js'
import {workerLink} from './worker-link.js?v=warp-worker-v25'
import {workerKey} from './worker-tile-load.js?v=warp-worker-v25'

export const CANCELLED=Symbol('cancelled')
const RESTART_MS=2000
const version=image=>image.currentSrc||image.src||''

// The job for one tile, or {reason}. images[i].image is the source image itself.
function prepare(width,height,pixelRatio,sourceResolution,sourceExtent,targetResolution,targetExtent,triangulation,sources,gutter,renderEdges,interpolate){
 if(renderEdges||!sources.length)return {reason:'options'}
 const triangles=triangulation.getTriangles()
 const w=Math.round(pixelRatio*width),h=Math.round(pixelRatio*height)
 const images=sources.filter(src=>src.image&&src.image.width>0&&src.image.height>0)
 // Vertices: target pixels (rounded as OpenLayers' warp does) and their position in the sources' common extent.
 const extent=createEmpty();for(const src of sources)extend(extent,src.extent)
 const left=targetExtent[0],top=targetExtent[3],x0=extent[0],y1=extent[3],sw=getWidth(extent),sh=getHeight(extent)
 const data=new Float32Array(triangles.length*12);let i=0
 for(const {source,target} of triangles)for(let k=0;k<3;k++){
  data[i++]=Math.round((target[k][0]-left)/targetResolution*pixelRatio);data[i++]=Math.round((top-target[k][1])/targetResolution*pixelRatio)
  data[i++]=(source[k][0]-x0)/sw;data[i++]=(y1-source[k][1])/sh
 }
 const rect=e=>[(e[0]-x0)/sw,(y1-e[3])/sh,(e[2]-x0)/sw,(y1-e[1])/sh]
 return {w,h,data,smooth:interpolate!==false,diag:globalThis.__warpDiag,images:images.map(({image,extent:e,clipExtent})=>({
  image,version:version(image),width:image.width,height:image.height,
  uniform:[w,h,0,0,...rect(e),...(clipExtent?rect(clipExtent):[-1e9,-1e9,1e9,1e9]),gutter/image.width,gutter/image.height,1-2*gutter/image.width,1-2*gutter/image.height]}))}
}

// Frame lock. The GPU is shared with the page's own frames, so the worker is locked out while the page
// renders: the lock is taken when a frame starts and released one task later, after the page's rendering
// for that frame has run. A job already drawing finishes (about 2 ms); no new one starts under the lock.
// Off: ?pace=0 or __warpPaceOff (the benchmark's switch).

export class WarpManager{
 /** api: 'gl' or 'gpu' (the worker's core); stats: the counters to fill (see warp.js). */
 constructor(api,stats){
  this.api=api;this.stats=stats;stats.api=api
  this.outstanding=new Set();this.failed=false;this.link=null;this.reason=''
  this.lastFrame=0;this.looping=false;this.jobMs=0
  this.entries=new WeakMap();this.byKey=new Map();this.nextKey=1e9 // image -> {key,version,sent,loaded} (weak: a tile's image can go); key -> its image; own keys apart from the loader's
  this.ready=this.start().catch(error=>this.fail(error))
 }
 async start(){
  const link=workerLink()
  if(!link)throw new Error('no worker')
  await link.call({init:this.api}) // rejects when the worker has no such core
  link.keep=true;this.link=link
 }
 fail(error){
  this.failed=true;this.failedAt=performance.now();this.stats.error=String(error?.message??error)
  for(const entry of this.outstanding)entry.resolve(null)
  this.outstanding.clear()
 }
 submit(args,{demand=()=>0}={}){
  // A failed core (a lost context) is started again, at most every RESTART_MS.
  if(this.failed&&performance.now()-this.failedAt>=RESTART_MS){this.failed=false;this.ready=this.start().catch(error=>this.fail(error))}
  if(this.failed)return null
  const {stats}=this
  let entry
  const promise=new Promise(resolve=>{
   entry={args,demand,resolve,id:0,posted:false,dead:false};this.outstanding.add(entry);stats.queued++
   globalThis.__warpProbe?.('request',args) // the benchmark's: what the view needs when the warp is asked for
   this.watch()
   stats.maxQueued=Math.max(stats.maxQueued,this.outstanding.size)
   this.run(entry).then(bitmap=>{
    this.outstanding.delete(entry)
    if(bitmap===CANCELLED);else if(bitmap)stats.warped++;else{stats.canvas++;stats.reasons[this.reason||'other']=(stats.reasons[this.reason||'other']??0)+1}
    if(bitmap&&bitmap!==CANCELLED)globalThis.__warpProbe?.('answer',args) // and when it is answered
    entry.resolve(bitmap)
   },error=>{this.outstanding.delete(entry);entry.resolve(null);this.fail(error)})
  })
  promise.cancel=()=>this.cancel(entry)
  return promise
 }
 // While jobs are outstanding: lock the worker out of every frame the page renders.
 watch(){
  if(this.looping||typeof requestAnimationFrame!=='function'||globalThis.__warpPaceOff)return
  this.looping=true;this.lastFrame=0
  const unlock=new MessageChannel(),{stats}=this
  unlock.port1.onmessage=()=>{this.link?.post({lock:false})}
  const step=now=>{
   if(this.lastFrame){
    const dt=now-this.lastFrame;this.refresh=Math.min(this.refresh??Infinity,Math.max(dt,4))
    stats.frames=(stats.frames??0)+1;if(dt>1.5*this.refresh)stats.lateFrames=(stats.lateFrames??0)+1
   }
   this.lastFrame=now
   if(this.outstanding.size){this.link?.post({lock:true});unlock.port2.postMessage(0);requestAnimationFrame(step)}
   else{this.looping=false;unlock.port1.close()}
  }
  requestAnimationFrame(step)
 }
 /** The tile was released: a job not yet drawn is dropped (one being drawn finishes; the caller discards it). */
 cancel(entry){
  entry.dead=true
  if(entry.posted)this.link.post({cancel:[entry.id]})
 }
 async run(entry){
  await this.ready
  if(this.failed)return null
  if(entry.dead)return CANCELLED
  return this.warp(entry)
 }
 // The queued jobs' ranks, as the view is now (demand changes as it moves): sent with every post and every answer,
 // so the worker's next pick follows the view.
 rerank(){
  const ranks=[]
  for(const entry of this.outstanding)if(entry.posted&&!entry.dead)ranks.push([entry.id,entry.demand()])
  if(ranks.length)this.link.post({ranks})
 }
 // Main-thread time, by step, and in the benchmark's per-frame counter.
 spend(name,since){
  const now=performance.now(),d=now-since,{stats}=this
  stats.ms[name]+=d;const f=stats.frame;if(f){f.ms+=d;f.max=Math.max(f.max,d)}
  return now
 }
 // For the benchmark: the slowest posts (8 ms and more) with the kinds of the source images that crossed fresh in them, and the totals by kind.
 note(ms,images,kinds){
  const {stats}=this
  for(const kind of kinds)stats.fresh[kind]=(stats.fresh[kind]??0)+1
  if(ms>=8&&stats.slow.length<40)stats.slow.push({t:Math.round(performance.now()),ms:Math.round(ms),images,fresh:kinds.join()})
 }
 /** A source image's texture is stale (its pixels changed). */
 forget(image){
  const entry=this.entries.get(image);if(!entry)return
  if(entry.sent)this.link?.post({forget:entry.key})
  if(!entry.loaded){this.entries.delete(image);this.byKey.delete(entry.key)}
 }
 // Prepares the job, posts it with its rank and waits for the worker's answer: the bitmap, null, or CANCELLED.
 async warp(entry){
  const {link,entries,byKey,stats}=this
  this.reason='';let t=performance.now()
  // One pass (OpenLayers' render() arguments), or several ({passes:[{args,mask}]}) drawn in order into one
  // picture of the first's size; a pass with a mask is laid over the others through it (gl-core.js).
  const specs=Array.isArray(entry.args)?[{args:entry.args}]:entry.args.passes
  const prepared=[]
  for(const spec of specs){
   const pass=prepare(...spec.args)
   if(pass.reason){this.reason=pass.reason;return null}
   if(prepared.length&&(pass.w!==prepared[0].w||pass.h!==prepared[0].h)){this.reason='size';return null}
   prepared.push({...pass,mask:spec.mask??null})
  }
  t=this.spend('prepare',t)
 for(let attempt=0;attempt<3;attempt++){
   const transfer=[],images=[],passes=[]
   const job={w:prepared[0].w,h:prepared[0].h,smooth:prepared[0].smooth,diag:prepared[0].diag,passes}
   const fresh=[],kinds=[]
   try{
    for(const pass of prepared){
     const data=pass.data.buffer.slice(0);transfer.push(data)
     const list=[];passes.push({data:new Float32Array(data),images:list,mask:pass.mask})
     for(const source of pass.images){
      let known=entries.get(source.image)
      if(known&&known.version!==source.version){byKey.delete(known.key);if(known.sent)link.post({forget:known.key});known=null}
      if(!known){
       const loaded=workerKey(source.image)
       known=loaded!==undefined?{key:loaded,version:source.version,sent:true,loaded:true}:{key:++this.nextKey,version:source.version,sent:false,loaded:false}
       entries.set(source.image,known);byKey.set(known.key,new WeakRef(source.image))
      }
      const item={key:known.key,version:known.version,width:source.width,height:source.height,uniform:source.uniform}
      // A fresh image is marked sent at once: the worker keeps it until its texture exists, whichever job runs first.
      if(!known.sent){kinds.push(source.image.constructor.name);item.image=await createImageBitmap(source.image);transfer.push(item.image);fresh.push(known);known.sent=true}
      list.push(item);images.push(item)
     }
    }
   }catch(error){for(const item of images)item.image?.close?.();for(const known of fresh)known.sent=false;this.reason=error?.name||'error';return null}
   if(entry.dead){for(const item of images)item.image?.close?.();for(const known of fresh)known.sent=false;return CANCELLED}
   t=this.spend('upload',t)
   const sentAt=t,pending=link.call({job,rank:entry.demand()},transfer)
   entry.id=pending.id;entry.posted=true;this.rerank()
   t=this.spend('post',sentAt) // main thread: the clone and the hand-over
   this.note(t-sentAt,images.length,kinds)
   let result
   try{result=await pending}finally{entry.posted=false}
   this.rerank()
   t=performance.now();stats.ms.wait+=t-sentAt // from the post to the answer: the worker's queue and its work
   if(result.cancelled)return CANCELLED
   // The worker's own times, apart from the main thread's (w + name).
   this.jobMs=(result.ms?.upload??0)+(result.ms?.draw??0)+(result.ms?.copy??0)
   for(const [name,value] of Object.entries(result.ms??{})){const key='w'+name[0].toUpperCase()+name.slice(1);stats.ms[key]=name.startsWith('max')?Math.max(stats.ms[key]??0,value):(stats.ms[key]??0)+value}
   {const {upload=0,copy=0,nUpload=0}=result.ms??{};if(upload+copy>8){stats.wSlow??=[];if(stats.wSlow.length<20)stats.wSlow.push([Math.round(upload),Math.round(copy),nUpload])}} // single jobs over 8 ms: [upload, copy, textures uploaded]
   for(const key of result.evicted??[]){const image=byKey.get(key)?.deref();if(image){const known=entries.get(image);if(known&&!known.loaded){entries.delete(image);byKey.delete(key)}}}
   if(result.missing){
    // The worker no longer has these textures (or bitmaps): send them again.
    for(const key of result.missing){const image=byKey.get(key)?.deref(),known=image&&entries.get(image);if(!known)continue;if(known.loaded){entries.delete(image);byKey.delete(key)}else known.sent=false}
    continue
   }
   this.reason=result.reason??''
   if(!result.bitmap)return null
   return result.bitmap
  }
  this.reason='textures';return null
 }
}

/** Warps in the worker with WebGL2 (gl-core.js): mipmaps, and the wait for the GPU blocks only the worker. */
export class WebGLWarpManager extends WarpManager{
 constructor(stats){super('gl',stats)}
}

/** Warps in the worker with WebGPU (gpu-core.js), for comparison with WebGL: no mipmaps, so an image finer than its tile is sampled bilinearly, not averaged. */
export class WebGPUWarpManager extends WarpManager{
 constructor(stats){super('gpu',stats)}
}
