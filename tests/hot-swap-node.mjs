// Hot swap of pool jobs: the runtime's choice between a module and its
// candidate (src/workers/runtime.js), the pool's candidates, module usage and
// retirement of idle workers holding replaced modules (src/workers/pool.js),
// and the scan of a deployed version (src/workers/hot-swap.js).
import assert from 'node:assert/strict'
import {WorkerPool} from '../src/workers/pool.js'
import {createRuntime} from '../src/workers/runtime.js'
import {moduleVersions,enableJobHotSwap} from '../src/workers/hot-swap.js'

const tests=[]
async function test(name,fn){await fn();tests.push(name)}
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
const BASE='https://app.test/frost/src/'
const url=(name,tag)=>`${BASE}${name}.js?v=${tag}`
// Job modules by URL: {protocol, run}. A missing one fails to load.
const modules=new Map([
 [url('slope','a'),{protocol:1,run:async({label})=>({result:`a:${label}`})}],
 [url('slope','b'),{protocol:1,run:async({label})=>({result:`b:${label}`})}],
 [url('slope','c'),{protocol:2,run:async({label})=>({result:`c:${label}`})}],
 [url('plain','a'),{run:async()=>({result:'plain a'})}],
 [url('plain','b'),{run:async()=>({result:'plain b'})}],
 [url('slow','a'),{protocol:1,run:async({ms})=>{await sleep(ms);return {result:'slow a'}}}],
 [url('slow','b'),{protocol:1,run:async()=>({result:'slow b'})}],
])
let loads=[]
const load=async href=>{loads.push(href);const module=modules.get(href);if(!module)throw Error(`no ${href}`);return module}

// The runtime alone: run messages in, messages out.
function runtime(){
 const out=[],receive=createRuntime(message=>out.push(message),{load})
 const run=(id,module,candidate,payload={label:id})=>{receive({type:'run',id,module,candidate,payload})}
 const settled=async id=>{for(let i=0;i<100;i++){const done=out.find(m=>m.id===id&&(m.type==='done'||m.type==='error'));if(done)return done;await sleep(1)}throw Error('job did not finish')}
 return {out,run,settled}
}

await test('a candidate with the same protocol replaces the module, and the run reports which one it used',async()=>{
 const r=runtime();r.run(1,url('slope','a'),url('slope','b'))
 assert.equal((await r.settled(1)).result,'b:1')
 assert.deepEqual(r.out.find(m=>m.type==='swapped'),{type:'swapped',module:url('slope','a'),candidate:url('slope','b')})
 assert.deepEqual(r.out.find(m=>m.type==='using'),{type:'using',id:1,url:url('slope','b')})
})
await test('a candidate with another protocol, without one, or failing to load is not used',async()=>{
 const r=runtime()
 r.run(1,url('slope','a'),url('slope','c'));assert.equal((await r.settled(1)).result,'a:1')
 r.run(2,url('plain','a'),url('plain','b'));assert.equal((await r.settled(2)).result,'plain a')
 r.run(3,url('slope','a'),url('slope','missing'));assert.equal((await r.settled(3)).result,'a:3')
 assert.equal(r.out.filter(m=>m.type==='swapped').length,0)
 assert.deepEqual(r.out.filter(m=>m.type==='using').map(m=>m.url),[url('slope','a'),url('plain','a'),url('slope','a')])
})
await test('the choice is made once per module and candidate',async()=>{
 loads=[];const r=runtime()
 for(let id=1;id<=3;id++)r.run(id,url('slope','a'),url('slope','b'))
 for(let id=1;id<=3;id++)assert.equal((await r.settled(id)).result,`b:${id}`)
 assert.deepEqual(loads,[url('slope','a'),url('slope','b')])
})

// The pool over in-process workers running the real runtime.
let workerIds=0
class FakeWorker{
 constructor(){
  this.id=++workerIds;this.listeners={message:[],error:[]};this.terminated=false
  this.receive=createRuntime(message=>setTimeout(()=>{if(!this.terminated)for(const f of this.listeners.message)f({data:message})}),{load})
 }
 addEventListener(type,f){this.listeners[type].push(f)}
 postMessage(message){setTimeout(()=>{if(!this.terminated)this.receive(message)})}
 terminate(){this.terminated=true}
}
const pool=size=>new WorkerPool({size,createWorker:()=>new FakeWorker()})
const quiet=async fn=>{const info=console.info;console.info=()=>{};try{return await fn()}finally{console.info=info}}

