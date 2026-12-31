// One pool of workers for the app's background computations (pool-worker.js,
// runtime.js). Jobs name a handler module, a priority and optionally an
// affinity key:
//
// - Priorities, most urgent first (the loader's scale, sw.js):
//   'frame' (the next frame cannot be drawn without it), 'frame-visual' (the
//   next frame is drawn worse without it), 'responsive' (an answer the user
//   waits for), 'visual-soon' (what will be seen shortly, refinement),
//   'prefetch' (functionality not in use yet), 'background' (everything
//   else). Within each, a job's optional rank (a number,
//   or a function asked whenever the pool picks the next job, so it can follow
//   the view; lower first) comes before arrival order.
//   Requests a job makes to the page (ctx.request) get the job's rank, so
//   providers can order their own work (e.g. downloads) the same way.
// - Affinity: jobs with the same key go to the same worker, so caches kept
//   in that worker's modules are reused (e.g. decoded elevation tiles). A
//   worker that would otherwise idle takes over a key whose jobs have waited
//   STEAL_MS; a pinned key (state that cannot move) never changes worker.
// - Suspension: a job waiting on I/O (ctx.wait) releases its worker; when
//   the I/O settles, its continuation is queued like a new job, at the same
//   priority but bound to that worker (its stack lives there).
// - A worker runs at most one job's computation at a time.
// - Steps: a job runs as steps, each the synchronous stretch from its start
//   (or a resumption) to its next wait or its end. A step started when the
//   worker reports the module it runs (loading the module is not part of it)
//   or when the pool resumes the job.
// - No stalls (kills), without timers. Time is counted in demand turns: a
//   main-thread task that submits work (new demand: a job continuing after
//   a wait or a yield is not) is one turn,
//   once the previous turn is confirmed: at each turn the pool posts a
//   message to itself, and the next turn counts only after it came back.
//   Workers' messages wait in the same queue, so a step's end, reported
//   before, has normally been handled by then; while the page is too busy to
//   handle messages (input and rendering go first), turns stop counting,
//   rather than piling up for steps that have already ended.
//   Progress is a step ending anywhere in the pool. The pool is under
//   pressure when every worker it may have is running a step and work waits
//   that a worker could take; pressure is the number of turns since the last
//   progress or since it was last not under pressure, whichever is later,
//   else 0. Since the last progress, pressure P allows P-1 kills,
//   at most the pool size. Only a step that started at least two turns ago
//   may be killed, and only one less urgent than the most urgent waiting
//   work (preempted), or one of a job that declares short steps (`export
//   const steps='short'` in its module: its long step is a stall). First the
//   least urgent, then the one holding fewest jobs, then the oldest, then
//   the lowest worker id. The killed worker is
//   terminated and replaced; its job starts again from its payload (jobs are
//   functions of their payload), as do the jobs suspended on it, which lose
//   their stack. A job killed twice fails (StallError); a job whose payload
//   was transferred cannot start again and fails at once. Preemption does
//   not count against a job.
// - ctx.yield() ends a step without waiting on anything: the job continues
//   after more urgent work, keeping its place among work of its priority. No new demand, no
//   turns: a pool nobody asks anything of is never killed.
// - Hot swap: useVersions() names the newest version of job modules (by path,
//   hot-swap.js); a job whose module has a newer one offers it to the worker
//   as a candidate, which the worker takes if its protocol is unchanged
//   (runtime.js). `swapped` maps each module to the version that replaced it.
// - Module usage: each worker reports the module each job runs (its own or
//   the candidate); usage() lists, per worker, the modules it has loaded with
//   their running jobs. A worker that has loaded a replaced module keeps that
//   copy, and its caches, in memory: it drains (takes no new jobs; jobs bound
//   to it by affinity go to other workers, which may briefly exceed the size
//   by the draining ones) and, once it has no jobs (none running or
//   suspended), is retired. Fresh workers load only current modules.
export const PRIORITY={frame:0,'frame-visual':1,responsive:2,'visual-soon':3,prefetch:4,background:5}
const PRIORITY_NAMES=Object.keys(PRIORITY)
const STEAL_MS=40,MAX_KEYS=1024,KILLS_PER_JOB=2

