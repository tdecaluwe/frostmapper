// The shared elevation level (src/map/terrain/elevation-level.js): one
// download per tile however many ask, stored tiles reused by a new session,
// missing tiles served by their nearest ancestor, downloads capped, failures
// not stored, pool jobs served by request, and elevation tiles extracted
// from (or interpolated in) source tiles.
import assert from 'node:assert/strict'
import {ElevationTiles,elevationTiles} from '../src/map/terrain/elevation-level.js'
import {elevationFromSource,elevationTilesOf,sourceKeyOf} from '../src/map/terrain/elevation.js'
import {IndexedDBStore} from '../src/tiles/stores.js'
import {graphStorage} from '../src/tiles/graph.js'
import {memoryIndexedDB,MemoryKeyRange} from './helpers/memory-indexeddb.mjs'

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
const tests=[]
async function test(name,fn){await fn();tests.push(name)}
// A Mapterhorn server: 1 KB per tile, counting requests and concurrency;
// tiles for which `missing(key)` holds answer 404.
function server({fail=()=>false,missing=()=>false,delay=10}={}){
 const state={requests:[],active:0,peak:0}
 state.fetch=async url=>{
  const key=url.match(/tiles\.mapterhorn\.com\/(\d+\/\d+\/\d+)\.webp/)[1];state.requests.push(key)
  state.active++;state.peak=Math.max(state.peak,state.active);await sleep(delay);state.active--
  if(fail(key))return new Response('',{status:503})
  if(missing(key))return new Response('',{status:404})
  return new Response(new Uint8Array(1024).fill(key.length))
 }
 return state
}
const store=factory=>new IndexedDBStore({database:'terrain',prefix:'mapterhorn',implementation:factory,keyRange:MemoryKeyRange})

