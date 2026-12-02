// The snow levels (src/map/snow-season/levels.js) against the snow worker's
// chunk store and renderer, on the same collected winters: display tiles at
// every zoom, inspections, complete and provisional chunks, a chunk at the
// model's edge, an empty chunk, and updates as winters arrive. Also summary
// keys, and reuse of stored levels across sessions (in-memory IndexedDB).
import assert from 'node:assert/strict'
import {snowLevels,summaryKey,parseSummaryKey,CHUNK_ZOOM} from '../src/map/snow-season/levels.js'
import {emptyChunk,setChunkYearCell,finishChunkCells,chunkValue,chunkRecord,CHUNK_CELLS} from './helpers/annual-chunk-codec-original.mjs'
import {yearCodec,seasonDays,winterWordBytes} from '../src/map/snow-season/annual-seasons.js'
import {renderSnowTile} from './helpers/snow-tile-renderer-original.mjs'
import {nativeCell,inSnowDomain} from '../src/map/snow-season/chunk-grid.js'
import {IndexedDBStore} from '../src/tiles/stores.js'
import {packWinter,packWinterWords,unpackWinterWords,winterStart,winterEnd,winterQuality,winterLayout} from '../src/map/snow-season/packed-winter.js'
import {memoryIndexedDB,MemoryKeyRange} from './helpers/memory-indexeddb.mjs'

const WINDOW=20,LAST=2025,FIRST=LAST-WINDOW+1
let seed=7;const random=()=>(seed=(Math.imul(seed,1664525)+1013904223)>>>0)/2**32
// One winter of one chunk: nested snow runs per depth, some depths unknown.
function winter(cx,cy,year){
 const data=new Uint8Array(CHUNK_CELLS*8),quality=new Uint8Array(CHUNK_CELLS),endpoints=new Uint16Array(CHUNK_CELLS*10),days=seasonDays(year),codec=yearCodec(year)
 for(let index=0;index<CHUNK_CELLS;index++){
  if(!inSnowDomain(nativeCell(cx,cy,index)))continue
  const certain=random()<.1?Math.floor(random()*5):5,bare=random()<.05
  let parent=bare?[0,0]:[40+Math.floor(random()*60),200+Math.floor(random()*80)]
  const intervals=[]
  for(let level=0;level<5;level++){
   if(level>=certain){intervals.push([parent[0],parent[0]]);continue}
   intervals.push(parent)
   const width=parent[1]-parent[0],shrink=Math.floor(random()*width/4)
   parent=[parent[0]+shrink,Math.max(parent[0]+shrink,parent[1]-Math.floor(random()*width/4))]
  }
  if(parent[1]>days)throw Error('bad run')
  data.set(codec.encode(intervals),index*8);quality[index]=certain;endpoints.set(intervals.flat(),index*10)
 }
 // Intervals for the levels; codec words for the worker's chunks.
 return {endpoints,quality,data}
}
// Chunks under test: two complete (one at the east edge), one provisional
// with the newest winter, one provisional without it, one empty.
const plan={'2/3':WINDOW,'10/3':WINDOW,'3/3':7,'2/2':5,'3/2':0}
const collected=new Map()
for(const [chunk,count] of Object.entries(plan)){
 const [cx,cy]=chunk.split('/').map(Number),years=[]
 for(let k=0;k<count;k++)years.push(chunk==='2/2'?LAST-1-2*k:LAST-3*k%WINDOW)
 collected.set(chunk,new Map([...new Set(years)].map(year=>[year,winter(cx,cy,year)])))
}
// The worker's chunk with the same winters.
function oldChunk(cx,cy,winters){
 const chunk=emptyChunk(cx,cy,{firstEndYear:FIRST,years:WINDOW}),cells=[]
 for(let index=0;index<CHUNK_CELLS;index++)if(inSnowDomain(nativeCell(cx,cy,index)))cells.push(index)
 for(const [year,{data,quality}] of winters){
  for(const index of cells)setChunkYearCell(chunk,index,year-FIRST,{data:data.subarray(index*8,index*8+8),known:quality.subarray(index,index+1)})
  chunk.completedYears|=1<<(year-FIRST)
 }
 if(winters.size===WINDOW)finishChunkCells(chunk,cells)
 return chunk
}
const oldStore=chunks=>({getChunk:async(cx,cy)=>chunks.get(`${cx}/${cy}`)??emptyChunk(cx,cy,{firstEndYear:FIRST,years:WINDOW}),value:chunkValue})
const sameTile=(actual,expected,label)=>{
 assert.equal(actual.length,expected.length,label)
 for(let i=0;i<actual.length;i++)if(actual[i]!==expected[i])assert.fail(`${label}: pixel byte ${i} ${actual[i]} ≠ ${expected[i]}`)
 assert.deepEqual(Boolean(actual.bands),Boolean(expected.bands),`${label}: bands`)
 if(expected.bands)assert.deepEqual([...actual.bands],[...expected.bands],`${label}: bands`)
 for(let i=0;i<CHUNK_CELLS;i++){const a=actual.seasonLengths[i],b=expected.seasonLengths[i];if(Number.isNaN(b)?!Number.isNaN(a):Math.abs(a-b)>1e-3)assert.fail(`${label}: season length ${i} ${a} ≠ ${b}`)}
}
const tilesOver=(chunk,z)=>{const [cx,cy]=chunk.split('/').map(Number),shift=CHUNK_ZOOM-z;return [cx>>shift,cy>>shift]}
const tests=[]
async function test(name,fn){const started=performance.now();await fn();tests.push(`${name} (${Math.round(performance.now()-started)} ms)`)}

