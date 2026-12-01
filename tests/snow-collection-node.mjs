// Snow collection (src/map/snow-season/collect-job.js, collection.js,
// rate-limit.js): a collected winter equals what the snow worker's archive
// source and estimator give; downloads are paced and back off across tabs;
// the scheduler collects nearest chunks first in the shared winter order,
// skips winters another tab stored, pauses after failures and collects
// stalled winters again.
import assert from 'node:assert/strict'
import {collectWinter,collectionJob} from '../src/map/snow-season/collect-job.js'
import {SnowCollection,winterOrder} from '../src/map/snow-season/collection.js'
import {SnowRateLimit} from '../src/map/snow-season/rate-limit.js'
import {snowLevels} from '../src/map/snow-season/levels.js'
import {SnowArchiveSource} from '../src/map/snow-season/archive-source.js'
import {snowFetchBlock} from '../src/map/snow-season/area-grid.js'
import {estimateAnnualSeasons,yearCodec} from '../src/map/snow-season/annual-seasons.js'
import {CHUNK_SIZE,CHUNK_CELLS} from '../src/map/snow-season/chunk-codec.js'
import {MemoryStore} from '../src/tiles/stores.js'
import {TileBroadcast} from '../src/tiles/graph.js'
import {WorkerPool} from '../src/workers/pool.js'
import {createRuntime} from '../src/workers/runtime.js'
import {archiveQuery,archiveFixture} from './helpers/snow-archive-fixture.mjs'

const DAY=86400000,tick=()=>new Promise(resolve=>setTimeout(resolve,0))
const tests=[]
async function test(name,fn){const started=performance.now();await fn();tests.push(`${name} (${Math.round(performance.now()-started)} ms)`)}

// Archive responses with seasons for a scatter of cells of each block: depth
// rising and falling over a cell-specific season, gaps of unknown depth
// (some recoverable from snow water equivalent), bare cells; elsewhere 1 cm.
function fixtureFetch({fail=null,calls=[]}={}){
 return async url=>{
  const q=archiveQuery(url);calls.push(q)
  if(fail?.(q))return new Response('',{status:503})
  const overrides=[]
  for(let y=q.yFirst;y<=q.yLast;y+=5)for(let x=q.xFirst;x<=q.xLast;x+=4){
   const seed=(x*7919+y*104729)%997,start=30+seed%60,end=200+seed%70,peak=5+seed%40,gap=seed%5===0?seed%9:0
   const winterDay=day=>{const d=new Date(day*DAY),september=Date.UTC(d.getUTCMonth()>=8?d.getUTCFullYear():d.getUTCFullYear()-1,8,1)/DAY;return day-september}
   overrides.push({theme:'sd',x,y,value:day=>{
    const w=winterDay(day)
    if(seed%11===0)return 0
    if(gap&&w>=start+20&&w<start+20+gap)return NaN
    return w<start||w>=end?0:Math.round(peak*Math.sin(Math.PI*(w-start)/(end-start)))
   }})
   if(gap)overrides.push({theme:'swe',x,y,value:day=>{const w=winterDay(day);return w>=start+20&&w<start+20+gap?(seed%2?3:0):undefined}})
  }
  return new Response(archiveFixture(url,{overrides}))
 }
}

await test('a collected winter equals the archive source and estimator of the snow worker',async()=>{
 for(const [cx,cy,year] of [[2,3,2021],[10,3,2024]]){
  const block=snowFetchBlock(cx,cy),fetchImpl=fixtureFetch()
  const winter=await collectWinter(cx,cy,year,{download:async url=>(await fetchImpl(url)).arrayBuffer()})
  const source=new SnowArchiveSource({depthBands:true,downloadGate:null,fetchImpl:async url=>{const response=await fetchImpl(url);return {ok:true,arrayBuffer:()=>response.arrayBuffer()}}})
  const cohort={firstEndYear:year,years:1,startDate:`${year-1}-09-01`,endDate:`${year}-08-31`}
  const cells=Array.from({length:block.cells},(_,localIndex)=>({localIndex}))
  const loaded=await source.load({bx:cx,by:cy,cells},cohort)
  let snowy=0
  for(let local=0;local<block.cells;local++){
   const old=estimateAnnualSeasons(loaded.inputForCell(local),cohort),index=Math.floor(local/block.width)*CHUNK_SIZE+local%block.width
   const intervals=yearCodec(year).decode(old.data)
   assert.deepEqual([...winter.endpoints.subarray(index*10,index*10+10)],intervals.flat(),`${cx}/${cy} ${year} cell ${local}`)
   assert.equal(winter.quality[index],old.known[0])
   if(intervals[1][1]>intervals[1][0])snowy++
  }
  assert.ok(snowy>100,'the fixture has seasons')
  // Cells outside the block (the model's east edge) stay empty.
  if(block.width<CHUNK_SIZE)assert.equal(winter.quality[block.width],0)
 }
})

