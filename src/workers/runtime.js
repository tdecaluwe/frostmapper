// Worker side of the shared pool (pool.js): runs jobs from handler modules,
// one at a time as far as the CPU goes. A job waiting on I/O (ctx.wait)
// gives the worker back to the pool; when the I/O settles the job asks to
// continue and the pool decides when (its priority among queued work).
//
// Messages in:  run {id,module,payload} · resume {id} · cancel {id} · reply {rid,result|error}
// Messages out: suspend {id} · resumable {id} · request {id,rid,topic,data}
//               notify {id,topic,data} · priority {id,priority}
//               done {id,result} · error {id,error,cancelled}
export function createRuntime(post,{load=url=>import(url)}={}){
 const modules=new Map(),jobs=new Map(),replies=new Map();let nextRequest=0
 const cancelledError=()=>Object.assign(new Error('Job cancelled'),{name:'AbortError'})
 const handler=url=>{if(!modules.has(url))modules.set(url,load(url));return modules.get(url)}
 async function run({id,module,payload}){
  const controller=new AbortController()
  // A job may wait on several things at once (Promise.all). It counts as
  // suspended once it is idle with waits outstanding (checked a macrotask
  // after it last ran); waits settling meanwhile collect, the first asks to
  // resume, and all of them continue together when the pool resumes it.
  const job={controller,active:true,outstanding:0,settled:[],checking:false,done:false};jobs.set(id,job)
  const idle=()=>{
   if(job.checking||job.done)return
   job.checking=true
   setTimeout(()=>{
    job.checking=false
    if(!job.done&&job.active&&job.outstanding>0){job.active=false;post({type:'suspend',id})}
   })
  }
  job.resume=()=>{job.active=true;const settled=job.settled;job.settled=[];for(const gate of settled)gate.resolve();idle()}
  const wait=async promise=>{
   if(controller.signal.aborted)throw cancelledError()
   job.outstanding++;idle()
   let outcome
   try{outcome={value:await promise}}catch(error){outcome={error}}
   job.outstanding--
   if(controller.signal.aborted)throw cancelledError()
   if(!job.active){
    await new Promise((resolve,reject)=>{job.settled.push({resolve,reject});if(job.settled.length===1)post({type:'resumable',id})})
   }
   if(outcome.error)throw outcome.error
   return outcome.value
  }
  // A request to the page; send() doesn't wait (and so doesn't suspend the
  // job) and may outlive the job: for work shared between jobs, which each
  // wait on it themselves.
  const send=(topic,data)=>new Promise((resolve,reject)=>{const rid=++nextRequest;replies.set(rid,{resolve,reject});post({type:'request',id,rid,topic,data})})
  const request=(topic,data)=>wait(send(topic,data))
  const ctx={signal:controller.signal,wait,request,send,fetch:(input,init={})=>wait(fetch(input,{...init,signal:controller.signal})),
   // To the page without waiting for an answer.
   notify:(topic,data,transfer=[])=>post({type:'notify',id,topic,data},transfer),
   // This job's priority from now on (e.g. after its urgent part).
   setPriority:priority=>post({type:'priority',id,priority})}
  try{
   const {run:execute}=await handler(module)
   const output=await execute(payload,ctx)
   post({type:'done',id,result:output?.result},output?.transfer||[])
  }catch(error){
   post({type:'error',id,error:String(error?.stack||error),cancelled:controller.signal.aborted||error?.name==='AbortError'})
  }finally{job.done=true;jobs.delete(id)}
 }
 return function receive(message){
  if(message.type==='run')run(message)
  else if(message.type==='resume')jobs.get(message.id)?.resume()
  else if(message.type==='cancel'){const job=jobs.get(message.id);if(job){job.controller.abort();const settled=job.settled;job.settled=[];for(const gate of settled)gate.reject(cancelledError())}}
  else if(message.type==='reply'){const reply=replies.get(message.rid);replies.delete(message.rid);if(reply)message.error?reply.reject(Error(message.error)):reply.resolve(message.result)}
 }
}
