// Workers extracting contour levels in parallel (contour-level-worker.js).
// The coordinating atlas worker refines each stage's mesh, then levels are
// taken from one queue in small chunks (their costs differ widely) by the
// coordinator and by every worker that has started; the atlas is the same
// as a sequential build's.
const CHUNK=2

export class LevelPool{
 // Null where workers cannot start workers, or with too few cores to gain.
 static create(init,size=Math.min(4,(globalThis.navigator?.hardwareConcurrency||1)-1)){
  if(size<2||typeof Worker!=='function')return null
  try{return new LevelPool(init,size)}catch{return null}
 }
 constructor(init,size){
  this.workers=Array.from({length:size},()=>new Worker(new URL('./contour-level-worker.js?v=parallel-levels-v1',import.meta.url),{type:'module'}))
  // Each worker joins once its modules are loaded; until then the
  // coordinator works through the queue alone.
  this.starts=this.workers.map(worker=>this.request(worker,{type:'init',...init},'ready'))
  this.ready=this.workers.map(()=>false)
  this.starts.forEach((start,index)=>start.then(()=>{this.ready[index]=true},()=>{}))
 }
 request(worker,message,type){
  return new Promise((resolve,reject)=>{
   const done=()=>{worker.removeEventListener('message',receive);worker.removeEventListener('error',fail)}
   const receive=({data})=>{if(data.type===type){done();resolve(data)}else if(data.type==='error'){done();reject(Error(data.error))}}
   const fail=event=>{done();reject(Error(event.message||'Contour level worker failed'))}
   worker.addEventListener('message',receive);worker.addEventListener('error',fail);worker.postMessage(message)
  })
 }
 // For BoundedProjectionContourAtlas.refineBlockWith: `local(step)` extracts
 // a level in the coordinator, which takes chunks too.
 extract=async(steps,state,local)=>{
  const queue=steps.slice(),results=[];let omittedComponents=0,stopped=false
  const take=()=>stopped?[]:queue.splice(0,CHUNK)
  const remote=async(worker,index)=>{
   // Workers still starting join when ready; a failed one is skipped.
   try{await this.starts[index]}catch{return}
   if(!queue.length||stopped)return
   await this.request(worker,{type:'mesh',state},'ready')
   for(let chunk=take();chunk.length;chunk=take()){
    const reply=await this.request(worker,{type:'levels',steps:chunk},'levels')
    results.push(...reply.results);omittedComponents+=reply.omittedComponents
    if(reply.results.some(result=>result.reason))stopped=true
   }
  }
  const here=async()=>{
   for(let chunk=take();chunk.length;chunk=take()){
    for(const step of chunk){const result=local(step);results.push(result);if(result.reason){stopped=true;break}}
    // Let worker replies (and starts) through between chunks.
    await new Promise(resolve=>setTimeout(resolve,0))
   }
  }
  await Promise.all([here(),...this.workers.map(remote)])
  return {results,omittedComponents}
 }
 dispose(){for(const worker of this.workers)worker.terminate();this.workers=[]}
}
