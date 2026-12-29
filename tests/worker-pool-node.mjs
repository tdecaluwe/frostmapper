// The shared worker pool (src/workers/pool.js) with in-process workers that
// run the real runtime (src/workers/runtime.js): suspension during I/O,
// resumption by priority, affinity and stealing, pinning, cancellation,
// provider requests, worker failure, one computation per worker.
import assert from 'node:assert/strict'
import {WorkerPool} from '../src/workers/pool.js'
import {createRuntime} from '../src/workers/runtime.js'

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
const busy=ms=>{const end=performance.now()+ms;while(performance.now()<end);}
// Handlers by module name. Each sees which worker runs it (ctx.worker) and
// records computation segments, to check one active job per worker.
let log=[],active=new Map()
const segment=(ctx,label,ms=0)=>{
 const count=(active.get(ctx.worker)||0)+1;active.set(ctx.worker,count)
 assert.ok(count===1,`two jobs computing at once on worker ${ctx.worker}`)
 log.push(`${label}@${ctx.worker}`);busy(ms);active.set(ctx.worker,count-1)
}
const handlers={
 compute:{run:async({label,ms=1},ctx)=>{segment(ctx,label,ms);return {result:label}}},
 // Long computation without blocking this test's single thread: the worker
 // stays busy for the pool (no ctx.wait) while timers keep running.
 hold:{run:async({label,ms},ctx)=>{segment(ctx,label);await sleep(ms);return {result:label}}},
 io:{run:async({label,delay,ms=1},ctx)=>{segment(ctx,label+':start',ms);const value=await ctx.wait(sleep(delay).then(()=>label));segment(ctx,label+':end',ms);return {result:value}}},
 cached:{run:async({label,key},ctx)=>{segment(ctx,label);ctx.seen??=null;return {result:ctx.worker}}},
 ask:{run:async({topic},ctx)=>({result:await ctx.request(topic,{n:2})})},
 double:{run:async({n})=>({result:n*2})},
 // Several waits at once, settling at different times.
 many:{run:async({label,delays},ctx)=>{segment(ctx,label+':start');const values=await Promise.all(delays.map(d=>ctx.wait(sleep(d).then(()=>d))));segment(ctx,label+':end');return {result:values}}},
 crash:{run:async()=>{throw Error('boom')}},
 never:{run:async(payload,ctx)=>{await ctx.wait(new Promise(()=>{}));return {result:'unreachable'}}},
 // Synchronous chunks, a step each (ctx.yield between them).
 chunks:{steps:'short',run:async({label,count},ctx)=>{for(let i=0;i<count;i++){if(i)await ctx.yield();segment(ctx,`${label}${i}`)}return {result:label}}},
 // Branches yielding together (Promise.all): each continues in a step of its own.
 fan:{steps:'short',run:async({label,count},ctx)=>{await Promise.all(Array.from({length:count},async(_,i)=>{await ctx.yield();segment(ctx,`${label}${i}`)}));return {result:label}}},
 // A job that declares short steps and then holds its worker: a stall.
 stall:{steps:'short',run:async({label,ms},ctx)=>{segment(ctx,label);await sleep(ms);return {result:label}}},
}
let workerIds=0
class FakeWorker{
 constructor(){
  this.id=++workerIds;this.listeners={message:[],error:[]};this.terminated=false
  const id=this.id
  this.receive=createRuntime(message=>setTimeout(()=>{if(!this.terminated)for(const f of this.listeners.message)f({data:message})}),{load:async name=>({steps:handlers[name].steps,run:(payload,ctx)=>handlers[name].run(payload,Object.assign(ctx,{worker:id}))})})
 }
 addEventListener(type,f){this.listeners[type].push(f)}
 postMessage(message){setTimeout(()=>{if(!this.terminated)this.receive(message)})}
 terminate(){this.terminated=true}
 crash(){for(const f of this.listeners.error)f({message:'worker crashed'})}
}
const pool=(size,options={})=>{workerIds=0;log=[];active=new Map();return new WorkerPool({size,createWorker:()=>new FakeWorker(),...options})}
const tests=[]
async function test(name,fn){await fn();tests.push(name)}