await test('one download per source tile, whoever asks; quarters share it; x wraps and y clamps',async()=>{
 const s=server(),level=new ElevationTiles({fetchImpl:s.fetch})
 const tiles=await Promise.all([level.source(3,1,2),level.source(3,0,3),level.source(3,9,2),level.source(3,1,2)])
 assert.deepEqual(s.requests,['2/0/1']);assert.equal(tiles[0].png.byteLength,1024);assert.equal(tiles[0].key,'2/0/1')
 await level.source(3,-1,-5);assert.deepEqual(s.requests,['2/0/1','2/3/0'])
 assert.equal((await level.source(0,0,0)).key,'0/0/0')
})
await test('a missing tile falls back to its nearest ancestor, remembered without a request',async()=>{
 const factory=memoryIndexedDB(),s=server({missing:key=>Number(key.split('/')[0])>=12})
 const first=await new ElevationTiles({store:store(factory),fetchImpl:s.fetch}).source(15,100,200)
 assert.equal(first.key,'11/6/12');assert.deepEqual(s.requests,['14/50/100','13/25/50','12/12/25','11/6/12'])
 const later=await new ElevationTiles({store:store(factory),fetchImpl:s.fetch}).source(15,101,201)
 assert.equal(later.key,'11/6/12');assert.equal(s.requests.length,4,'stored 404s and ancestor')
})
await test('stored tiles are reused by a new session; failures are not stored',async()=>{
 const factory=memoryIndexedDB(),s=server({fail:key=>key==='4/0/0'})
 await new ElevationTiles({store:store(factory),fetchImpl:s.fetch}).source(5,3,4)
 await assert.rejects(new ElevationTiles({store:store(factory),fetchImpl:s.fetch}).source(5,0,0),/503/)
 const later=new ElevationTiles({store:store(factory),fetchImpl:s.fetch})
 assert.equal((await later.source(5,3,4)).png.byteLength,1024)
 assert.deepEqual(s.requests,['4/1/2','4/0/0'])
 const usage=await store(factory).usage();assert.deepEqual([usage.bytes,usage.entries],[1024,1])
})
await test('a tile stored offline needs no download slot when all of them are stalled',async()=>{
 const stalled=[],level=new ElevationTiles({maxDownloads:2,fetchImpl:url=>{stalled.push(url);return new Promise(()=>{})},readStored:async url=>url.endsWith('/4/7/7.webp')?new Uint8Array(8).buffer:null})
 for(const x of [0,4])level.source(5,x,0).catch(()=>{})
 await sleep(5);assert.equal(stalled.length,2)
 assert.equal((await level.source(5,14,14)).png.byteLength,8);assert.equal(stalled.length,2)
})
await test('early raw requests are capped and shared with demanding route jobs',async()=>{
 const s=server({delay:25}),level=new ElevationTiles({fetchImpl:s.fetch,maxDownloads:16})
 const points=Array.from({length:12},(_,i)=>[i*2,0])
 const warmed=level.warmRouteSources(6,points,()=>0)
 assert.equal(warmed.length,8)
 assert.equal(level.warming.size,8)
 assert.deepEqual(level.warmRouteSources(6,points,()=>0),[])
 const keys=await Promise.all(points.map(([x,y])=>level.source(6,x,y,{owner:'routing'})))
 assert.equal(keys.length,12)
 assert.equal(new Set(s.requests).size,12)
 assert.equal(s.requests.length,12)
 assert.equal(level.warming.size,0)
 assert.deepEqual(level.warmRouteSources(6,points,()=>0),[])
})
await test('an admitted warm source preserves routing ownership and ancestor fallback',async()=>{
 const factory=memoryIndexedDB(),cache=store(factory),missing='4/1/1'
 const s=server({missing:key=>key===missing})
 const level=new ElevationTiles({store:cache,fetchImpl:s.fetch})
 assert.deepEqual(level.warmRouteSources(5,[[2,2]],()=>0),[missing])
 const source=await level.source(5,2,2,{owner:'routing'})
 assert.equal(source.key,'3/0/0')
 assert.deepEqual(s.requests,[missing,'3/0/0'])
 await cache.flush()
 assert.deepEqual((await cache.owned('routing')).map(row=>row.key).sort(),['3/0/0',missing])
 assert.equal((await cache.owned('')).length,0)
 assert.deepEqual(await level.source(5,2,2,{owner:'routing'}),source)
 assert.equal(s.requests.length,2)
})
await test('terminal warming needs slow delivery and leaves slots for current requests',async()=>{
 const requests=[],complete=new Map(),tick=()=>new Promise(resolve=>setImmediate(resolve))
 const level=new ElevationTiles({maxDownloads:8,fetchImpl:url=>new Promise(resolve=>{
  const key=url.match(/\/(\d+\/\d+\/\d+)\.webp$/)[1]
  requests.push(key)
  complete.set(key,()=>resolve(new Response(new Uint8Array([25]))))
 })})
 const group=7,options={group,isCurrent:()=>true}
 const demand=Array.from({length:4},(_,i)=>level.source(5,i*2,0))
 await tick()
 const warm=()=>level.warmTerminalSources(5,[[8,0]],options)
 level.rememberRouteDelivery(group,'4/0/0',150)
 level.rememberRouteDelivery(group,'4/1/0',120)
 level.rememberRouteDelivery(group,'4/1/0',125)
 warm()
 assert.equal(level.terminalQueued.size,0,'duplicate delivery samples count once')
 level.rememberRouteDelivery(group,'4/2/0',10)
 warm()
 const terminal='4/4/0'
 level.terminalQueued.get(terminal).ready=0
 level.pumpTerminal()
 assert.equal(requests.length,4,'terminal warming keeps capacity for current work')

 complete.get('4/0/0')()
 await demand[0]
 await tick()
 assert.equal(requests.at(-1),terminal)
 const joined=level.source(5,8,0,{owner:'routing'})
 complete.get(terminal)()
 assert.deepEqual(new Uint8Array((await joined).png),new Uint8Array([25]))
 assert.equal(requests.filter(key=>key===terminal).length,1)

 let current=true
 level.warmTerminalSources(5,[[10,0]],{group,isCurrent:()=>current})
 current=false
 level.pumpTerminal()
 assert.equal(level.terminalQueued.size,0)
 assert.equal(requests.length,5)
 for(let i=1;i<4;i++)complete.get(`4/${i}/0`)()
 await Promise.all(demand)
})
await test('a decoder joining previously warmed bytes observes the HTTP delivery time',async()=>{
 const s=server({delay:145}),level=new ElevationTiles({fetchImpl:s.fetch})
 const coords=[[0,0],[2,0],[4,0]],group=9
 level.warmRouteSources(5,coords,()=>0)
 await Promise.all(coords.map(([x,y])=>level.source(5,x,y)))
 assert.equal(level.hasSlowRouteDelivery(group),false)
 await Promise.all(coords.map(([x,y])=>level.routedSource(5,x,y,'routing',{group,isCurrent:()=>true})))
 assert.equal(level.hasSlowRouteDelivery(group),true)
 assert.equal(s.requests.length,3)
})
await test('shallow route streams can start before delivery samples without bypassing cache or slots',async()=>{
 const level=new ElevationTiles({maxDownloads:1})
 const key='9/266/143',cold={group:1,isCurrent:()=>true}
 assert.equal(await level.openRouteStream(key,cold),null)
 const open=await level.openRouteStream(key,cold,true)
 assert.ok(open?.token)
 assert.equal(level.active,1)
 assert.equal(await level.openRouteStream(key,cold,true),null,'deduplicate a pending stream')
 level.closeRouteStream(open.token)
 await new Promise(resolve=>setImmediate(resolve))
 assert.equal(level.active,0)
 assert.equal(await level.openRouteStream(key,{...cold,isCurrent:()=>false},true),null)

 for(let i=0;i<3;i++)level.rememberRouteDelivery(2,`9/${i}/0`,10)
 assert.equal(await level.openRouteStream(key,{group:2},true),null,'sampled fast routes use the full fetch')
 const cached=new ElevationTiles({store:{get:async()=>({png:new Uint8Array([1])})}})
 assert.equal(await cached.openRouteStream(key,cold,true),null,'reuse an existing complete image')
})
await test('downloads are capped',async()=>{
 const s=server({delay:20}),level=new ElevationTiles({fetchImpl:s.fetch,maxDownloads:3})
 await Promise.all(Array.from({length:10},(_,i)=>level.source(7,2*i,0)))
 assert.equal(s.requests.length,10);assert.equal(s.peak,3)
})
await test('waiting downloads start soonest-needed first (rank), then oldest',async()=>{
 const s=server({delay:20}),level=new ElevationTiles({fetchImpl:s.fetch,maxDownloads:1})
 // The first takes the only slot; the others wait. C's rank drops while it
 // waits (its tile came into view): it goes first, then B (rank 1), then D and
 // E (same rank, oldest first).
 let rankC=9
 const loads=[level.source(5,0,0),level.source(5,2,0,{rank:1}),level.source(5,4,0,{rank:()=>rankC}),level.source(5,6,0,{rank:5}),level.source(5,8,0,{rank:5})]
 rankC=0
 await Promise.all(loads)
 assert.deepEqual(s.requests,['4/0/0','4/2/0','4/1/0','4/3/0','4/4/0'])
})
await test('compact elevation prefixes retain the missing successor row at tile boundaries',()=>{
 const size=512,validRows=257
 const heights=Float32Array.from({length:size*validRows},(_,i)=>i%47===0?NaN:(i%997-498)/256)
 const padded=new Float32Array(size*size).fill(NaN)
 padded.set(heights)
 for(const [z,x,y] of [[5,6,10],[5,7,11],[4,3,5],[6,13,21]]){
  const expected=elevationFromSource({size,heights:padded},'4/3/5',z,x,y)
  const actual=elevationFromSource({size,heights,validRows},'4/3/5',z,x,y)
  assert.deepEqual(new Uint32Array(actual.buffer),new Uint32Array(expected.buffer))
 }
})
await test('elevation tiles from a source tile: quarters copied, z0 averaged, ancestors interpolated',()=>{
 // Source heights = column index + 1000·row index (512×512).
 const size=512,heights=new Float32Array(size*size)
 for(let r=0;r<size;r++)for(let c=0;c<size;c++)heights[r*size+c]=c+1000*r
 const source={heights,size}
 const quarter=elevationFromSource(source,'4/3/5',5,7,10)
 assert.equal(quarter[0],256+1000*0);assert.equal(quarter[255*256+255],511+1000*255)
 const z0=elevationFromSource(source,'0/0/0',0,0,0)
 assert.equal(z0[0],.5+1000*.5);assert.equal(z0[256+3],6.5+1000*2.5)
 // One level finer than the quarter: half-pixel steps between cell centres.
 const fine=elevationFromSource(source,'4/3/5',6,12,20)
 assert.equal(fine[0],0,'clamped at the edge');assert.equal(fine[1],.25);assert.equal(fine[3],1.25)
 assert.deepEqual(elevationTilesOf('4/3/5'),[[5,6,10],[5,7,10],[5,6,11],[5,7,11]])
 assert.equal(sourceKeyOf(5,7,10),'4/3/5');assert.equal(sourceKeyOf(0,0,0),'0/0/0')
})
await test('pool jobs are served by request, and the overview counts the level once',async()=>{
 const providers={},pool={provide:(topic,fn)=>{providers[topic]=fn}}
 const level=elevationTiles(pool);elevationTiles(pool)
 assert.equal(typeof providers['elevation-tile'],'function')
 assert.equal(typeof providers['route-warm-terminal'],'function')
 // Steepness and routing both reach it.
 const report=await graphStorage([{id:'steepness',levels:[level]},{id:'routing',levels:[level]}],{usageOf:()=>({bytes:5,entries:1})})
 assert.equal(report.total,5);assert.deepEqual(report.rows.map(row=>row.levels[0].shared),[true,true])
})
await test('the exact route warm queue reports only available full images',async()=>{
 const cached='14/21/32',downloaded='14/22/32',missing='14/23/32'
 const source=server({missing:key=>key===missing})
 const level=new ElevationTiles({fetchImpl:source.fetch})
 await level.fetchTile(cached)
 const group=17
 for(let sample=0;sample<3;sample++)level.rememberRouteDelivery(group,String(sample),250)
 const {port1,port2}=new MessageChannel(),ready=[]
 try{
  const completed=new Promise((resolve,reject)=>{
   const timeout=setTimeout(()=>reject(Error('warm notification did not finish')),2000)
   port1.onmessage=({data})=>{
    if(data===null){clearTimeout(timeout);resolve()}
    else ready.push(data)
   }
  })
  level.warmExactPlan([cached,downloaded,missing],3,1,{group},port2)
  await completed
  assert.deepEqual(ready,[cached,downloaded])
  assert.deepEqual(source.requests,[cached,downloaded,missing])
  assert.equal((await level.source(15,44,64,{owner:'routing'})).key,downloaded)
  assert.deepEqual(source.requests,[cached,downloaded,missing])
 }finally{port1.close();port2.close()}
})
console.log(JSON.stringify({passed:tests},null,1))
