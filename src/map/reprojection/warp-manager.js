// Warps reprojected tiles in the worker (gpu-worker.js). The page prepares each tile's triangles in
// double precision (source coordinates are too large for a GPU's floats), hands them over with the
// source images, and gets the tile back as an ImageBitmap: the GPU, the wait for it and the bitmap
// all stay off the main thread. The core in the worker draws all triangles in one call per source
// image, a texture per source image (the same inputs as OpenLayers' canvas warp, ol/reproj.js).
//
// A source image the worker decoded itself (worker-tile-load.js) is already there; any other crosses
// once, as an ImageBitmap. The queue is serial, and its most urgent tile goes first (demand(),
// tile-demand.js). submit() resolves to the tile's ImageBitmap, to null (use OpenLayers' canvas warp:
// the tile cannot be drawn, or the manager is out of use) or to CANCELLED (cancelled() was true when
// its turn came). Subclasses name the core: WebGLWarpManager, WebGPUWarpManager.
import {createEmpty,extend,getHeight,getWidth} from 'ol/extent.js'
import {workerLink} from './worker-link.js?v=warp-worker-v13'
import {workerKey} from './worker-tile-load.js?v=warp-worker-v13'

export const CANCELLED=Symbol('cancelled')
const version=image=>image.currentSrc||image.src||''

// The job for one tile, or {reason}. images[i].image is the source image itself.
function prepare(width,height,pixelRatio,sourceResolution,sourceExtent,targetResolution,targetExtent,triangulation,sources,gutter,renderEdges,interpolate){
 if(renderEdges||!sources.length)return {reason:'options'}
 const triangles=triangulation.getTriangles()
 const w=Math.round(pixelRatio*width),h=Math.round(pixelRatio*height)
 const images=sources.filter(src=>src.image&&src.image.width>0&&src.image.height>0)
 // Vertices: target pixels (rounded as the canvas warp does) and their position in the sources' common extent.
 const extent=createEmpty();for(const src of sources)extend(extent,src.extent)
 const left=targetExtent[0],top=targetExtent[3],x0=extent[0],y1=extent[3],sw=getWidth(extent),sh=getHeight(extent)
 const data=new Float32Array(triangles.length*12);let i=0
 for(const {source,target} of triangles)for(let k=0;k<3;k++){
  data[i++]=Math.round((target[k][0]-left)/targetResolution*pixelRatio);data[i++]=Math.round((top-target[k][1])/targetResolution*pixelRatio)
  data[i++]=(source[k][0]-x0)/sw;data[i++]=(y1-source[k][1])/sh
 }
 const rect=e=>[(e[0]-x0)/sw,(y1-e[3])/sh,(e[2]-x0)/sw,(y1-e[1])/sh]
 return {w,h,data,smooth:interpolate!==false,images:images.map(({image,extent:e,clipExtent})=>({
  image,version:version(image),width:image.width,height:image.height,
  uniform:[w,h,0,0,...rect(e),...(clipExtent?rect(clipExtent):[-1e9,-1e9,1e9,1e9]),gutter/image.width,gutter/image.height,1-2*gutter/image.width,1-2*gutter/image.height]}))}
}

