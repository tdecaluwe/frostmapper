// The service worker's loader (src/offline/loader-core.js): storage and
// network race by rules, without timers. Run: node tests/loader-core-node.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const context={Response,AbortController,TypeError,Error,Promise,console}
vm.runInNewContext(fs.readFileSync(new URL('../src/offline/loader-core.js',import.meta.url),'utf8'),context)
const {createLoader,PRIORITY,OVERTAKE}=context.FrostLoader

const tick=()=>new Promise(resolve=>setImmediate(resolve))
const settle=async(n=5)=>{for(let i=0;i<n;i++)await tick()}
const text=response=>response.text()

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

test('a versioned file in a proven storage makes no network request; before, both are asked',async()=>{
 const network=manualNetwork(),loader=createLoader({stores:{app:answering({'a.js?v=1':'stored','b.js?v=1':'stored'})},fetch:network.fetch})
 // The first read: storage has not answered yet in this worker, so the network is asked too.
 assert.equal(await text(await loader.load({key:'a.js?v=1',versioned:true})),'stored')
 assert.equal(network.calls.length,1)
 assert.equal(await text(await loader.load({key:'b.js?v=1',versioned:true})),'stored')
 await settle();assert.equal(network.calls.length,1)
})

test('a storage that does not answer its first read: the start goes on from the network',async()=>{
 // Modules load one after another: nothing queues behind the first read, and nothing overtakes it.
 const network=manualNetwork(),loader=createLoader({stores:{app:{read:()=>new Promise(()=>{})}},fetch:network.fetch})
 const first=loader.load({key:'app.js?v=1',versioned:true});await settle()
 assert.equal(network.calls.length,1);network.calls[0].resolve(new Response('app'))
 assert.equal(await text(await first),'app')
 const next=loader.load({key:'next.js?v=1',versioned:true});await settle()
 network.calls[1].resolve(new Response('next'));assert.equal(await text(await next),'next')
})

test('a versioned file missing from storage comes from the network and is stored',async()=>{
 const stored={},loader=createLoader({stores:{app:answering(stored)},fetch:async()=>new Response('fresh')})
 assert.equal(await text(await loader.load({key:'a.js?v=1',versioned:true})),'fresh')
 await settle();assert.equal(stored['a.js?v=1'],'fresh')
})

test('an unversioned file asks both; the first answer wins and the network one is stored',async()=>{
 const storage=manualStore(),network=manualNetwork(),loader=createLoader({stores:{app:storage.store},fetch:network.fetch})
 const answer=loader.load({key:'index'})
 await settle();assert.equal(storage.calls.length,1);assert.equal(network.calls.length,1)
 storage.calls[0].resolve(new Response('old'))
 assert.equal(await text(await answer),'old')
 network.calls[0].resolve(new Response('new'))
 await settle();assert.deepEqual(storage.writes,[['index','new']])
 // The network may also win.
 const second=loader.load({key:'data.json'});await settle()
 network.calls[1].resolve(new Response('network'))
 assert.equal(await text(await second),'network')
})

test('a proven storage that stops answering: once its slots are full, requests go to the network',async()=>{
 let answer=true
 const stuck={reads:3,read:()=>answer?Promise.resolve(null):new Promise(()=>{}),write:async()=>{}},network=manualNetwork()
 const loader=createLoader({stores:{app:stuck},fetch:network.fetch})
 const warm=loader.load({key:'warm',versioned:true});await settle();network.calls.shift().resolve(new Response('w'));await warm;await settle()
 answer=false
 const answers=Array.from({length:8},(_,i)=>loader.load({key:`m${i}.js?v=1`,versioned:true}))
 await settle()
 // The fourth request queued: storage is congested, so all eight went to the network, the three in slots included.
 assert.deepEqual(network.calls.map(call=>call.request),Array.from({length:8},(_,i)=>`m${i}.js?v=1`))
 network.calls.forEach((call,i)=>call.resolve(new Response(`n${i}`)))
 assert.deepEqual(await Promise.all(answers.map(async answer=>text(await answer))),Array.from({length:8},(_,i)=>`n${i}`))
 assert.equal(loader.state().fromNetwork,9,"the warm-up and the eight")
})