await test('the pool offers the newest version by path, and only when it differs',async()=>{
 const p=pool(1)
 assert.equal(p.candidateFor(url('slope','a')),null)
 p.useVersions(new Map([[new URL(url('slope','b')).pathname,url('slope','b')]]))
 assert.equal(p.candidateFor(url('slope','a')),url('slope','b'))
 assert.equal(p.candidateFor(url('slope','b')),null)
 assert.equal(p.candidateFor(url('plain','a')),null)
 assert.equal(p.candidateFor('not a url'),null)
})
await test('module usage is tracked per worker: loaded modules and their running jobs',async()=>{
 const p=pool(2)
 const slow=p.submit({module:url('slow','a'),payload:{ms:40}}),fast=p.submit({module:url('slope','a'),payload:{label:'x'}})
 await fast.promise;await sleep(5)
 const running=p.usage()
 assert.equal(running.length,2)
 const slowWorker=running.find(w=>w.modules.some(m=>m.url===url('slow','a')))
 assert.deepEqual(slowWorker.modules.map(({url,running,replaced})=>({url,running,replaced})),[{url:url('slow','a'),running:1,replaced:false}])
 assert.equal(slowWorker.jobs,1)
 assert.equal(await slow.promise,'slow a')
 assert.ok(p.usage().every(w=>w.modules.every(m=>m.running===0)))
 p.dispose()
})
await test('after a swap, idle workers holding the replaced module are retired; busy ones when their jobs end',async()=>{
 await quiet(async()=>{
  const p=pool(2),path=name=>new URL(url(name,'b')).pathname
  // Two workers load slope a; one also runs a long job.
  const long=p.submit({module:url('slow','a'),payload:{ms:60}})
  await p.submit({module:url('slope','a'),payload:{label:1}}).promise
  await p.submit({module:url('slope','a'),payload:{label:2}}).promise
  const before=p.usage().map(w=>w.id)
  assert.equal(before.length,2)
  // A new version is deployed: the next slope job runs b.
  p.useVersions(new Map([[path('slope'),url('slope','b')],[path('slow'),url('slow','b')]]))
  assert.equal(await p.submit({module:url('slope','a'),payload:{label:3}}).promise,'b:3')
  await sleep(5)
  assert.ok(p.swapped.has(url('slope','a')))
  // The worker that ran the swap still holds slope a (replaced), as may the other; retired once without jobs.
  for(const worker of p.usage())if(worker.modules.some(m=>m.replaced))assert.ok(worker.jobs>0,'an idle worker with a replaced module was kept')
  assert.equal(await long.promise,'slow a')
  await sleep(5)
  assert.ok(p.stats.retired>=1)
  assert.ok(p.usage().every(w=>!w.modules.some(m=>m.replaced)),'no worker keeps a replaced module')
  // New work runs the new version, on a worker that never loads the replaced one.
  loads=[]
  assert.equal(await p.submit({module:url('slope','a'),payload:{label:4}}).promise,'b:4')
  assert.ok(!loads.includes(url('slope','a')),'the replaced module was loaded again')
  assert.ok(p.usage().every(w=>!w.modules.some(m=>m.replaced)))
  // Workers that held only current modules (here possibly the one that ran slow a, never replaced) stay.
  assert.ok(p.usage().every(w=>!before.includes(w.id)||!w.modules.some(m=>m.url===url('slope','a'))))
  p.dispose()
 })
})
await test('without a swap, workers are never retired',async()=>{
 const p=pool(1)
 p.useVersions(new Map([[new URL(url('slope','c')).pathname,url('slope','c')]])) // protocol 2: not taken
 assert.equal(await p.submit({module:url('slope','a'),payload:{label:1}}).promise,'a:1')
 await sleep(5);assert.equal(p.stats.retired,0);assert.equal(p.swapped.size,0)
 p.dispose()
})

