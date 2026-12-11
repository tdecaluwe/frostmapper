// The worker for tiles and the warp. It decodes tile images (load), and runs the warp's core (gl-core.js
// for WebGL, gpu-core.js for WebGPU: textures, the draw, the wait for the GPU and the bitmap), one job
// at a time (the manager's queue is serial). Messages (see worker-link.js):
//  {id,init:'gpu'|'gl'}         -> {id} when the WebGPU or WebGL core is ready, else {id,error}
//  {id,load:{src|blob,cors,key,keep,timeout}} -> {id,bitmap}; the bitmap is kept under key if keep
//  {id,job}                     -> {id,bitmap|missing|reason,evicted,ms}
//  {forget:key} drops the texture of a source; {release:key} also the kept bitmap.
import {createGpuCore} from './gpu-core.js?v=warp-worker-v13'
import {createGlCore} from './gl-core.js?v=warp-worker-v13'
const ms={},kept=new Map();let core=null,starting=null
onmessage=async({data})=>{
 const {id}=data
 try{
  if(data.init){starting??=(data.init==='gl'?createGlCore:createGpuCore)(ms).then(c=>{core=c});await starting;postMessage({id});return}
  if(data.forget!==undefined){core?.forget(data.forget);return}
  if(data.release!==undefined){core?.forget(data.release);kept.get(data.release)?.close();kept.delete(data.release);return}
  if(data.load){
   const {src,blob,cors,key,keep,timeout}=data.load
   let file=blob
   if(!file){ // a URL to fetch, else the image file itself
    const response=await fetch(src,{mode:'cors',credentials:cors==='use-credentials'?'include':'same-origin',signal:timeout?AbortSignal.timeout(timeout):undefined})
    if(!response.ok)throw new Error('tile '+response.status)
    file=await response.blob()
   }
   const bitmap=await createImageBitmap(file)
   if(!(bitmap.width>0&&bitmap.height>0))throw new Error('empty tile')
   postMessage({id,bitmap}) // a copy goes to the page (not transferred): ours stays
   if(keep)kept.set(key,bitmap);else bitmap.close()
   return
  }
  const {job}=data
  for(const k in ms)delete ms[k]
  for(const item of job.images)if(!item.image&&kept.has(item.key))item.image=kept.get(item.key)
  const out=await core.draw(job)
  const reply={id,evicted:core.takeEvicted()}
  let bitmap=null
  if(!out)reply.reason=core.reason
  else if(out.missing)reply.missing=out.missing
  else bitmap=out
  reply.ms={...ms}
  if(bitmap){reply.bitmap=bitmap;postMessage(reply,[bitmap])}else postMessage(reply)
 }catch(error){postMessage({id,error:String(error?.message??error)})}
}