// A storage that has answered once (proven), with no network request left over.
async function proven(storage,network,loader){
 const warm=loader.load({key:'warm',versioned:true,awaited:false});await settle()
 storage.calls.shift().resolve(new Response('warm'));await warm
 // Its network request (asked before storage was proven) only refreshes: answer it.
 network.calls.shift()?.resolve(new Response('warm'));await settle()
}

test('a read overtaken by later reads also goes to the network',async()=>{
 const storage=manualStore(),network=manualNetwork(),loader=createLoader({stores:{app:storage.store},fetch:network.fetch})
 await proven(storage,network,loader)
 const slow=loader.load({key:'slow.js?v=1',versioned:true})
 const others=Array.from({length:OVERTAKE},(_,i)=>loader.load({key:`o${i}.js?v=1`,versioned:true}))
 await settle()
 storage.calls.slice(1).forEach(call=>call.resolve(new Response('stored')))
 await Promise.all(others);await settle()
 assert.equal(network.calls.length,1);assert.equal(network.calls[0].request,'slow.js?v=1')
 network.calls[0].resolve(new Response('network'))
 assert.equal(await text(await slow),'network')
})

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
 const answer=loader.load({key:'index'});await settle()
 storage.calls[0].resolve(new Response('stored'))
 assert.equal(await text(await answer),'stored')
})