await test('a busy worker holding a replaced module drains: no new jobs, bound ones move, retired when done',async()=>{
 await quiet(async()=>{
  const p=pool(1),path=name=>new URL(url(name,'b')).pathname
  await p.submit({module:url('slope','a'),payload:{label:1},affinity:'k'}).promise
  const [first]=p.usage()
  // A long job keeps the only worker busy; the swap is learnt from it.
  const long=p.submit({module:url('slow','a'),payload:{ms:80},affinity:'k'})
  p.useVersions(new Map([[path('slow'),url('slow','b')],[path('slope'),url('slope','b')]]))
  await sleep(5)
  // Pretend the worker took the slope swap (as another worker would report it).
  p.receive(p.workers[0],{type:'swapped',module:url('slope','a'),candidate:url('slope','b')})
  // New work bound to it by affinity goes to a new worker while it drains.
  assert.equal(await p.submit({module:url('slope','a'),payload:{label:2},affinity:'k'}).promise,'b:2')
  assert.ok(p.usage().some(w=>w.id!==first.id),'a new worker took the job')
  assert.ok(p.usage().some(w=>w.id===first.id),'the draining worker is kept while busy')
  assert.equal(await long.promise,'slow a');await sleep(5)
  assert.ok(!p.usage().some(w=>w.id===first.id),'the drained worker was retired')
  assert.ok(p.workers.length<=p.size)
  p.dispose()
 })
})
// The scan of a deployed version, over fake files.
const site=(files)=>async href=>{const path=new URL(href).pathname+new URL(href).search;return path in files?files[path]:null}
const ROOT='https://app.test/frost/'
const files={
 '/frost/':`<script type="module" src="./src/app.js?v=new"></script>`,
 '/frost/src/app.js?v=new':`import {a} from './map/a.js?v=a2'\nimport './plain.js'\nconst JOB=new URL('./job.js?v=j2',import.meta.url).href\nimport x from 'ol/Map.js'\nimport y from 'https://other.test/x.js'`,
 '/frost/src/map/a.js?v=a2':`export * from '../shared.js?v=s1'\n// see './map/missing.js' in a comment`,
 '/frost/src/plain.js':`import '../core/base.js'`,
 '/frost/src/job.js?v=j2':`import '/frost/src/shared.js?v=s1'`,
 '/frost/src/shared.js?v=s1':``,
 '/frost/core/base.js':``,
}
await test('the scan finds the URL of every same-origin module, versioned or not, in any import form',async()=>{
 const versions=await moduleVersions(ROOT,{fetchText:site(files)})
 assert.equal(versions.get('/frost/src/app.js'),`${ROOT}src/app.js?v=new`)
 assert.equal(versions.get('/frost/src/map/a.js'),`${ROOT}src/map/a.js?v=a2`)
 assert.equal(versions.get('/frost/src/job.js'),`${ROOT}src/job.js?v=j2`)
 assert.equal(versions.get('/frost/src/shared.js'),`${ROOT}src/shared.js?v=s1`)
 assert.equal(versions.get('/frost/core/base.js'),`${ROOT}core/base.js`)
 assert.ok(![...versions.values()].some(href=>href.includes('other.test')||href.includes('ol/')))
})
await test('the check hands the new version to the pool only when app.js has another tag',async()=>{
 const given=[],fakePool={useVersions:versions=>given.push(versions)}
 const fetchImpl=async href=>{const text=await site(files)(href);return {ok:text!==null,text:async()=>text}}
 const same=enableJobHotSwap(fakePool,{root:ROOT,running:`${ROOT}src/app.js?v=new`,fetchImpl,schedule:false})
 assert.equal(await same.check(),false);assert.equal(given.length,0)
 const older=enableJobHotSwap(fakePool,{root:ROOT,running:`${ROOT}src/app.js?v=old`,fetchImpl,schedule:false})
 assert.equal(await older.check(),true);assert.equal(given.length,1)
 assert.equal(given[0].get('/frost/src/job.js'),`${ROOT}src/job.js?v=j2`)
 // Once applied, the same version is not scanned again.
 assert.equal(await older.check(),false);assert.equal(given.length,1)
})
console.log(JSON.stringify({passed:tests},null,1))