await test('summary keys: newest winter implicit, window length as a sentinel',async()=>{
 const key=summaryKey([2025,2023,2006],20)
 assert.equal(key.length,32);assert.equal(key.slice(0,4),(2025).toString(16).padStart(4,'0'))
 assert.deepEqual(parseSummaryKey(key),{newest:2025,window:20,included:[2006,2023,2025]})
 // The same winters and window give the same key wherever the window ends.
 assert.equal(summaryKey([2023,2025],20),summaryKey([2025,2023],20));assert.notEqual(summaryKey([2025],20),summaryKey([2025],21))
 assert.deepEqual(parseSummaryKey(summaryKey([2025],112)).window,112)
 assert.equal(summaryKey([],20),null);assert.throws(()=>summaryKey([2025,2005],20));assert.throws(()=>summaryKey([2025],113))
})

await test('packed winters read back their intervals; codec words convert both ways (reference)',async()=>{
 for(const [chunk,winters] of collected)for(const [year,stored] of [...winters].slice(0,3)){
  const packed=packWinter(stored)
  // The same cells inside the model (outside, zero records decode to anything).
  const fromWords=packWinterWords(year,stored),[cx,cy]=chunk.split('/').map(Number)
  for(let cell=0;cell<CHUNK_CELLS;cell++)if(inSnowDomain(nativeCell(cx,cy,cell)))assert.deepEqual(fromWords.subarray(cell*12,cell*12+12),packed.subarray(cell*12,cell*12+12),`${chunk}/${year} cell ${cell}`)
  for(let cell=0;cell<CHUNK_CELLS;cell+=7){
   for(let level=0;level<5;level++)assert.deepEqual([winterStart(packed,cell,level),winterEnd(packed,cell,level)],[stored.endpoints[cell*10+2*level],stored.endpoints[cell*10+2*level+1]],`${chunk}/${year} cell ${cell}`)
   assert.equal(winterQuality(packed,cell),stored.quality[cell])
  }
  const back=unpackWinterWords(year,fromWords)
  assert.deepEqual(back.data,stored.data);assert.deepEqual(back.quality,stored.quality)
 }
})

