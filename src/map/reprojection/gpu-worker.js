// Runs the WebGPU warp's core (gpu-core.js) off the main thread: textures, the draw, the wait
// for the GPU, the read back and the bitmap all happen here. One job at a time (the manager's
// queue is serial). Messages: {id,job} -> {id,bitmap|missing|reason,evicted,ms}; {forget:key}.
import {createGpuCore} from './gpu-core.js?v=warp-worker-v1'
const ms={};let core=null
createGpuCore(ms).then(c=>{core=c;postMessage({id:0})},error=>postMessage({id:0,error:String(error?.message??error)}))
onmessage=async({data})=>{
 if(data.forget!==undefined){core?.forget(data.forget);return}
 const {id,job}=data
 try{
  for(const k in ms)delete ms[k]
  const out=await core.draw(job)
  const reply={id,evicted:core.takeEvicted()}
  let bitmap=null
  if(!out)reply.reason=core.reason
  else if(out.missing)reply.missing=out.missing
  else if(out.buffer){const t=performance.now();bitmap=await createImageBitmap(new ImageData(new Uint8ClampedArray(out.buffer),out.w,out.h),{premultiplyAlpha:'premultiply'});ms.bitmap=(ms.bitmap??0)+performance.now()-t}
  else bitmap=out
  reply.ms={...ms}
  if(bitmap){reply.bitmap=bitmap;postMessage(reply,[bitmap])}else postMessage(reply)
 }catch(error){postMessage({id,error:String(error?.message??error)})}
}