function memoryStorage(){const map=new Map();return {getItem:key=>map.get(key)??null,setItem:(key,value)=>map.set(key,String(value))}}
await test('downloads are paced and back off, across tabs',async()=>{
 let time=1000;const storage=memoryStorage(),waits=[]
 const tab=()=>new SnowRateLimit({storage,now:()=>time,random:()=>0,spacingMs:250,wait:async ms=>{waits.push(ms);time+=ms}})
 const a=tab(),b=tab()
 await a.slot();await b.slot()
 assert.deepEqual(waits,[250],'the second tab waits for the spacing')
 a.record({ok:false,transient:true,status:429,retryAfter:120000})
 assert.equal(b.cooldown(),120000)
 await b.slot();assert.equal(waits.at(-1),60000,'long cooldowns are re-read every minute')
 assert.equal(time,1250+120000)
 b.record({ok:true});assert.equal(a.read().failures,0)
 for(const [status,delay] of [[503,5000],[503,10000],[null,10000]]){a.record({ok:false,transient:true,status});assert.equal(a.cooldown(),delay)} // a cooldown only extends
 a.record({ok:false,transient:false,status:404});assert.equal(a.read().failures,3,'permanent errors do not count')
})

// A pool running the collection job in process, as a pool worker would.
function inProcessPool(fetchImpl,{hold=null}={}){
 const providers={},started=[]
 const job=collectionJob({fetchImpl})
 return {started,provide(topic,fn){providers[topic]=fn},
  submit({payload}){
   const controller=new AbortController();started.push(payload)
   const ctx={signal:controller.signal,wait:async promise=>{const value=await promise;controller.signal.throwIfAborted();return value},
    request:async(topic,data)=>{await hold?.(payload,controller.signal);return providers[topic](data)},notify:(topic,data)=>providers[topic]?.(data)}
   const promise=job(payload,ctx).then(output=>output.result,error=>{throw controller.signal.aborted?Object.assign(new Error('Job cancelled'),{name:'AbortError'}):error})
   return {promise,cancel:()=>controller.abort()}
  }}
}
// Its clock advances by what it waits.
const rate=()=>{let time=0;return new SnowRateLimit({storage:memoryStorage(),spacingMs:0,random:()=>0,now:()=>time,wait:async ms=>{time+=ms}})}
// Until nothing is running or waiting to start (winter lists included).
const busy=collection=>collection.jobs.size||(collection.pausedUntil<=Date.now()&&collection.next())||[...collection.chunks.values()].some(chunk=>chunk.missing===null)
const settle=async collection=>{for(let i=0;i<5000&&busy(collection);i++)await new Promise(resolve=>setTimeout(resolve,2))}

await test('the scheduler collects the nearest chunks first, in the shared winter order',async()=>{
 const calls=[],pool=inProcessPool(fixtureFetch({calls})),levels=snowLevels({stores:{years:new MemoryStore()},window:2,lastEndYear:2024})
 const statuses=[],collection=new SnowCollection({levels,window:2,lastEndYear:2024,pool,rate:rate(),concurrency:1,onStatus:status=>statuses.push(status)})
 // A view over chunk 2/3, reaching into 3/3.
 collection.setViewport([-75000+2*111000+50000,8000000-4*111000+20000,-75000+3*111000+30000,8000000-3*111000-20000])
 await settle(collection)
 const order=winterOrder(2023,2)
 assert.deepEqual(pool.started.map(({cx,cy,year})=>`${cx}/${cy}/${year}`),[`2/3/${order[0]}`,`2/3/${order[1]}`,`3/3/${order[0]}`,`3/3/${order[1]}`])
 assert.deepEqual(await levels.years.availableYears(3,3),[2023,2024])
 assert.deepEqual(statuses.at(-1),{winters:4,collected:4,active:0,paused:false,error:null})
 // The display level draws them.
 const pixels=await levels.tile(0,'length',4,2,3);assert.ok(pixels.some((v,i)=>i%4===3&&v>0))
 collection.dispose()
})

await test('a winter another tab stored is not downloaded again',async()=>{
 const store=new MemoryStore(),calls=[]
 const tabB=snowLevels({stores:{years:store},window:1,lastEndYear:2024}),collection=new SnowCollection({levels:tabB,window:1,lastEndYear:2024,pool:inProcessPool(fixtureFetch({calls})),rate:rate(),concurrency:1})
 // Tab B lists the chunk's winters first; then tab A stores the missing one.
 await tabB.years.availableYears(2,3)
 const tabA=snowLevels({stores:{years:store},window:1,lastEndYear:2024}),fetchImpl=fixtureFetch()
 await tabA.years.putWinter(2,3,2024,await collectWinter(2,3,2024,{download:async url=>(await fetchImpl(url)).arrayBuffer()}))
 const changed=[];tabB.chunkTiles.onTilesChanged(keys=>changed.push(...keys))
 collection.setViewport([-75000+2*111000+10000,8000000-4*111000+10000,-75000+3*111000-10000,8000000-3*111000-10000])
 await settle(collection)
 assert.equal(calls.length,0);assert.deepEqual(await tabB.years.availableYears(2,3),[2024])
 assert.ok(changed.includes('0/length/4/2/3'),'tab B redraws the chunk')
 collection.dispose()
})

