// The service worker's loader (src/offline/loader-core.js): storage
// first, the network for what it lacks or when it does not answer in time. Run: node tests/loader-core-node.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const context={Response,AbortController,TypeError,Error,Promise,DOMException,console,setTimeout}
vm.runInNewContext(fs.readFileSync(new URL('../src/offline/loader-core.js',import.meta.url),'utf8'),context)
const {createLoader:create,PRIORITY}=context.FrostLoader

const tick=()=>new Promise(resolve=>setImmediate(resolve))
const settle=async(n=5)=>{for(let i=0;i<n;i++)await tick()}
const text=response=>response.text()
// Patience runs out when a test says so: runOut(ms) for the timers up to ms.
let timers=[]
const createLoader=options=>{timers=[];return create({timer:(run,ms)=>timers.push({run,ms}),...options})}
const runOut=async(ms=Infinity)=>{const due=timers.filter(timer=>timer.ms<=ms);timers=timers.filter(timer=>timer.ms>ms);due.forEach(timer=>timer.run());await settle()}

// Controllable sources: every call is recorded and answered by the test.
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject}}
function manualStore({reads=24}={}){
 const calls=[],writes=[]
 return {calls,writes,store:{reads,read:(key,{anyVersion})=>{const call={key,anyVersion,...deferred()};calls.push(call);return call.promise},write:async(key,response)=>{writes.push([key,await response.text()])}}}
}
function manualNetwork(){
 const calls=[]
 return {calls,fetch:(request,{signal,cache})=>{const call={request,signal,cache,...deferred()};signal.addEventListener('abort',()=>call.reject(new DOMException('aborted','AbortError')));calls.push(call);return call.promise}}
}
const answering=(map)=>({read:async key=>map[key]?new Response(map[key]):null,write:async(key,response)=>{map[key]=await response.text()}})

test('a versioned file missing from storage comes from the network and is stored',async()=>{
 const stored={},loader=createLoader({stores:{app:answering(stored)},fetch:async()=>new Response('fresh')})
 assert.equal(await text(await loader.load({key:'a.js?v=1',versioned:true})),'fresh')
 await settle();assert.equal(stored['a.js?v=1'],'fresh')
})

test('an unversioned file asks both; the first answer wins and the network one is stored',async()=>{
 const storage=manualStore(),network=manualNetwork(),loader=createLoader({stores:{app:storage.store},fetch:network.fetch})
 const answer=loader.load({key:'index',race:true})
 await settle();assert.equal(storage.calls.length,1);assert.equal(network.calls.length,1)
 storage.calls[0].resolve(new Response('old'))
 assert.equal(await text(await answer),'old')
 network.calls[0].resolve(new Response('new'))
 await settle();assert.deepEqual(storage.writes,[['index','new']])
 // The network may also win.
 const second=loader.load({key:'data.json',race:true});await settle()
 network.calls[1].resolve(new Response('network'))
 assert.equal(await text(await second),'network')
})

// A storage that has answered once (proven), with no network request left over.
async function proven(storage,network,loader){
 const warm=loader.load({key:'warm',versioned:true,awaited:false});await settle()
 storage.calls.shift().resolve(new Response('warm'));await warm
 // Its network request (asked before storage was proven) only refreshes: answer it.
 network.calls.shift()?.resolve(new Response('warm'));await settle()
}

test('provably offline: no network; a missing file falls back to another version, else fails',async()=>{
 const network=manualNetwork()
 const store={read:async(key,{anyVersion})=>key==='a.js?v=2'&&anyVersion?new Response('v1'):null}
 const loader=createLoader({stores:{app:store},fetch:network.fetch,online:()=>false})
 assert.equal(await text(await loader.load({key:'a.js?v=2',versioned:true})),'v1')
 await assert.rejects(loader.load({key:'b.js'}))
 assert.equal(network.calls.length,0)
})

test('the network answer of a missing file is used when storage has none (a 404)',async()=>{
 const loader=createLoader({stores:{app:answering({})},fetch:async()=>new Response('gone',{status:404})})
 assert.equal((await loader.load({key:'x.json'})).status,404)
})

test('a failed network request leaves the answer to storage',async()=>{
 const storage=manualStore(),loader=createLoader({stores:{app:storage.store},fetch:async()=>{throw new TypeError('offline')}})
 const answer=loader.load({key:'index',race:true});await settle()
 storage.calls[0].resolve(new Response('stored'))
 assert.equal(await text(await answer),'stored')
})

