// The worker for tiles and the warp. It decodes tile images (load), and runs the warp's core (gl-core.js
// for WebGL, gpu-core.js for WebGPU: textures, the draw, the wait for the GPU and the bitmap). The warp's
// queue is here: jobs arrive as the page makes them, each with a rank (how soon it is needed, lower
// first), and the worker draws them back to back, the most urgent first, without waiting for the page.
// Messages (see worker-link.js):
//  {id,init:'gpu'|'gl'}         -> {id} when the WebGPU or WebGL core is ready, else {id,error}
//  {id,load:{src|blob,cors,key,keep,timeout}} -> {id,bitmap}; the bitmap is kept under key if keep
//  {id,job,rank}                -> {id,bitmap|missing|reason|cancelled,evicted,ms}; job {w,h,smooth,passes:[{data,images,mask?}]} (see gl-core.js)
//  {ranks:[[id,rank]]}, {cancel:[id]} rerank queued jobs; drop those cancelled (answered {id,cancelled})
//  {lock:true|false} no new job starts while the page renders a frame (see warp-manager.js)
//  {forget:key} drops the texture of a source; {release:key} also the kept bitmap.
import {createGpuCore} from './gpu-core.js?v=warp-worker-v25'
import {createGlCore} from './gl-core.js?v=warp-worker-v25'
const ms={},kept=new Map(),staged=new Map(),queue=[];let core=null,starting=null,drawing=false,locked=false,unlock=null

// Bitmaps the page sent with queued jobs wait here until their texture exists, so a job that relies on
// them runs correctly whichever of the two goes first.
const imagesOf=job=>job.passes.flatMap(pass=>pass.images)
function enqueue({id,job,rank=0}){
 for(const item of imagesOf(job))if(item.image)staged.set(item.key,item.image)
 queue.push({id,job,rank});drain()
}
async function drain(){
 if(drawing)return
 drawing=true
 try{
  while(queue.length){
   while(locked)await new Promise(resolve=>{unlock=resolve})
   if(!queue.length)break
   let best=0;for(let i=1;i<queue.length;i++)if(queue[i].rank<queue[best].rank)best=i
   const {id,job}=queue.splice(best,1)[0]
   try{await run(id,job)}catch(error){postMessage({id,error:String(error?.message??error)})}
  }
 }finally{drawing=false}
}
async function run(id,job){
 for(const k in ms)delete ms[k]
 for(const item of imagesOf(job))if(!item.image)item.image=staged.get(item.key)??kept.get(item.key)
 // Diagnostics (bench only, job.diag): 'quarter' warps into half the width and height,  'skip' does no GL work at all, 'discard' draws and
 // copies but hands the page a 1x1 bitmap, 'nodraw' (gl-core.js) uploads but draws nothing and hands back the empty canvas.
 if(job.diag==='quarter'){job.w=Math.ceil(job.w/2);job.h=Math.ceil(job.h/2);for(const {data} of job.passes)for(let i=0;i<data.length;i+=4){data[i]/=2;data[i+1]/=2}}
 if(job.diag==='skip'){const bitmap=await createImageBitmap(new ImageData(1,1));for(const item of imagesOf(job))staged.delete(item.key);postMessage({id,evicted:[],bitmap,ms:{}},[bitmap]);return} // no GL at all
 let out
 try{out=await core.draw(job)}finally{for(const item of imagesOf(job))staged.delete(item.key)}
 const reply={id,evicted:core.takeEvicted()}
 let bitmap=null
 if(!out)reply.reason=core.reason
 else if(out.missing)reply.missing=out.missing
 else bitmap=job.diag==='discard'?(out.close(),await createImageBitmap(new ImageData(1,1))):out
 reply.ms={...ms,maxUpload:ms.upload??0,maxCopy:ms.copy??0}
 if(bitmap){reply.bitmap=bitmap;postMessage(reply,[bitmap])}else postMessage(reply)
}
function reorder({ranks=[],cancel=[]}){
 for(const [id,rank] of ranks){const entry=queue.find(e=>e.id===id);if(entry)entry.rank=rank}
 for(const id of cancel){
  const i=queue.findIndex(e=>e.id===id);if(i<0)continue
  const [{job}]=queue.splice(i,1)
  for(const item of imagesOf(job))if(item.image)staged.delete(item.key)
  postMessage({id,cancelled:true})
 }
}
onmessage=async({data})=>{
 const {id}=data
 try{
  if(data.init){if(core?.dead){starting=null;core=null} // a lost context: a new core
  starting??=(data.init==='gl'?createGlCore:createGpuCore)(ms).then(c=>{core=c});await starting;postMessage({id});return}
  if(data.forget!==undefined){core?.forget(data.forget);return}
  if(data.release!==undefined){core?.forget(data.release);kept.get(data.release)?.close();kept.delete(data.release);return}
  if(data.lock!==undefined){locked=data.lock;if(!locked){unlock?.();unlock=null}return}
  if(data.ranks||data.cancel){reorder(data);return}
  if(data.job){enqueue(data);return}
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
  }
 }catch(error){postMessage({id,error:String(error?.message??error)})}
}