await test('a winter stored in another tab is drawn here and not collected again',async()=>{
 // Two tabs: their own levels and broadcast, one store.
 const store=new MemoryStore({name:'snow-years'}),name=`snow-test-${Math.random()}`,view=[-75000+2*111000+10000,8000000-4*111000+10000,-75000+3*111000-10000,8000000-3*111000-10000]
 const tab=()=>{const broadcast=new TileBroadcast(new BroadcastChannel(name)),levels=snowLevels({stores:{years:store},window:2,lastEndYear:2024,broadcast});return {broadcast,levels,collection:new SnowCollection({levels,window:2,lastEndYear:2024,pool:inProcessPool(fixtureFetch()),rate:rate(),concurrency:1})}}
 const a=tab(),b=tab()
 // B knows the chunk (nothing collected yet) but isn't collecting: paused.
 b.collection.pausedUntil=Date.now()+3600000;b.collection.setViewport(view);await settle(b.collection)
 const changed=[];b.levels.chunkTiles.onTilesChanged(keys=>changed.push(...keys))
 a.collection.setViewport(view);await settle(a.collection)
 for(let i=0;i<50&&b.collection.status().collected<2;i++)await new Promise(resolve=>setTimeout(resolve,5))
 assert.equal(b.collection.status().collected,2);assert.ok(changed.includes('0/length/4/2/3'))
 assert.deepEqual(await b.levels.years.availableYears(2,3),[2023,2024])
 for(const t of [a,b]){t.collection.dispose();t.broadcast.close()}
})

await test('failures pause collection; stalled winters are collected again',async()=>{
 let failing=true
 const levels=snowLevels({window:1,lastEndYear:2024}),limiter=rate()
 const statuses=[],collection=new SnowCollection({levels,window:1,lastEndYear:2024,pool:inProcessPool(fixtureFetch({fail:()=>failing})),rate:limiter,concurrency:1,onStatus:status=>statuses.push(status)})
 collection.setViewport([-75000+2*111000+10000,8000000-4*111000+10000,-75000+3*111000-10000,8000000-3*111000-10000])
 await settle(collection)
 const failed=statuses.at(-1)
 assert.equal(failed.paused,true);assert.match(failed.error,/503/);assert.equal(failed.collected,0)
 assert.equal(limiter.read().failures,3,'three attempts, each recorded')
 // The tab returns: retry now, and a stalled download is cancelled and redone.
 failing=false
 let release;const stall=new Promise(resolve=>{release=resolve})
 const stalling=new SnowCollection({levels,window:1,lastEndYear:2024,pool:inProcessPool(fixtureFetch(),{hold:(payload,signal)=>first?(first=false,new Promise((resolve,reject)=>{signal.addEventListener('abort',()=>reject(signal.reason));stall.then(resolve)})):null}),rate:limiter,concurrency:1})
 let first=true
 collection.dispose()
 stalling.setViewport([-75000+2*111000+10000,8000000-4*111000+10000,-75000+3*111000-10000,8000000-3*111000-10000])
 for(let i=0;i<20;i++)await tick()
 assert.equal(stalling.jobs.size,1)
 assert.equal(stalling.resume({force:true}),1)
 await settle(stalling)
 assert.deepEqual(await levels.years.availableYears(2,3),[2024])
 release();stalling.dispose()
})
await test('through the real pool and worker runtime',async()=>{
 const job=collectionJob({fetchImpl:fixtureFetch()})
 class FakeWorker{
  constructor(){this.listeners={message:[],error:[]};this.receive=createRuntime(message=>setTimeout(()=>{for(const f of this.listeners.message)f({data:message})}),{load:async()=>({run:job})})}
  addEventListener(type,f){this.listeners[type].push(f)}
  postMessage(message){setTimeout(()=>this.receive(message))}
  terminate(){}
 }
 const pool=new WorkerPool({size:2,createWorker:()=>new FakeWorker()}),levels=snowLevels({window:2,lastEndYear:2024}),limiter=rate()
 const collection=new SnowCollection({levels,window:2,lastEndYear:2024,pool,rate:limiter,concurrency:2})
 collection.setViewport([-75000+2*111000+10000,8000000-4*111000+10000,-75000+3*111000-10000,8000000-3*111000-10000])
 await settle(collection)
 assert.deepEqual(await levels.years.availableYears(2,3),[2023,2024])
 assert.equal(limiter.read().failures,0)
 assert.ok(pool.stats.suspended>0,'downloads released the worker')
 collection.dispose();pool.dispose()
})
console.log(JSON.stringify({passed:tests},null,1))
process.exit(0)