test('network budget: a request someone waits for takes the slot of a refresh',async()=>{
 const storage=manualStore(),network=manualNetwork()
 const loader=createLoader({stores:{app:storage.store},fetch:network.fetch,network:1})
 await proven(storage,network,loader)
 const refreshed=loader.load({key:'index',race:true});await settle()
 storage.calls[0].resolve(new Response('stored'));await refreshed
 // The index's network request now only refreshes; a waiting request takes its slot.
 const waiting=loader.load({key:'a.js?v=1',versioned:true});await settle()
 storage.calls[1].resolve(null);await settle()
 assert.equal(network.calls[0].signal.aborted,true)
 assert.equal(network.calls[1].request,'a.js?v=1')
 network.calls[1].resolve(new Response('a'))
 assert.equal(await text(await waiting),'a')
})

test('storage reads go by priority',async()=>{
 const order=[],gate=deferred()
 const store={reads:1,read:async key=>{order.push(key);await gate.promise;return new Response(key)}}
 const loader=createLoader({stores:{app:store},fetch:async()=>new Response('n'),online:()=>false})
 const answers=[loader.load({key:'first',versioned:true,priority:PRIORITY.BACKGROUND}),loader.load({key:'late',versioned:true,priority:PRIORITY.BACKGROUND}),loader.load({key:'urgent',versioned:true,priority:PRIORITY.FRAME})]
 gate.resolve();await Promise.all(answers)
 assert.deepEqual(order,['first','urgent','late'])
})

test('writes to a storage that never finishes them are dropped, oldest first, holding nothing up',async()=>{
 const store={read:async()=>null,write:()=>new Promise(()=>{})}
 const loader=createLoader({stores:{app:store},fetch:async()=>new Response('x'),writes:1,writeQueue:2})
 for(let i=0;i<6;i++)assert.equal(await text(await loader.load({key:`f${i}.js?v=1`,versioned:true})),'x')
 await settle()
 assert.equal(loader.state().writesDropped,3);assert.equal(loader.state().writes.queued,2)
})

test('precaching a missing file keeps its network slot: it is how the file gets stored',async()=>{
 const stored={},network=manualNetwork()
 const loader=createLoader({stores:{app:answering(stored)},fetch:network.fetch,network:1})
 loader.load({key:'pre.js?v=1',versioned:true,awaited:false,priority:PRIORITY.BACKGROUND});await settle()
 const waiting=loader.load({key:'now.js?v=1',versioned:true});await settle()
 assert.equal(network.calls[0].signal.aborted,false)
 network.calls[0].resolve(new Response('pre'));await settle()
 network.calls[1].resolve(new Response('now'))
 assert.equal(await text(await waiting),'now');await settle()
 assert.equal(stored['pre.js?v=1'],'pre')
})

test('a versioned file in storage makes no network request, from the first read on',async()=>{
 const network=manualNetwork(),loader=createLoader({stores:{app:answering({'a.js?v=1':'stored','b.js?v=1':'stored'})},fetch:network.fetch})
 for(const key of ['a.js?v=1','b.js?v=1'])assert.equal(await text(await loader.load({key,versioned:true,networkCache:'force-cache'})),'stored')
 await runOut();assert.equal(network.calls.length,0)
})

test('many stored files at once: queuing for storage does not send any to the network',async()=>{
 const network=manualNetwork(),loader=createLoader({stores:{tiles:{reads:2,read:async key=>new Response(key)}},fetch:network.fetch})
 const answers=await Promise.all(Array.from({length:40},(_,i)=>loader.load({key:`t${i}`,backend:'tiles',versioned:true,store:false}).then(text)))
 assert.equal(answers[39],'t39');assert.equal(network.calls.length,0)
})

test('a storage that does not answer: the network after the patience, then at once until storage answers',async()=>{
 const storage=manualStore(),network=manualNetwork(),loader=createLoader({stores:{app:storage.store},fetch:network.fetch})
 const first=loader.load({key:'app.js?v=1',versioned:true,patience:400});await settle()
 assert.equal(network.calls.length,0)
 await runOut(400);assert.equal(network.calls.length,1);network.calls[0].resolve(new Response('app'))
 assert.equal(await text(await first),'app')
 const next=loader.load({key:'next.js?v=1',versioned:true});await settle()
 assert.equal(network.calls.length,2);network.calls[1].resolve(new Response('next'));assert.equal(await text(await next),'next')
 storage.calls[0].resolve(null);await settle()
 loader.load({key:'later.js?v=1',versioned:true});await settle();assert.equal(network.calls.length,2)
})

test('storage answering late stops the network request of a versioned file',async()=>{
 const storage=manualStore(),network=manualNetwork(),loader=createLoader({stores:{app:storage.store},fetch:network.fetch})
 const answer=loader.load({key:'a.js?v=1',versioned:true});await runOut()
 storage.calls[0].resolve(new Response('stored'));assert.equal(await text(await answer),'stored');await settle()
 assert.equal(network.calls[0].signal.aborted,true);assert.deepEqual(storage.writes,[])
})

