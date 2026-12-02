// The shared elevation level (src/map/terrain/elevation-level.js): one
// download per tile however many ask, stored tiles reused by a new session,
// downloads capped, failures not stored, and pool jobs served by request.
import assert from 'node:assert/strict'
import {ElevationTiles,elevationTiles} from '../src/map/terrain/elevation-level.js'
import {IndexedDBStore} from '../src/tiles/stores.js'
import {graphStorage} from '../src/tiles/graph.js'
import {memoryIndexedDB,MemoryKeyRange} from './helpers/memory-indexeddb.mjs'

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
const tests=[]
async function test(name,fn){await fn();tests.push(name)}
// A Terrarium server: 1 KB per tile, counting requests and concurrency.
function server({fail=()=>false,delay=10}={}){
 const state={requests:[],active:0,peak:0}
 state.fetch=async url=>{
  const key=url.match(/terrarium\/(\d+\/\d+\/\d+)\.png/)[1];state.requests.push(key)
  state.active++;state.peak=Math.max(state.peak,state.active);await sleep(delay);state.active--
  if(fail(key))return new Response('',{status:503})
  return new Response(new Uint8Array(1024).fill(key.length))
 }
 return state
}
const store=factory=>new IndexedDBStore({database:'terrain',prefix:'elevation',implementation:factory,keyRange:MemoryKeyRange})

await test('one download per tile, whoever asks; x wraps and y clamps',async()=>{
 const s=server(),level=new ElevationTiles({fetchImpl:s.fetch})
 const tiles=await Promise.all([level.png(3,1,2),level.png(3,1,2),level.png(3,9,2),level.png(3,1,2)])
 assert.deepEqual(s.requests,['3/1/2']);assert.equal(tiles[0].byteLength,1024)
 await level.png(3,-1,-5);assert.deepEqual(s.requests,['3/1/2','3/7/0'])
})
await test('stored tiles are reused by a new session; failures are not stored',async()=>{
 const factory=memoryIndexedDB(),s=server({fail:key=>key==='5/0/0'})
 await new ElevationTiles({store:store(factory),fetchImpl:s.fetch}).png(5,3,4)
 await assert.rejects(new ElevationTiles({store:store(factory),fetchImpl:s.fetch}).png(5,0,0),/503/)
 const later=new ElevationTiles({store:store(factory),fetchImpl:s.fetch})
 assert.equal((await later.png(5,3,4)).byteLength,1024)
 assert.deepEqual(s.requests,['5/3/4','5/0/0'])
 const usage=await store(factory).usage();assert.deepEqual([usage.bytes,usage.entries],[1024,1])
})
await test('downloads are capped',async()=>{
 const s=server({delay:20}),level=new ElevationTiles({fetchImpl:s.fetch,maxDownloads:3})
 await Promise.all(Array.from({length:10},(_,i)=>level.png(6,i,0)))
 assert.equal(s.requests.length,10);assert.equal(s.peak,3)
})
await test('waiting downloads start soonest-needed first (rank), then oldest',async()=>{
 const s=server({delay:20}),level=new ElevationTiles({fetchImpl:s.fetch,maxDownloads:1})
 // The first takes the only slot; the others wait. C's rank drops while it
 // waits (its tile came into view): it goes first, then B (rank 1), then D and
 // E (same rank, oldest first).
 let rankC=9
 const loads=[level.png(4,0,0),level.png(4,1,0,{rank:1}),level.png(4,2,0,{rank:()=>rankC}),level.png(4,3,0,{rank:5}),level.png(4,4,0,{rank:5})]
 rankC=0
 await Promise.all(loads)
 assert.deepEqual(s.requests,['4/0/0','4/2/0','4/1/0','4/3/0','4/4/0'])
})
await test('pool jobs are served by request, and the overview counts the level once',async()=>{
 const providers={},pool={provide:(topic,fn)=>{providers[topic]=fn}}
 const level=elevationTiles(pool);elevationTiles(pool)
 assert.equal(typeof providers['elevation-tile'],'function')
 // Steepness and routing both reach it.
 const report=await graphStorage([{id:'steepness',levels:[level]},{id:'routing',levels:[level]}],{usageOf:()=>({bytes:5,entries:1})})
 assert.equal(report.total,5);assert.deepEqual(report.rows.map(row=>row.levels[0].shared),[true,true])
})
console.log(JSON.stringify({passed:tests},null,1))