export class WorkerPool{
 constructor({echo=new MessageChannel(),size=defaultSize(),createWorker=()=>new Worker(new URL('./pool-worker.js?v=route-compulsory-cut-shallow-priority-main-v1',import.meta.url),{type:'module'}),providers={}}={}){
  this.size=Math.max(1,size);this.createWorker=createWorker;this.providers=providers;this.jobProviders=new Map()
  this.workers=[];this.queue=[];this.jobs=new Map();this.keys=new Map();this.sequence=0;this.timer=null
  this.stats={started:0,completed:0,cancelled:0,failed:0,suspended:0,resumed:0,stolen:0,peakQueue:0,retired:0,killed:0,preempted:0,restarted:0,stalled:0,steps:0,longSteps:0,longestStep:0}
  // Per job module: steps, steps over 50 ms, longest, kills (readout only).
  this.byModule=new Map()
  // Demand turns and progress (see above).
  this.turn=0;this.turnOpen=false;this.confirming=false
  this.echo=echo;this.echo.port2.onmessage=()=>{this.confirming=false};this.echo.port2.unref?.()
  this.lastProgress=0;this.calm=0;this.killsSinceProgress=0
  this.versions=new Map();this.swapped=new Map();this.workerIds=0
 }
 /** The newest URL of modules, by path: Map(pathname → href). */
 useVersions(versions){this.versions=new Map(versions)}
 // A newer version of `module`, if one is known.
 candidateFor(module){
  if(!this.versions.size)return null
  let path;try{path=new URL(module).pathname}catch{return null}
  const newest=this.versions.get(path)
  return newest&&newest!==module?newest:null
 }
 /** Answers jobs' ctx.request(topic,data) (and receives ctx.notify) on the main thread. */
 provide(topic,provider){this.providers[topic]=provider}
 /** Handles a request by queuing a child job at the parent's priority and rank. */
 provideJob(topic,module,{payloadTransfers,resultTransfers,avoidParentWorker=false,deferToDemand=false}={}){
  this.jobProviders.set(topic,{module,payloadTransfers,resultTransfers,avoidParentWorker,deferToDemand,topic})
 }
 async requestJob(job,worker,{module,payloadTransfers,avoidParentWorker,deferToDemand,topic},payload){
  if(!job||job.worker!==worker)throw Error('Parent job ended')
  const children=job.children??=new Set()
  const child=this.submit({module,payload,transfer:payloadTransfers?.(payload),
   priority:PRIORITY_NAMES[deferToDemand?Math.max(job.priority,PRIORITY.prefetch):job.priority],
   rank:()=>this.rankOf(job,true),
   avoidWorker:avoidParentWorker&&this.size>1?worker:null,routeGroup:job.id,childTopic:topic})
  if(job.worker!==worker||!this.jobs.has(job.id))child.cancel()
  else children.add(child)
  try{return await child.promise}finally{children.delete(child)}
 }
 cancelChildren(job){
  const children=job.children
  if(!children?.size)return
  job.children=null
  queueMicrotask(()=>{for(const child of children)child.cancel()})
 }
 /** {module,payload,transfer,priority,rank,affinity,pinned} → {id,promise,cancel()} */
 submit({module,payload,transfer=[],priority='background',rank=0,affinity=null,pinned=false,avoidWorker=null,routeGroup=null,childTopic=null}){
  if(!(priority in PRIORITY))throw Error(`Unknown job priority: ${priority}`)
  const id=++this.sequence
  const job={id,module,payload,transfer,priority:PRIORITY[priority],rank,affinity,pinned,avoidWorker,routeGroup,childTopic,state:'queued',worker:null,kills:0}
  job.promise=new Promise((resolve,reject)=>{job.resolve=resolve;job.reject=reject})
  this.jobs.set(id,job);this.enqueue({type:'run',job,since:performance.now()});job.order=this.queue.at(-1).order;this.demand();this.dispatch();this.relieve()
  return {id,promise:job.promise,cancel:()=>this.cancel(id)}
 }
 cancel(id){
  const job=this.jobs.get(id);if(!job)return
  this.queue=this.queue.filter(item=>item.job!==job)
  if(job.worker&&job.state!=='queued')job.worker.instance.postMessage({type:'cancel',id})
  this.finish(job,'cancelled',null,Object.assign(new Error('Job cancelled'),{name:'AbortError'}))
  this.dispatch()
 }
 enqueue(item,order=++this.sequence){
  item.order=order;this.queue.push(item);this.stats.peakQueue=Math.max(this.stats.peakQueue,this.queue.length)
 }
 // One turn per main-thread task that submits work (new demand; a job
 // continuing is not), once the previous turn is confirmed.
 demand(){
  if(!this.turnOpen&&!this.confirming){
   this.turn++;this.turnOpen=true;queueMicrotask(()=>{this.turnOpen=false})
   this.confirming=true;this.echo.port1.postMessage(0)
  }
 }
 moduleStats(module){
  let name=module;try{name=new URL(module).pathname.split('/').pop()}catch{}
  if(!this.byModule.has(name))this.byModule.set(name,{steps:0,long:0,longest:0,preempted:0,stalled:0})
  return this.byModule.get(name)
 }
 /** One line on the pool so far: jobs, kills, and step lengths per job module (as the page saw them). */
 summary(){
  const s=this.stats,modules=[...this.byModule].sort((a,b)=>b[1].longest-a[1].longest)
   .map(([name,m])=>`${name.replace(/\.js$/,'')} ${m.steps} steps, ${m.long} over 50 ms, longest ${m.longest}${m.preempted||m.stalled?`, kills: ${m.preempted} preempted, ${m.stalled} stalled`:''}`)
  return `worker pool now: ${this.workers.length}/${this.size} workers · ${s.completed} done · ${s.failed} failed · ${s.killed} killed (${s.preempted} preempted, ${s.stalled} jobs failed as stalled) · ${s.restarted} restarted · ${modules.join(' · ')||'no steps yet'}`
 }
 // A step ended somewhere: progress.
 progress(worker){
  // Step lengths, for the readout only: no decision uses time.
  if(worker.step){
   const ms=Math.round(performance.now()-worker.step.at),entry=this.moduleStats(worker.step.job.module)
   this.stats.steps++;entry.steps++
   if(ms>50){this.stats.longSteps++;entry.long++}
   this.stats.longestStep=Math.max(this.stats.longestStep,ms);entry.longest=Math.max(entry.longest,ms)
  }
  worker.step=null;this.lastProgress=this.turn;this.killsSinceProgress=0}
 // Under pressure, kills stalled steps (see above).
 relieve(){
  const taking=this.workers.filter(worker=>!this.draining(worker))
  // Not under pressure: remembered, pressure counts from here.
  if(taking.length<this.size||!taking.every(worker=>worker.active)||!this.queue.length){this.calm=this.turn;return}
  // Would killing `worker` let waiting work run? Work any worker may take, or work tied to it.
  const free=this.queue.some(item=>item.type==='run'&&!(item.job.pinned&&this.keys.get(item.job.affinity)?.active))
  const useful=worker=>free||this.queue.some(item=>item.type==='resume'?item.worker===worker:this.keys.get(item.job.affinity)===worker)
  const pressure=this.turn-Math.max(this.lastProgress,this.calm)
  const allowed=Math.min(pressure-1,this.size)-this.killsSinceProgress
  if(allowed<=0)return
  const urgent=Math.min(...this.queue.map(item=>item.job.priority))
  // A step less urgent than the waiting work (preempted), or a step of a
  // job that declares short steps (stalled). Killing a long step of a job
  // without that contract for work as urgent would only trade it for another.
  const candidates=taking.filter(worker=>worker.step&&worker.step.turn<=this.turn-2&&(worker.step.job.priority>urgent||worker.step.job.short)&&useful(worker))
   .sort((a,b)=>b.step.job.priority-a.step.job.priority||a.jobs.size-b.jobs.size||a.step.turn-b.step.turn||a.id-b.id)
  for(const worker of candidates.slice(0,allowed))this.kill(worker,worker.step.job.priority<=urgent)
  if(candidates.length)this.dispatch()
 }
 // `stalled`: killed for running too long, not to make way for more urgent
 // work; only that counts against the job (KILLS_PER_JOB).
 kill(worker,stalled){
  this.killsSinceProgress++;this.stats.killed++;if(!stalled)this.stats.preempted++
  this.moduleStats(worker.step.job.module)[stalled?'stalled':'preempted']++
  const running=worker.step.job
  this.workers=this.workers.filter(other=>other!==worker)
  this.queue=this.queue.filter(item=>!(item.type==='resume'&&item.worker===worker))
  try{worker.instance.terminate()}catch{}
  console.warn(`Worker pool: killed worker ${worker.id}, ${stalled?'stalled':'preempted'} on ${running.module} for ${this.turn-worker.step.turn} turns`)
  for(const job of [...worker.jobs.values()]){
   worker.jobs.delete(job.id)
   const loaded=job.using&&worker.modules.get(job.using);if(loaded)loaded.running--
   job.using=null;job.worker=null
   this.cancelChildren(job)
   if(job===running&&stalled&&++job.kills>=KILLS_PER_JOB){this.stats.stalled++;this.finish(job,'failed',null,Object.assign(new Error(`Job stalled its worker ${job.kills} times: ${job.module}`),{name:'StallError'}));continue}
   if(job.transfer.length){this.finish(job,'failed',null,Object.assign(new Error(`Job killed and cannot start again (transferred payload): ${job.module}`),{name:'StallError'}));continue}
   // From its payload, behind the work already waiting.
   job.state='queued';this.stats.restarted++
   this.enqueue({type:'run',job,since:performance.now()})
  }
 }
 finish(job,state,result,error){
  if(!this.jobs.has(job.id))return
  this.jobs.delete(job.id);job.state=state
  this.cancelChildren(job)
  if(job.worker){
   job.worker.jobs.delete(job.id);if(job.worker.active===job)job.worker.active=null;if(job.worker.step?.job===job)job.worker.step=null
   const loaded=job.using&&job.worker.modules.get(job.using);if(loaded){loaded.running--;loaded.lastUsed=Date.now()}
  }
  if(state==='done'){this.stats.completed++;job.resolve(result)}
  else{this.stats[state==='cancelled'?'cancelled':'failed']++;job.reject(error)}
 }
 // The worker a key is bound to (LRU), if any.
 bound(key){
  if(key===null)return null
  const worker=this.keys.get(key);if(!worker)return null
  if(!this.workers.includes(worker)||this.draining(worker)){this.keys.delete(key);return null}
  this.keys.delete(key);this.keys.set(key,worker);return worker
 }
 bind(key,worker){
  if(key===null)return
  this.keys.delete(key);this.keys.set(key,worker)
  while(this.keys.size>MAX_KEYS)this.keys.delete(this.keys.keys().next().value)
 }
 // A job's current rank (asked at most once per dispatch, unless fresh).
 rankOf(job,fresh=false){
  if(typeof job.rank!=='function')return job.rank
  if(fresh){try{return Number(job.rank())||0}catch{return 0}}
  if(job.rankedAt!==this.dispatches){job.rankedAt=this.dispatches;try{job.ranked=Number(job.rank())||0}catch{job.ranked=0}}
  return job.ranked
 }
 // Highest priority first, then lowest rank, then oldest.
 better(a,b){
  if(!b)return true
  if(a.job.priority!==b.job.priority)return a.job.priority<b.job.priority
  const ra=this.rankOf(a.job),rb=this.rankOf(b.job)
  if(ra!==rb)return ra<rb
  const shallow=Boolean(a.shallowRead),otherShallow=Boolean(b.shallowRead)
  return shallow!==otherShallow?shallow:a.order<b.order
 }
 routePressure(worker,group){
  let count=0
  for(const pending of worker.jobs.values()){
   if(pending.state!=='suspended'&&pending.state!=='resumable')continue
   if(pending.id===group||pending.routeGroup===group&&pending.childTopic==='route-source-decode')count++
  }
  return count
 }
 pick(worker,now){
  let own=null,steal=null;const draining=this.draining(worker)
  for(const item of this.queue){
   if(item.type==='resume'){if(item.worker===worker&&this.better(item,own))own=item;continue}
   if(draining)continue
   if(item.job.avoidWorker&&this.routePressure(worker,item.job.routeGroup)>0&&
    this.workers.some(other=>other!==worker&&!other.active&&!this.draining(other)&&
     this.routePressure(other,item.job.routeGroup)<this.routePressure(worker,item.job.routeGroup)))continue
   const owner=this.bound(item.job.affinity)
   if(!owner||owner===worker){if(this.better(item,own))own=item;continue}
   if(!item.job.pinned&&owner.active&&now-item.since>=STEAL_MS&&this.better(item,steal))steal=item
  }
  return own??steal
 }
 dispatch(){
  clearTimeout(this.timer);this.timer=null;this.dispatches=(this.dispatches||0)+1
  const now=performance.now()
  for(;;){
   let progressed=false
   for(const worker of this.workers){
    if(worker.active||!this.queue.length)continue
    const item=this.pick(worker,now);if(!item)continue
    this.queue.splice(this.queue.indexOf(item),1);progressed=true
    if(item.type==='resume'){worker.active=item.job;item.job.state='running';worker.step={job:item.job,turn:this.turn,at:performance.now()};this.stats.resumed++;worker.instance.postMessage({type:'resume',id:item.job.id});continue}
    const job=item.job,owner=this.bound(job.affinity)
    if(owner&&owner!==worker)this.stats.stolen++
    this.bind(job.affinity,worker)
    job.worker=worker;job.state='running';worker.active=job;worker.step=null;worker.jobs.set(job.id,job);this.stats.started++
    // A candidate a worker has already taken is sent as the module itself: fresh workers never load the replaced one.
    const candidate=this.candidateFor(job.module),module=candidate&&this.swapped.get(job.module)===candidate?candidate:job.module
    worker.instance.postMessage({type:'run',id:job.id,module,candidate:module===candidate?null:candidate,payload:job.payload},job.transfer)
   }
   if(!progressed)break
  }
  // Another worker when every worker is busy and work is waiting that a new
  // one may take: unbound, or bound to a busy worker for STEAL_MS.
  const takeable=item=>item.type==='run'&&(!this.bound(item.job.affinity)||!item.job.pinned&&now-item.since>=STEAL_MS)
  const taking=this.workers.filter(worker=>!this.draining(worker))
  if(taking.length<this.size&&taking.every(worker=>worker.active)&&this.queue.some(takeable)){this.spawn();return this.dispatch()}
  // Work bound to busy workers becomes stealable after STEAL_MS.
  if(this.queue.some(item=>item.type==='run'&&!item.job.pinned))this.timer=setTimeout(()=>this.dispatch(),STEAL_MS)
 }
 spawn(){
  const worker={id:++this.workerIds,instance:this.createWorker(),active:null,step:null,jobs:new Map(),modules:new Map()}
  worker.instance.addEventListener('message',event=>this.receive(worker,event.data))
  worker.instance.addEventListener('error',event=>this.fail(worker,event.message||'Pool worker failed'))
  this.workers.push(worker)
 }
 receive(worker,message){
  const job=this.jobs.get(message.id)
  if(message.type==='request'){
   const reply=(data,transfer=[])=>worker.instance.postMessage({type:'reply',rid:message.rid,...data},transfer)
   const reject=error=>reply({error:String(error?.message||error)})
   const handler=this.jobProviders.get(message.topic)
   if(handler){
    this.requestJob(job,worker,handler,message.data)
     .then(result=>reply({result},handler.resultTransfers?.(result))).catch(reject)
    return
   }
   const provider=this.providers[message.topic]
   if(!provider){reply({error:`No provider for ${message.topic}`});return}
   const rank=job?()=>this.rankOf(job,true):()=>0
   const group=job?.routeGroup??job?.id
   const isCurrent=()=>this.jobs.has(group)
   Promise.resolve().then(()=>provider(message.data,{rank,isCurrent,group})).then(result=>reply({result}),reject)
   return
  }
  if(message.type==='swapped'){
   // The worker loaded the replaced module too (to compare protocols): it counts as holding it.
   if(!worker.modules.has(message.module))worker.modules.set(message.module,{running:0,lastUsed:Date.now()})
   if(this.swapped.get(message.module)!==message.candidate){this.swapped.set(message.module,message.candidate);console.info(`Hot swap: ${message.module} → ${message.candidate}`)}
   this.retireIdle();return
  }
  if(message.type==='using'){this.using(worker,job,message.url);if(job)job.short=!!message.short;if(job&&worker.active===job)worker.step={job,turn:this.turn,at:performance.now()};return}
  if(message.type==='notify'){try{this.providers[message.topic]?.(message.data)}catch(error){console.error(`Pool notification ${message.topic} failed:`,error)}return}
  if(!job){if(worker.active?.id===message.id){worker.active=null;this.progress(worker)}this.dispatch();return}
  if(message.type==='priority'){if(message.priority in PRIORITY)job.priority=PRIORITY[message.priority];return}
  if(message.type==='suspend'){
   job.state='suspended';if(worker.active===job)worker.active=null;this.progress(worker);this.stats.suspended++
   // After ctx.yield the job continues at once, keeping its place among work of its priority.
   if(message.yielded){job.state='resumable';this.enqueue({type:'resume',job,worker,since:performance.now()},job.order)}
  }
  else if(message.type==='resumable'){
   job.state='resumable'
   const shallowRead=message.shallowRead===true&&job.childTopic==='route-source-decode'&&
    job.payload.rows>0&&job.payload.rows<=9
   this.enqueue({type:'resume',job,worker,since:performance.now(),shallowRead})
  }
  else if(message.type==='done'){this.progress(worker);this.finish(job,'done',message.result)}
  else if(message.type==='error')this.progress(worker),this.finish(job,message.cancelled?'cancelled':'failed',null,Object.assign(new Error(message.error),{name:message.cancelled?'AbortError':'Error'}))
  this.retireIdle()
  this.dispatch()
  this.relieve()
 }
 // Holding a replaced module: takes no new jobs, retired once idle.
 draining(worker){return this.swapped.size>0&&[...worker.modules.keys()].some(url=>this.swapped.has(url))}
 // A worker's module, as it reports running it for `job` (if still known).
 using(worker,job,url){
  if(!worker.modules.has(url))worker.modules.set(url,{running:0,lastUsed:Date.now()})
  if(job&&!job.using){job.using=url;worker.modules.get(url).running++}
 }
 /** Modules loaded per worker: [{id, active, jobs, modules:[{url, path, running, lastUsed, replaced}]}]. */
 usage(){
  return this.workers.map(worker=>({id:worker.id,active:!!worker.active,jobs:worker.jobs.size,modules:[...worker.modules].map(([url,{running,lastUsed}])=>{
   let path=url;try{path=new URL(url).pathname}catch{}
   return {url,path,running,lastUsed,replaced:this.swapped.has(url)}
  })}))
 }
 // Retires workers without jobs that hold a replaced module (see above).
 retireIdle(){
  if(!this.swapped.size)return
  for(const worker of [...this.workers]){
   if(worker.active||worker.jobs.size||!this.draining(worker))continue
   this.workers=this.workers.filter(other=>other!==worker)
   try{worker.instance.terminate()}catch{}
   this.stats.retired++
  }
 }
 // A failed worker's jobs fail; its keys move on with the next job.
 fail(worker,reason){
  this.workers=this.workers.filter(other=>other!==worker)
  this.queue=this.queue.filter(item=>!(item.type==='resume'&&item.worker===worker))
  for(const job of [...worker.jobs.values()])this.finish(job,'failed',null,Error(reason))
  try{worker.instance.terminate()}catch{}
  this.dispatch()
 }
 dispose(){
  clearTimeout(this.timer);this.echo.port1.close();this.echo.port2.close()
  for(const job of [...this.jobs.values()])this.finish(job,'cancelled',null,Object.assign(new Error('Pool disposed'),{name:'AbortError'}))
  for(const worker of this.workers)worker.instance.terminate()
  this.workers=[];this.queue=[]
 }
}

// Cores minus one for the page, at most six.
export function defaultSize(){return Math.max(1,Math.min(6,(globalThis.navigator?.hardwareConcurrency||2)-1))}

let shared=null
// The app's pool (created on first use).
export function workerPool(){return shared??=new WorkerPool()}