test('preferStorage: a faster network answer waits for storage, and is stored',async()=>{
 const storage=manualStore(),network=manualNetwork(),loader=createLoader({stores:{app:storage.store},fetch:network.fetch})
 const index=()=>loader.load({key:'index',race:true,preferStorage:true})
 const stored=index();await settle();network.calls[0].resolve(new Response('new'));await settle()
 storage.calls[0].resolve(new Response('old'));assert.equal(await text(await stored),'old')
 assert.deepEqual(storage.writes,[['index','new']])
 // Not stored: the network's.
 const missing=index();await settle();network.calls[1].resolve(new Response('new'));await settle()
 storage.calls[1].resolve(null);assert.equal(await text(await missing),'new')
 // Storage stuck: the network's once the patience is over.
 const stuck=index();await settle();network.calls[2].resolve(new Response('new'));await runOut()
 assert.equal(await text(await stuck),'new')
})

test('a 404 is delivered once storage has not answered in time',async()=>{
 const loader=createLoader({stores:{app:{read:()=>new Promise(()=>{})}},fetch:async()=>new Response('gone',{status:404})})
 const answer=loader.load({key:'x.json',race:true});await settle();await runOut()
 assert.equal((await answer).status,404)
})

test('an opaque answer (a stylesheet link without CORS) counts as an answer',async()=>{
 const opaque=new Response(null,{status:200})
 Object.defineProperty(opaque,'ok',{value:false});Object.defineProperty(opaque,'type',{value:'opaque'})
 const loader=createLoader({stores:{app:{read:async()=>null}},fetch:async()=>opaque})
 assert.equal((await loader.load({key:'https://cdn/ol.css',versioned:true})).type,'opaque')
})

test('offline: a stored file makes no request, a missing or stuck one asks the HTTP cache only where allowed',async()=>{
 const storage=manualStore(),network=manualNetwork(),loader=createLoader({stores:{app:storage.store},fetch:network.fetch,online:()=>false})
 const cached={versioned:true,networkCache:'force-cache',patience:400}
 const stored=loader.load({key:'a',...cached});await settle();await runOut(400);storage.calls[0].resolve(new Response('a'));await stored
 assert.equal(network.calls.length,0)
 loader.load({key:'missing',...cached});await settle();storage.calls[1].resolve(null);await settle()
 assert.deepEqual(network.calls.map(call=>[call.request,call.cache]),[['missing','force-cache']])
 loader.load({key:'stuck',...cached});loader.load({key:'tile',versioned:true});await settle();await runOut()
 assert.deepEqual(network.calls.map(call=>call.request),['missing','stuck'])
})

test('a request its page gives up leaves the network; the newest tiles go first',async()=>{
 const network=manualNetwork(),loader=createLoader({stores:{tiles:{read:async()=>null}},fetch:network.fetch,network:1})
 const tile=(key,signal)=>loader.load({key,backend:'tiles',versioned:true,store:false,newestFirst:true,signal})
 const gone=new AbortController(),first=tile('first',gone.signal);await settle()
 tile('old');await settle();tile('new');await settle()
 gone.abort();await assert.rejects(first,{name:'AbortError'});await settle()
 assert.deepEqual(network.calls.map(call=>call.request),['first','new'])
})

test('a queued refresh of a file storage has answered goes behind requests someone waits for',async()=>{
 const storage=manualStore(),network=manualNetwork(),loader=createLoader({stores:{app:storage.store,tiles:{read:async()=>null}},fetch:network.fetch,network:1})
 const busy=loader.load({key:'busy',race:true,priority:PRIORITY.FRAME})
 const refreshed=loader.load({key:'index',race:true,priority:PRIORITY.FRAME});await settle()
 storage.calls[1].resolve(new Response('stored'));await refreshed
 loader.load({key:'tile',backend:'tiles',versioned:true,priority:PRIORITY.FRAME_VISUAL}).catch(()=>{});await settle()
 network.calls[0].resolve(new Response('busy'));await busy;await settle()
 assert.deepEqual(network.calls.map(call=>call.request),['busy','tile'])
})

test('the requests of a page that is gone free the network',async()=>{
 const network=manualNetwork(),loader=createLoader({stores:{tiles:{read:async()=>null}},fetch:network.fetch,network:1})
 const tile=key=>loader.load({key,backend:'tiles',versioned:true,store:false})
 const gone=Promise.allSettled([tile('a'),tile('b')]);await settle()
 loader.giveUpAll('tiles');await gone;tile('c');await settle()
 assert.deepEqual(network.calls.map(call=>call.request),['a','c'])
})