await test('a job waiting on I/O releases its worker; its continuation is queued',async()=>{
 const p=pool(1)
 const a=p.submit({module:'io',payload:{label:'A',delay:30}}),b=p.submit({module:'compute',payload:{label:'B'}})
 assert.equal(await b.promise,'B');assert.equal(await a.promise,'A')
 assert.deepEqual(log,['A:start@1','B@1','A:end@1']);assert.equal(p.stats.suspended,1);assert.equal(p.stats.resumed,1)
})
await test('smoothing prefers an idle worker with fewer waiting jobs from its own route',()=>{
 const p=pool(3)
 try{
  for(let index=0;index<3;index++)p.spawn()
  const [parent,decoder,other]=p.workers
  parent.jobs.set(10,{id:10,state:'resumable'})
  decoder.jobs.set(11,{id:11,state:'suspended',routeGroup:10,childTopic:'route-source-decode'})
  other.jobs.set(12,{id:12,state:'suspended',routeGroup:20,childTopic:'route-source-decode'})
  const item={type:'run',job:{priority:2,rank:0,avoidWorker:parent,routeGroup:10},order:1,since:0}
  p.queue.push(item)
  assert.equal(p.pick(parent,1),null)
  assert.equal(p.pick(decoder,1),null)
  assert.equal(p.pick(other,1),item)
  const continuation={type:'resume',job:{priority:1,rank:0},worker:parent,order:2,since:0}
  p.queue.push(continuation)
  assert.equal(p.pick(parent,1),continuation)
  p.queue.pop()
  other.active={}
  assert.equal(p.pick(parent,1),item)
 }finally{
  // The synthetic jobs are deliberately local to worker queues.
  p.dispose()
 }
})
await test('ready shallow terrain reads break ties after priority and rank',()=>{
 const p=pool(1)
 try{
  const waiting={job:{priority:2,rank:0},order:1}
  const shallow={job:{priority:2,rank:0},order:2,shallowRead:true}
  assert.equal(p.better(shallow,waiting),true)
  assert.equal(p.better(shallow,{...waiting,job:{priority:1,rank:0}}),false)
  assert.equal(p.better(shallow,{...waiting,job:{priority:2,rank:-1}}),false)
  assert.equal(p.better(shallow,{...waiting,shallowRead:true}),false)
 }finally{p.dispose()}
})
await test('a job may wait on several things at once',async()=>{
 const p=pool(1)
 const a=p.submit({module:'many',payload:{label:'A',delays:[30,10,20,10]}}),b=p.submit({module:'compute',payload:{label:'B'}})
 assert.deepEqual(await a.promise,[30,10,20,10]);await b.promise
 assert.deepEqual(log,['A:start@1','B@1','A:end@1'])
 // Every suspension was followed by a resumption.
 assert.ok(p.stats.resumed>=1&&p.stats.suspended===p.stats.resumed)
})
await test('a resumed background job waits behind more urgent work',async()=>{
 const p=pool(1)
 const a=p.submit({module:'io',payload:{label:'A',delay:10},priority:'background'})
 await sleep(5)
 // Queued while A is suspended: a slow interactive job, then another.
 const c=p.submit({module:'hold',payload:{label:'C',ms:25},priority:'frame-visual'}),d=p.submit({module:'compute',payload:{label:'D'},priority:'frame-visual'})
 await Promise.all([a.promise,c.promise,d.promise])
 assert.deepEqual(log,['A:start@1','C@1','D@1','A:end@1'])
})
await test('affinity keeps a key on one worker; idle workers steal after a wait',async()=>{
 const p=pool(2)
 // Keyed I/O jobs suspend quickly, so their worker stays available to them.
 const jobs=Array.from({length:6},(_,i)=>p.submit({module:'io',payload:{label:`K${i}`,delay:5},affinity:'k'}))
 await Promise.all(jobs.map(j=>j.promise))
 assert.equal(new Set(log.map(entry=>entry.split('@')[1])).size,1,'one worker for one key')
 // A key whose worker is blocked by long computation is taken over.
 log=[];const slow=p.submit({module:'hold',payload:{label:'slow',ms:120},affinity:'k'}),next=p.submit({module:'compute',payload:{label:'next'},affinity:'k'})
 await Promise.all([slow.promise,next.promise])
 assert.notEqual(log[0].split('@')[1],log[1].split('@')[1]);assert.ok(p.stats.stolen>=1)
})
await test('pinned keys are never stolen',async()=>{
 const p=pool(2)
 await p.submit({module:'compute',payload:{label:'first'},affinity:'atlas',pinned:true}).promise
 const slow=p.submit({module:'hold',payload:{label:'slow',ms:80},affinity:'atlas',pinned:true}),next=p.submit({module:'compute',payload:{label:'next'},affinity:'atlas',pinned:true})
 await Promise.all([slow.promise,next.promise])
 assert.equal(new Set(log.map(entry=>entry.split('@')[1])).size,1)
})
await test('cancelling queued and suspended jobs',async()=>{
 const p=pool(1)
 const blocker=p.submit({module:'hold',payload:{label:'blocker',ms:20}}),queued=p.submit({module:'compute',payload:{label:'queued'}})
 queued.cancel();await assert.rejects(queued.promise,{name:'AbortError'});await blocker.promise
 const waiting=p.submit({module:'never'});await sleep(10);waiting.cancel()
 await assert.rejects(waiting.promise,{name:'AbortError'})
 assert.equal(await p.submit({module:'compute',payload:{label:'after'}}).promise,'after')
 assert.ok(!log.includes('queued@1'))
})
await test('within a priority, lower rank first; a rank function is asked again at each pick',async()=>{
 const p=pool(1)
 const first=p.submit({module:'hold',payload:{label:'busy',ms:15},priority:'frame-visual'})
 await sleep(2)
 // Queued in this order; ranks reorder them. B's rank changes while it waits
 // (as a tile's demand does when the view moves): it then runs before C.
 let rankB=5
 const a=p.submit({module:'compute',payload:{label:'A'},priority:'frame-visual',rank:3})
 const b=p.submit({module:'compute',payload:{label:'B'},priority:'frame-visual',rank:()=>rankB})
 const c=p.submit({module:'compute',payload:{label:'C'},priority:'frame-visual',rank:1})
 const d=p.submit({module:'compute',payload:{label:'D'},priority:'background',rank:-10})
 rankB=0
 await Promise.all([first,a,b,c,d].map(job=>job.promise))
 assert.deepEqual(log,['busy@1','B@1','C@1','A@1','D@1'])
})
await test('providers see the requesting job\'s rank',async()=>{
 let seen=null
 const p=pool(1,{providers:{double:({n},{rank})=>{seen=rank();return n*2}}})
 assert.equal(await p.submit({module:'ask',payload:{topic:'double'},rank:()=>42}).promise,4)
 assert.equal(seen,42)
})
await test('a requested job can run on the parent worker while its parent waits',async()=>{
 const p=pool(1)
 p.provideJob('queued-double','double')
 const parent=p.submit({module:'ask',payload:{topic:'queued-double'},priority:'responsive',rank:3})
 assert.equal(await parent.promise,4)
 assert.equal(p.stats.completed,2)
 assert.equal(p.workers.length,1)
 p.dispose()
})
await test('cancelling a parent cancels its queued or running child work',async()=>{
 const p=pool(1)
 p.provideJob('queued-never','never')
 const parent=p.submit({module:'ask',payload:{topic:'queued-never'},priority:'responsive',rank:3})
 const failed=assert.rejects(parent.promise,{name:'AbortError'})
 let child
 for(let i=0;i<40&&!child;i++){
  await sleep(5)
  child=[...p.jobs.values()].find(job=>job.module==='never')
 }
 assert.ok(child)
 assert.equal(child.priority,p.jobs.get(parent.id).priority)
 assert.equal(p.rankOf(child,true),3)
 const cancelled=assert.rejects(child.promise,{name:'AbortError'})
 parent.cancel()
 await Promise.all([failed,cancelled])
 assert.equal(p.jobs.size,0)
 p.dispose()
})
await test('requests to main-thread providers suspend the job',async()=>{
 const p=pool(1,{providers:{double:({n})=>sleep(5).then(()=>n*2)}})
 assert.equal(await p.submit({module:'ask',payload:{topic:'double'}}).promise,4)
 await assert.rejects(p.submit({module:'ask',payload:{topic:'missing'}}).promise)
})
await test('errors and worker failures reject their jobs; the pool continues',async()=>{
 const p=pool(1)
 await assert.rejects(p.submit({module:'crash'}).promise,/boom/)
 const stuck=p.submit({module:'never'});await sleep(10)
 p.workers[0].instance.crash()
 await assert.rejects(stuck.promise,/worker crashed/)
 assert.equal(await p.submit({module:'compute',payload:{label:'fresh'}}).promise,'fresh')
})
await test('workers are started on demand, up to the pool size',async()=>{
 const p=pool(3)
 await Promise.all(Array.from({length:8},(_,i)=>p.submit({module:'hold',payload:{label:`J${i}`,ms:10}}).promise))
 assert.equal(p.workers.length,3)
 const q=pool(3);await q.submit({module:'compute',payload:{label:'one'}}).promise;assert.equal(q.workers.length,1)
})
// Kills: 'hold' keeps its worker in one step without blocking this thread.
// Each submit after a sleep is a new demand turn.
const count=(label)=>log.filter(entry=>entry.startsWith(label+'@')).length
await test('a stalled step less urgent than waiting work is killed under demand and starts again',async()=>{
 const p=pool(1)
 const a=p.submit({module:'hold',payload:{label:'A',ms:60},priority:'background'});await sleep(5)
 // Turn 2: pressure 2 allows a kill, but A's step started only a turn ago.
 const b=p.submit({module:'compute',payload:{label:'B'},priority:'frame-visual'});await sleep(5)
 assert.equal(p.stats.killed,0)
 // Turn 3: A's step is two turns old.
 const c=p.submit({module:'compute',payload:{label:'C'},priority:'frame-visual'});await sleep(10)
 assert.equal(p.stats.killed,1);assert.equal(await b.promise,'B');assert.equal(await c.promise,'C')
 // A starts again behind B and C, and finishes.
 assert.equal(await a.promise,'A');assert.equal(count('A'),2)
 assert.deepEqual([p.stats.killed,p.stats.restarted,p.stats.stalled],[1,1,0])
})
await test('a stalled step as urgent as the waiting work is not killed',async()=>{
 const p=pool(1)
 const a=p.submit({module:'hold',payload:{label:'A',ms:80}});await sleep(5)
 const rest=[]
 for(let i=0;i<4;i++){rest.push(p.submit({module:'compute',payload:{label:`X${i}`}}));await sleep(5)}
 assert.equal(await a.promise,'A');await Promise.all(rest.map(job=>job.promise))
 assert.equal(p.stats.killed,0)
})
await test('no kills while steps end often enough, however long one step runs',async()=>{
 const p=pool(2)
 const long=p.submit({module:'hold',payload:{label:'long',ms:150}});await sleep(5)
 // Every turn queues two jobs for the one free worker: saturated, with a
 // queue, but the previous turn's jobs ended (progress).
 for(let round=0;round<6;round++){
  const jobs=[0,1].map(i=>p.submit({module:'compute',payload:{label:`R${round}.${i}`}}))
  await Promise.all(jobs.map(job=>job.promise));await sleep(2)
 }
 assert.equal(await long.promise,'long');assert.equal(p.stats.killed,0)
})
await test('the less urgent stalled step is killed first, then the older one',async()=>{
 const p=pool(2)
 const urgent=p.submit({module:'hold',payload:{label:'U',ms:200},priority:'frame-visual'})
 await sleep(5)
 const lazy=p.submit({module:'hold',payload:{label:'L',ms:200},priority:'background'})
 await sleep(5)
 // Pressure 2 then 3: one kill allowed. U is older, but L is less urgent than the waiting work.
 const waiting=[1,2].map(i=>p.submit({module:'compute',payload:{label:`W${i}`},priority:'frame-visual'}))
 await sleep(5);p.submit({module:'compute',payload:{label:'W3'},priority:'frame-visual'});await sleep(5)
 assert.equal(p.stats.killed,1);assert.equal(count('L'),1);assert.equal(count('U'),1)
 await Promise.all(waiting.map(job=>job.promise))
 assert.equal(await urgent.promise,'U');assert.equal(await lazy.promise,'L')
 assert.equal(count('L'),2,'L started again');assert.equal(count('U'),1)
})
await test('a killed job whose payload was transferred fails instead of starting again',async()=>{
 const p=pool(1)
 const a=p.submit({module:'hold',payload:{label:'A',ms:300},transfer:[new ArrayBuffer(8)],priority:'background'}),aFails=assert.rejects(a.promise,{name:'StallError'});await sleep(5)
 const rest=[]
 for(let i=0;i<2;i++){rest.push(p.submit({module:'compute',payload:{label:`X${i}`},priority:'frame-visual'}));await sleep(5)}
 await aFails;assert.equal(p.stats.restarted,0);await Promise.all(rest.map(job=>job.promise))
})
await test('ctx.yield ends a step: more urgent work goes first, work of its priority queued later does not',async()=>{
 const p=pool(1)
 const a=p.submit({module:'chunks',payload:{label:'A',count:3}}),b=p.submit({module:'compute',payload:{label:'B'},priority:'frame-visual'}),c=p.submit({module:'compute',payload:{label:'C'}})
 await Promise.all([a,b,c].map(job=>job.promise))
 assert.deepEqual(log,['A0@1','B@1','A1@1','A2@1','C@1'])
})
await test('branches that yield together continue one per step',async()=>{
 const p=pool(1)
 assert.equal(await p.submit({module:'fan',payload:{label:'F',count:3}}).promise,'F')
 assert.deepEqual(log,['F0@1','F1@1','F2@1'])
 // Three steps after the first: one per branch.
 assert.deepEqual([p.stats.suspended,p.stats.resumed],[3,3])
})
await test('a job that declares short steps and runs a long one stalls: killed even for work as urgent, twice fails',async()=>{
 const p=pool(1)
 const s=p.submit({module:'stall',payload:{label:'S',ms:300}}),sFails=assert.rejects(s.promise,{name:'StallError'});await sleep(5)
 const rest=[]
 for(let i=0;i<2;i++){rest.push(p.submit({module:'compute',payload:{label:`X${i}`}}));await sleep(5)}
 await Promise.all(rest.map(job=>job.promise));await sleep(5)
 assert.equal(p.stats.killed,1);assert.equal(count('S'),2)
 for(let i=2;i<4;i++){rest.push(p.submit({module:'compute',payload:{label:`X${i}`}}));await sleep(5)}
 await sFails;await Promise.all(rest.map(job=>job.promise))
 assert.deepEqual([p.stats.killed,p.stats.preempted,p.stats.stalled],[2,0,1])
})
await test('turns count only once the previous one is confirmed (worker messages are being handled)',async()=>{
 // An echo the test delivers: until then, the page is as if too busy to handle messages.
 const held=[],echo={port1:{postMessage:()=>held.push(1),close(){}},port2:{close(){}}}
 const p=pool(1,{echo})
 const s=p.submit({module:'stall',payload:{label:'S',ms:150}});await sleep(5)
 const rest=[]
 for(let i=0;i<4;i++){rest.push(p.submit({module:'compute',payload:{label:`X${i}`}}));await sleep(5)}
 assert.equal(p.turn,1);assert.equal(p.stats.killed,0)
 // Messages flow again: turns count, and the stall is killed.
 for(let i=4;i<7;i++){echo.port2.onmessage();rest.push(p.submit({module:'compute',payload:{label:`X${i}`}}));await sleep(5)}
 assert.equal(p.stats.killed,1)
 echo.port2.onmessage()
 await Promise.all([s,...rest].map(job=>job.promise))
})
console.log(JSON.stringify({passed:tests},null,1))
process.exit(0)