await test('a packed cell is the low bytes of its endpoints, then their 9th bits and the quality',async()=>{
 // s0..s4 = 10, 20, 30, 40, 50; e4..e0 = 100, 120, 200, 257, 300 (e1 and e0 over 255)
 const endpoints=[10,300,20,257,30,200,40,120,50,100]
 const packed=packWinter({endpoints,quality:[5]},{cells:1})
 // tail: bit 8 (e1) and bit 9 (e0), quality 5 from bit 10: 0x0300 | 5 << 10 = 0x1700
 assert.deepEqual([...packed],[10,20,30,40,50,100,120,200,1,44,0x00,0x17])
 assert.equal(winterLayout(5).bytes,12)
 for(let r=0;r<5;r++)assert.deepEqual([winterStart(packed,0,r),winterEnd(packed,0,r)],[endpoints[2*r],endpoints[2*r+1]])
 assert.equal(winterQuality(packed,0),5)
})

await test('the packed form and the codec take any number of nested ranges',async()=>{
 for(const ranges of [1,2,3,4,5,6,7,8,9,12,16,32,64,100])for(const year of [2023,2024]){
  const codec=yearCodec(year,ranges),bytes=winterWordBytes(ranges),cells=ranges>16?60:500,days=seasonDays(year)
  const data=new Uint8Array(cells*bytes),quality=new Uint8Array(cells),expected=[]
  for(let cell=0;cell<cells;cell++){
   // Nested intervals, sometimes empty or touching the winter's ends.
   let parent=random()<.1?[0,days]:[Math.floor(random()*150),days-Math.floor(random()*150)]
   const intervals=[]
   for(let r=0;r<ranges;r++){
    intervals.push(parent)
    const width=parent[1]-parent[0],a=Math.floor(random()*(width/3+1)),b=Math.floor(random()*(width/3+1))
    parent=random()<.2?[parent[0]+a,parent[0]+a]:[parent[0]+a,Math.max(parent[0]+a,parent[1]-b)]
   }
   data.set(codec.encode(intervals),cell*bytes);quality[cell]=Math.floor(random()*(ranges+1));expected.push(intervals)
  }
  const packed=packWinterWords(year,{data,quality},{ranges})
  assert.equal(packed.length,cells*winterLayout(ranges).bytes)
  assert.deepEqual(packWinter({endpoints:expected.flat(2),quality},{ranges}),packed)
  for(let cell=0;cell<cells;cell++){
   for(let r=0;r<ranges;r++)assert.deepEqual([winterStart(packed,cell,r,ranges),winterEnd(packed,cell,r,ranges)],expected[cell][r],`${ranges} ranges, ${year}, cell ${cell}`)
   assert.equal(winterQuality(packed,cell,ranges),quality[cell])
  }
  const back=unpackWinterWords(year,packed,{ranges})
  assert.deepEqual(back.data,data,`${ranges} ranges, ${year}: words`);assert.deepEqual(back.quality,quality)
 }
})