test('network budget: a request someone waits for takes the slot of a refresh',async()=>{
 const storage=manualStore(),network=manualNetwork()
 const loader=createLoader({stores:{app:storage.store},fetch:network.fetch,network:1})
 await proven(storage,network,loader)
 const refreshed=loader.load({key:'index'});await settle()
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

test('requests nobody waits for (precaching) do not go to the network on congestion',async()=>{
 let answer=true
 const stuck={reads:1,read:()=>answer?Promise.resolve(new Response('s')):new Promise(()=>{})},network=manualNetwork()
 const loader=createLoader({stores:{app:stuck},fetch:network.fetch})
 const warm=loader.load({key:'warm',versioned:true});await settle();network.calls.shift()?.resolve(new Response('w'));await warm;await settle();answer=false
 for(let i=0;i<4;i++)loader.load({key:`p${i}`,versioned:true,awaited:false,priority:PRIORITY.BACKGROUND})
 await settle();assert.equal(network.calls.length,0)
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

test('an opaque answer (a stylesheet link without CORS) counts as an answer',async()=>{
 const opaque=Object.assign(new Response(null,{status:200}),{}),stuck={read:()=>new Promise(()=>{})}
 Object.defineProperty(opaque,'ok',{value:false});Object.defineProperty(opaque,'type',{value:'opaque'})
 const loader=createLoader({stores:{app:stuck},fetch:async()=>opaque})
 assert.equal((await loader.load({key:'https://cdn/ol.css',versioned:true})).type,'opaque')
})

test('a 404 while storage has not answered anything yet is delivered at once',async()=>{
 const loader=createLoader({stores:{app:{read:()=>new Promise(()=>{})}},fetch:async()=>new Response('gone',{status:404})})
 assert.equal((await loader.load({key:'x.json'})).status,404)
})

test('racing: a proven storage hanging on one lone read cannot hold up a versioned file',async()=>{
 let hang=false
 const store={read:key=>hang?new Promise(()=>{}):Promise.resolve(new Response('stored')),write:async()=>{}},network=manualNetwork()
 const loader=createLoader({stores:{app:store},fetch:network.fetch})
 // Proven: the storage answered.
 const warm=loader.load({key:'warm.js?v=1',versioned:true,race:true,networkCache:'force-cache'})
 assert.equal(await text(await warm),'stored')
 hang=true
 const lone=loader.load({key:'app.js?v=1',versioned:true,race:true,networkCache:'force-cache'});await settle()
 const call=network.calls.find(call=>call.request==='app.js?v=1')
 assert.equal(call.cache,'force-cache','the HTTP cache is the second local copy')
 call.resolve(new Response('http cache'))
 assert.equal(await text(await lone),'http cache')
})

test('racing offline: the force-cache request still starts; a normal one does not',async()=>{
 const storage=manualStore(),network=manualNetwork()
 const loader=createLoader({stores:{app:storage.store},fetch:network.fetch,online:()=>false})
 const fixed=loader.load({key:'a.js?v=1',versioned:true,race:true,networkCache:'force-cache'})
 loader.load({key:'index',race:true}).catch(()=>{})
 await settle()
 assert.deepEqual(network.calls.map(call=>call.request),['a.js?v=1'])
 network.calls[0].resolve(new Response('cached'))
 assert.equal(await text(await fixed),'cached')
 // Storage did not have it yet (or had not said): the copy is stored.
 storage.calls[0].resolve(null);await settle()
 assert.deepEqual(storage.writes,[['a.js?v=1','cached']])
})

test('racing offline: once storage has proven to answer, only a missing file asks the network',async()=>{
 const network=manualNetwork(),store={read:async key=>key==='missing.js?v=1'?null:new Response('stored')}
 const loader=createLoader({stores:{app:store},fetch:network.fetch,online:()=>false})
 await loader.load({key:'index'})
 assert.equal(await text(await loader.load({key:'a.js?v=1',versioned:true,race:true,networkCache:'force-cache'})),'stored')
 assert.equal(network.calls.length,0)
 const missing=loader.load({key:'missing.js?v=1',versioned:true,race:true,networkCache:'force-cache'});await settle()
 assert.deepEqual(network.calls.map(call=>[call.request,call.cache]),[['missing.js?v=1','force-cache']])
 network.calls[0].resolve(new Response('http cache'));assert.equal(await text(await missing),'http cache')
})

test('racing offline: a proven storage that gets stuck gives way to the HTTP cache',async()=>{
 let hang=false
 const network=manualNetwork(),store={reads:2,read:()=>hang?new Promise(()=>{}):Promise.resolve(new Response('stored'))}
 const loader=createLoader({stores:{app:store},fetch:network.fetch,online:()=>false})
 await loader.load({key:'index'});hang=true
 for(const name of ['a','b','c'])loader.load({key:`${name}.js?v=1`,versioned:true,race:true,networkCache:'force-cache'})
 await settle();assert.equal(network.calls.length,3)
})

test('racing: a versioned file storage already has is not written again',async()=>{
 const storage=manualStore(),network=manualNetwork(),loader=createLoader({stores:{app:storage.store},fetch:network.fetch})
 const answer=loader.load({key:'a.js?v=1',versioned:true,race:true,networkCache:'force-cache'});await settle()
 storage.calls[0].resolve(new Response('stored'))
 assert.equal(await text(await answer),'stored')
 network.calls[0].resolve(new Response('http cache'));await settle()
 assert.deepEqual(storage.writes,[])
})

test('a cancelled request gives back its slot, queued or stalled',async()=>{
 const network=manualNetwork(),loader=createLoader({stores:{app:answering({})},fetch:network.fetch,network:1})
 const stalled=new AbortController(),queued=new AbortController()
 const first=loader.load({key:'a.js?v=1',versioned:true,signal:stalled.signal}),second=loader.load({key:'b.js?v=1',versioned:true,signal:queued.signal}),third=loader.load({key:'c.js?v=1',versioned:true})
 await settle();queued.abort();stalled.abort()
 await assert.rejects(first);await assert.rejects(second);await settle()
 assert.deepEqual(network.calls.map(call=>call.request),['a.js?v=1','c.js?v=1'])
 network.calls[1].resolve(new Response('c'));assert.equal(await text(await third),'c')
})
