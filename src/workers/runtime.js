// Worker side of the shared pool (pool.js): runs jobs from handler modules,
// one at a time as far as the CPU goes. A job waiting on I/O (ctx.wait)
// gives the worker back to the pool; when the I/O settles the job asks to
// continue and the pool decides when (its priority among queued work).
//
// Hot swap: a run may name a `candidate`, a newer version of its module
// (hot-swap.js). The worker uses it when it loads and states the same
// `protocol` as the module (an exported number: the job's payload, result,
// requests to the page and the storage formats it shares with the page);
// otherwise, or if it fails to load, the module itself. Jobs already running
// keep their code.
//
// Messages in:  run {id,module,candidate,payload} · resume {id} · cancel {id} · reply {rid,result|error}
// Messages out: suspend {id} · resumable {id} · request {id,rid,topic,data}
//               notify {id,topic,data} · priority {id,priority}
//               done {id,result} · error {id,error,cancelled} · swapped {module,candidate}
//               using {id,url,short} (the module a run executes: its own or the
//               candidate; short: it declares short steps, `export const steps='short'`)
//               suspend {id,yielded} (yielded: by ctx.yield, and resumable at once)
export function createRuntime(post,{load=url=>import(url)}={}){
 const modules=new Map(),jobs=new Map(),replies=new Map();let nextRequest=0
 const cancelledError=()=>Object.assign(new Error('Job cancelled'),{name:'AbortError'})
 const handler=url=>{if(!modules.has(url))modules.set(url,load(url));return modules.get(url)}
 // The handler of a run: its module, or the candidate replacing it (once per pair).
 const choices=new Map()
 const choose=(module,candidate)=>{
  if(!candidate||candidate===module)return handler(module).then(handler=>({handler,url:module}))
  const key=`${module}\n${candidate}`
  if(!choices.has(key))choices.set(key,(async()=>{
   const current=await handler(module)
   try{
    const next=await handler(candidate)
    if(next.protocol!==undefined&&next.protocol===current.protocol){post({type:'swapped',module,candidate});return {handler:next,url:candidate}}
   }catch{modules.delete(candidate)}
   return {handler:current,url:module}
  })())
  return choices.get(key)
 }
 async function run({id,module,candidate,payload}){
  const controller=new AbortController()
  // A job may wait on several things at once (Promise.all). It counts as
  // suspended once it is idle with waits outstanding (checked a macrotask
  // after it last ran); waits settling meanwhile collect, the first asks to
  // resume, and all of them continue together when the pool resumes it.
  // Yields (ctx.yield) continue one per step, in order: branches of a job
  // that yield together (Promise.all) each get a step of their own.
  // `queued`: the pool has been told the job can continue.
  const job={controller,active:true,outstanding:0,settled:[],yields:[],queued:false,checking:false,done:false};jobs.set(id,job)
  // Ends the step; with yields pending the job can continue at once (one message).
  const suspend=()=>{
   job.active=false
   if(job.yields.length){job.queued=true;post({type:'suspend',id,yielded:true})}
   else post({type:'suspend',id})
  }
  const idle=()=>{
   if(job.checking||job.done)return
   job.checking=true
   setTimeout(()=>{
    job.checking=false
    if(!job.done&&job.active&&(job.outstanding>0||job.yields.length))suspend()
   })
  }
  job.resume=()=>{
   job.active=true;job.queued=false
   const settled=job.settled;job.settled=[];for(const gate of settled)gate.resolve()
   job.yields.shift()?.resolve()
   idle()
  }
  const resumable=(shallowRead=false)=>{if(!job.queued){job.queued=true;post({type:'resumable',id,shallowRead})}}
  const wait=async (promise,shallowRead=false)=>{
   if(controller.signal.aborted)throw cancelledError()
   job.outstanding++;idle()
   let outcome
   try{outcome={value:await promise}}catch(error){outcome={error}}
   job.outstanding--
   if(controller.signal.aborted)throw cancelledError()
   if(!job.active){
    await new Promise((resolve,reject)=>{job.settled.push({resolve,reject});resumable(shallowRead===true)})
   }
   if(outcome.error)throw outcome.error
   return outcome.value
  }
  // A request to the page; send() doesn't wait (and so doesn't suspend the
  // job) and may outlive the job: for work shared between jobs, which each
  // wait on it themselves.
  const send=(topic,data,transfer)=>new Promise((resolve,reject)=>{const rid=++nextRequest;replies.set(rid,{resolve,reject});post({type:'request',id,rid,topic,data},transfer)})
  const request=(topic,data)=>wait(send(topic,data))
  // Ends this step: the job continues when the pool resumes it, after more
  // urgent work, before work of its priority queued after it. Between the
  // synchronous chunks of a long computation.
  const pause=async()=>{
   if(controller.signal.aborted)throw cancelledError()
   await new Promise((resolve,reject)=>{
    job.yields.push({resolve,reject})
    // One message: suspended and resumable at once (the pool queues it in the same turn).
    if(job.active)suspend()
    else resumable()
   })
   if(controller.signal.aborted)throw cancelledError()
  }
  const ctx={signal:controller.signal,wait,request,send,yield:pause,fetch:(input,init={})=>wait(fetch(input,{...init,signal:controller.signal})),
   // To the page without waiting for an answer.
   notify:(topic,data,transfer=[])=>post({type:'notify',id,topic,data},transfer),
   // This job's priority from now on (e.g. after its urgent part).
   setPriority:priority=>post({type:'priority',id,priority})}
  try{
   const {handler:chosen,url}=await choose(module,candidate)
   post(chosen.steps==='short'?{type:'using',id,url,short:true}:{type:'using',id,url})
   const output=await chosen.run(payload,ctx)
   post({type:'done',id,result:output?.result},output?.transfer||[])
  }catch(error){
   post({type:'error',id,error:String(error?.stack||error),cancelled:controller.signal.aborted||error?.name==='AbortError'})
  }finally{job.done=true;jobs.delete(id)}
 }
 return function receive(message){
  if(message.type==='run')run(message)
  else if(message.type==='resume')jobs.get(message.id)?.resume()
  else if(message.type==='cancel'){const job=jobs.get(message.id);if(job){job.controller.abort();const gates=[...job.settled,...job.yields];job.settled=[];job.yields=[];for(const gate of gates)gate.reject(cancelledError())}}
  else if(message.type==='reply'){const reply=replies.get(message.rid);replies.delete(message.rid);if(reply)message.error?reply.reject(Error(message.error)):reply.resolve(message.result)}
 }
}