let levels,stores,factory
const chunks=new Map()
await test('display tiles equal the worker renderer at every zoom, for every metric',async()=>{
 factory=memoryIndexedDB()
 const store=prefix=>new IndexedDBStore({database:'snow-test',prefix,implementation:factory,keyRange:MemoryKeyRange})
 stores={years:store('years'),summaries:store('summaries'),pyramid:store('pyramid')}
 levels=snowLevels({stores,window:WINDOW,lastEndYear:LAST})
 for(const [chunk,winters] of collected){
  for(const [year,value] of winters)await levels.years.putWinter(...chunk.split("/").map(Number),year,value)
  chunks.set(chunk,oldChunk(...chunk.split('/').map(Number),winters))
 }
 const old=oldStore(chunks)
 for(const depth of [0,10])for(const metric of ['length','start','end'])for(let z=CHUNK_ZOOM;z>=0;z--){
  for(const [x,y] of new Set([...collected.keys()].map(chunk=>tilesOver(chunk,z).join('/'))).values().map(key=>key.split('/').map(Number))){
   const expected=await renderSnowTile(old,{z,x,y,metric,minimumDepth:depth,includeSeasonLengths:true})
   sameTile(await levels.tile(depth,metric,z,x,y),expected,`${depth} cm ${metric} ${z}/${x}/${y}`)
  }
 }
})
await test('inspections equal the worker store',async()=>{
 for(const chunk of collected.keys())for(const depth of [0,10]){
  const [cx,cy]=chunk.split('/').map(Number)
  for(let index=0;index<CHUNK_CELLS;index+=97){
   const expected=inSnowDomain(nativeCell(cx,cy,index))?chunkRecord(chunks.get(chunk),index,depth):null
   assert.deepEqual(await levels.inspect(cx,cy,index,depth),expected,`${chunk} cell ${index} at ${depth} cm`)
  }
 }
})
await test('a new winter updates the tiles over its chunk, and nothing else is recomputed',async()=>{
 const changed=[];levels.pyramid.onTilesChanged(keys=>changed.push(...keys))
 let summaries=0;const compute=levels.summaries.compute;levels.summaries.compute=(...args)=>{summaries++;return compute(...args)}
 const year=LAST-1,value=winter(3,3,year)
 collected.get('3/3').set(year,value);chunks.set('3/3',oldChunk(3,3,collected.get('3/3')))
 await levels.years.putWinter(3,3,year,value)
 assert.ok(changed.includes('0/length/0/0/0')&&changed.includes('20/end/3/1/1'))
 const old=oldStore(chunks)
 for(const z of [4,2,0]){const [x,y]=tilesOver('3/3',z);sameTile(await levels.tile(0,'length',z,x,y),await renderSnowTile(old,{z,x,y,metric:'length',minimumDepth:0,includeSeasonLengths:true}),`after update ${z}/${x}/${y}`)}
 // One new summary (3/3 at 0 cm); the other chunks' summaries came from storage or memory.
 assert.equal(summaries,1)
})
await test('a new session reuses stored summaries and overview tiles',async()=>{
 const fresh=snowLevels({stores,window:WINDOW,lastEndYear:LAST})
 let summaries=0,merges=0
 const compute=fresh.summaries.compute;fresh.summaries.compute=(...args)=>{summaries++;return compute(...args)}
 const merge=fresh.pyramid.computeTile.bind(fresh.pyramid);fresh.pyramid.computeTile=(...args)=>{merges++;return merge(...args)}
 const expected=await levels.tile(10,'start',0,0,0)
 sameTile(await fresh.tile(10,'start',0,0,0),expected,'reloaded 0/0/0')
 assert.equal(summaries,0);assert.equal(merges,0)
 assert.deepEqual(await fresh.years.availableYears(2,2),[...collected.get('2/2').keys()].sort((a,b)=>a-b))
})
await test('winters are stored compressed and load back as packed',async()=>{
 const fresh=snowLevels({stores,window:WINDOW,lastEndYear:LAST})
 const record=await stores.years.get(`2/3/${LAST}`)
 assert.equal(record.value.format,'bytes-deflate');assert.ok(record.bytes<CHUNK_CELLS*12)
 for(const [year,stored] of collected.get('2/3')){
  const loaded=await fresh.years.fetchTile(`2/3/${year}`)
  assert.deepEqual(loaded.packed,packWinter(stored),`winter ${year}`)
 }
})
await test('summaries and overview tiles are stored compressed; a chunk keeps one summary per depth',async()=>{
 const records=async(store,start='')=>{const keys=await store.keys(start);return Promise.all(keys.map(async key=>[key,await store.get(key)]))}
 for(const [,record] of [...await records(stores.summaries),...await records(stores.pyramid)]){assert.equal(record.value.format,'deflate');assert.ok(record.bytes<record.value.data.byteLength+1)}
 // 3/3 at 0 cm was summarised over 7 winters, then 8: only the newer remains.
 const summaries=(await stores.summaries.keys('3/3/0/')).map(key=>parseSummaryKey(key.split('/')[3]).included.length)
 assert.deepEqual(summaries,[8])
 // Read back in a fresh session, they draw the same.
 const fresh=snowLevels({stores,window:WINDOW,lastEndYear:LAST})
 sameTile(await fresh.tile(0,'end',1,0,0),await levels.tile(0,'end',1,0,0),'reloaded 1/0/0')
 assert.deepEqual(await fresh.inspect(3,3,5000,0),await levels.inspect(3,3,5000,0))
})
console.log(JSON.stringify({passed:tests},null,1))
