// The WebGPU counterpart of webgl-warp.js: the same inputs and the same picture
// (all triangles in one draw per source image, a texture per source image, no
// blending), but with no wait on the main thread. WebGL's fence never signals on
// Safari for iOS, and a canvas read back (transferToImageBitmap, createImageBitmap)
// makes the caller wait for the GPU there. The device work is in gpu-core.js; here
// the triangles are prepared (double precision: source coordinates are too large for
// floats) and the core is run either in a worker (createGpuWorkerWarp: the GPU, its
// readback and the bitmap all stay off the main thread; source images cross as
// ImageBitmaps, once each) or on the main thread (createGpuWarp).
//
// Both resolve to {warp, forget, ...} or reject (no WebGPU, no adapter, a shader that
// does not compile). warp() resolves to an image (an ImageBitmap, or in the main thread's
// ring a canvas), or null for a tile it cannot draw (reason in gpu.reason), and rejects
// when the device is unusable or a draw is invalid (the manager then drops WebGPU).
//
// Differences from the WebGL warp: no mipmaps (WebGPU has no generateMipmap), so
// an image finer than its tile is sampled bilinearly, not averaged.
import {createEmpty,extend,getHeight,getWidth} from 'ol/extent.js'
import {createGpuCore} from './gpu-core.js?v=warp-worker-v3'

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

// The core on the main thread. Bitmaps of read-back pixels are made in a small worker.
export async function createGpuWarp(ms={prepare:0,upload:0,draw:0,copy:0}){
 if(typeof createImageBitmap!=='function'||typeof ImageData!=='function')throw new Error('no createImageBitmap')
 const core=await createGpuCore(ms)
 const gpu={reason:'',error:null,useRing:true,warp,forget}
 const keys=new Map();let nextKey=0
 let worker=null,nextId=0;const waiting=new Map()
 try{
  worker=new Worker(new URL('./bitmap-worker.js?v=warp-queue-v11',import.meta.url),{type:'module'})
  worker.onmessage=({data})=>{const w=waiting.get(data.id);waiting.delete(data.id);if(data.error)w?.reject(new Error(data.error));else w?.resolve(data.bitmap)}
  worker.onerror=()=>{for(const w of waiting.values())w.reject(new Error('bitmap worker failed'));waiting.clear();worker=null}
 }catch{worker=null}
 const toBitmap=(buffer,w,h)=>worker
  ?new Promise((resolve,reject)=>{const id=++nextId;waiting.set(id,{resolve,reject});worker.postMessage({id,pixels:buffer,w,h},[buffer])})
  :createImageBitmap(new ImageData(new Uint8ClampedArray(buffer),w,h),{premultiplyAlpha:'premultiply'})
 function forget(image){const key=keys.get(image);if(key!==undefined){core.forget(key);keys.delete(image)}}
 async function warp(...args){
  gpu.reason='';const t=performance.now()
  const job=prepare(...args)
  if(job.reason){gpu.reason=job.reason;return null}
  ms.prepare+=performance.now()-t
  for(const entry of job.images){let key=keys.get(entry.image);if(key===undefined)keys.set(entry.image,key=++nextKey);entry.key=key}
  job.mode=gpu.useRing?'ring':'readback'
  const out=await core.draw(job);core.takeEvicted().forEach(()=>{})
  gpu.reason=core.reason;gpu.error=core.error
  if(!out)return null
  if(out.buffer){const pending=toBitmap(out.buffer,out.w,out.h);return pending}
  return out
 }
 return gpu
}

// The core in a worker: nothing of the GPU's work runs on the main thread.
export async function createGpuWorkerWarp(ms={prepare:0,upload:0,draw:0,copy:0}){
 if(typeof Worker!=='function'||typeof createImageBitmap!=='function')throw new Error('no worker')
 const worker=new Worker(new URL('./gpu-worker.js?v=warp-worker-v3',import.meta.url),{type:'module'})
 const waiting=new Map();let nextId=0,fail=null
 const ready=new Promise((resolve,reject)=>{waiting.set(0,{resolve,reject})})
 worker.onmessage=({data})=>{const w=waiting.get(data.id);waiting.delete(data.id);if(data.error)w?.reject(new Error(data.error));else w?.resolve(data)}
 worker.onerror=event=>{fail=new Error('gpu worker: '+(event.message||'failed'));for(const w of waiting.values())w.reject(fail);waiting.clear()}
 try{await ready}catch(error){worker.terminate();throw error}
 const gpu={reason:'',error:null,useRing:true,worker:true,warp,forget}
 const entries=new Map(),byKey=new Map();let nextKey=0 // image -> {key,version,sent}
 const send=(job,transfer)=>new Promise((resolve,reject)=>{
  if(fail)return reject(fail)
  const id=++nextId;waiting.set(id,{resolve,reject});worker.postMessage({id,job},transfer)})
 function forget(image){const entry=entries.get(image);if(!entry)return;entries.delete(image);byKey.delete(entry.key);if(entry.sent)worker.postMessage({forget:entry.key})}
 async function warp(...args){
  gpu.reason='';let t=performance.now()
  const prepared=prepare(...args)
  if(prepared.reason){gpu.reason=prepared.reason;return null}
  ms.prepare+=performance.now()-t
  for(let attempt=0;attempt<3;attempt++){
   t=performance.now()
   const transfer=[prepared.data.buffer.slice(0)],images=[]
   const job={w:prepared.w,h:prepared.h,data:new Float32Array(transfer[0]),smooth:prepared.smooth,mode:gpu.dummy?'dummy':gpu.useRing?'transfer':'readback',images}
   const fresh=[]
   try{
    for(const source of prepared.images){
     let entry=entries.get(source.image)
     if(entry&&entry.version!==source.version){byKey.delete(entry.key);if(entry.sent)worker.postMessage({forget:entry.key});entry=null}
     if(!entry){entry={key:++nextKey,version:source.version,sent:false};entries.set(source.image,entry);byKey.set(entry.key,source.image)}
     const item={key:entry.key,version:entry.version,width:source.width,height:source.height,uniform:source.uniform}
     if(!entry.sent){item.image=await createImageBitmap(source.image);transfer.push(item.image);fresh.push(entry)}
     images.push(item)
    }
   }catch(error){for(const item of images)item.image?.close?.();gpu.reason=error?.name||'error';return null}
   ms.upload+=performance.now()-t
   t=performance.now();const pending=send(job,transfer);ms.post=(ms.post??0)+performance.now()-t // main thread: the clone and the hand-over
   const result=await pending
   // The worker's own times, apart from the main thread's (w + name).
   for(const [name,value] of Object.entries(result.ms??{})){const key='w'+name[0].toUpperCase()+name.slice(1);ms[key]=(ms[key]??0)+value}
   for(const key of result.evicted??[]){const image=byKey.get(key);if(image){entries.delete(image);byKey.delete(key)}}
   if(result.missing){for(const key of result.missing){const image=byKey.get(key);if(image){const entry=entries.get(image);if(entry)entry.sent=false}}continue}
   gpu.reason=result.reason??'';gpu.error=null
   if(!result.bitmap)return null
   for(const entry of fresh)entry.sent=true
   return result.bitmap
  }
  throw new Error('gpu worker lost its textures')
 }
 return gpu
}