export class WarpManager{
 /** api: 'gl' or 'gpu' (the worker's core); stats: the counters to fill (see warp.js). */
 constructor(api,stats){
  this.api=api;this.stats=stats;stats.api=api
  this.queue=[];this.busy=false;this.failed=false;this.link=null;this.reason=''
  this.entries=new WeakMap();this.byKey=new Map();this.nextKey=1e9 // image -> {key,version,sent,loaded} (weak: a tile's image can go); key -> its image; own keys apart from the loader's
  this.ready=this.start().then(()=>this.pump(),error=>this.fail(error))
 }
 async start(){
  const link=workerLink()
  if(!link)throw new Error('no worker')
  await link.call({init:this.api}) // rejects when the worker has no such core
  link.keep=true;this.link=link
 }
 fail(error){
  this.failed=true;this.stats.error=String(error?.message??error)
  for(const entry of this.queue.splice(0))entry.resolve(null)
 }
 submit(args,{demand=()=>0,cancelled=()=>false}={}){
  if(this.failed)return null
  const {stats}=this
  return new Promise(resolve=>{this.queue.push({args,demand,cancelled,resolve});stats.queued++;stats.maxQueued=Math.max(stats.maxQueued,this.queue.length);this.pump()})
 }
 pump(){
  while(!this.busy&&this.link&&!this.failed&&this.queue.length){
   let best=0;for(let i=1;i<this.queue.length;i++)if(this.queue[i].demand()<this.queue[best].demand())best=i
   const entry=this.queue.splice(best,1)[0]
   if(entry.cancelled()){entry.resolve(CANCELLED);continue}
   this.busy=true;const since=performance.now(),{stats}=this
   this.warp(entry.args).then(bitmap=>{
    this.busy=false;stats.ms.wait+=performance.now()-since
    if(bitmap)stats.warped++;else{stats.canvas++;stats.reasons[this.reason||'other']=(stats.reasons[this.reason||'other']??0)+1}
    entry.resolve(bitmap);this.pump()
   },error=>{this.busy=false;entry.resolve(null);this.fail(error)})
  }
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
 async warp(args){
  const {link,entries,byKey,stats}=this
  this.reason='';let t=performance.now()
  const prepared=prepare(...args)
  if(prepared.reason){this.reason=prepared.reason;return null}
  t=this.spend('prepare',t)
  for(let attempt=0;attempt<3;attempt++){
   const transfer=[prepared.data.buffer.slice(0)],images=[]
   const job={w:prepared.w,h:prepared.h,data:new Float32Array(transfer[0]),smooth:prepared.smooth,images}
   const fresh=[],kinds=[]
   try{
    for(const source of prepared.images){
     let entry=entries.get(source.image)
     if(entry&&entry.version!==source.version){byKey.delete(entry.key);if(entry.sent)link.post({forget:entry.key});entry=null}
     if(!entry){
      const loaded=workerKey(source.image)
      entry=loaded!==undefined?{key:loaded,version:source.version,sent:true,loaded:true}:{key:++this.nextKey,version:source.version,sent:false,loaded:false}
      entries.set(source.image,entry);byKey.set(entry.key,new WeakRef(source.image))
     }
     const item={key:entry.key,version:entry.version,width:source.width,height:source.height,uniform:source.uniform}
     if(!entry.sent){kinds.push(source.image.constructor.name);item.image=await createImageBitmap(source.image);transfer.push(item.image);fresh.push(entry)}
     images.push(item)
    }
   }catch(error){for(const item of images)item.image?.close?.();this.reason=error?.name||'error';return null}
   t=this.spend('upload',t)
   const sentAt=t,pending=link.call({job},transfer);t=this.spend('post',sentAt) // main thread: the clone and the hand-over
   this.note(t-sentAt,images.length,kinds)
   const result=await pending;t=performance.now()
   // The worker's own times, apart from the main thread's (w + name).
   for(const [name,value] of Object.entries(result.ms??{})){const key='w'+name[0].toUpperCase()+name.slice(1);stats.ms[key]=(stats.ms[key]??0)+value}
   for(const key of result.evicted??[]){const image=byKey.get(key)?.deref();if(image){const entry=entries.get(image);if(entry&&!entry.loaded){entries.delete(image);byKey.delete(key)}}}
   if(result.missing){
    // The worker no longer has these textures (or bitmaps): send them again.
    for(const key of result.missing){const image=byKey.get(key)?.deref(),entry=image&&entries.get(image);if(!entry)continue;if(entry.loaded){entries.delete(image);byKey.delete(key)}else entry.sent=false}
    continue
   }
   this.reason=result.reason??''
   if(!result.bitmap)return null
   for(const entry of fresh)entry.sent=true
   return result.bitmap
  }
  this.reason='textures';return null
 }
}
