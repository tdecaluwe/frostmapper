// The tile level graph (src/tiles/graph.js): computing and storing tiles,
// versioned validity, change propagation through several levels, shared and
// cancelled requests, storage reports over the graph, and use as a mixin on a
// base class with its own get/changed/load (as OpenLayers sources have).
import assert from 'node:assert/strict'
import {TileGraph,TileBroadcast,graphStorage,reachableLevels} from '../src/tiles/graph.js'
import {MemoryStore} from '../src/tiles/stores.js'

// A base with methods of OpenLayers' names, to check the mixin leaves them alone.
class SourceLike{get(name){return `property ${name}`}changed(){this.revision=(this.revision||0)+1}load(){return 'base load'}}

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))
// Roots: one number per chunk and year, written by "collection".
class Years extends TileGraph(SourceLike){
 constructor(store,broadcast=null){super();this.initGraph({name:'years',store,broadcast})}
}
// Per chunk: the sum of its years' values (keys "c/years").
class Summary extends TileGraph(SourceLike){
 constructor(years,store,{years:count=3}={}){super();this.years=years;this.count=count;this.computed=0;this.initGraph({name:'summary',store,inputLevels:[years]})}
 tileInputs(key){return Array.from({length:this.count},(_,y)=>({level:this.years,key:`${key}/${y}`}))}
 async computeTile(key,values){this.computed++;await sleep(5);return values.reduce((a,b)=>a+b,0)}
 dependentTiles(level,keys){return [...new Set(keys.map(key=>key.split('/')[0]))]}
}
// A pyramid over chunks 0..3: z1 tile = one chunk's summary, z0 = sum of all.
class Pyramid extends TileGraph(SourceLike){
 constructor(summary,store){super();this.summary=summary;this.computed=0;this.initGraph({name:'pyramid',store,inputLevels:[summary]})}
 tileInputs(key){return key==='0'?[0,1,2,3].map(c=>({level:this,key:`1/${c}`})):[{level:this.summary,key:key.split('/')[1]}]}
 async computeTile(key,values,{signal}){this.computed++;await sleep(10);if(signal.aborted)throw Object.assign(new Error('x'),{name:'AbortError'});return values.reduce((a,b)=>a+b,0)}
 dependentTiles(level,keys){return level===this.summary?keys.flatMap(c=>[`1/${c}`,'0']):keys.includes('0')?[]:['0']}
}
function build(stores={}){
 const years=new Years(stores.years),summary=new Summary(years,stores.summary),pyramid=new Pyramid(summary,stores.pyramid)
 return {years,summary,pyramid}
}
async function seed(years){for(let c=0;c<4;c++)for(let y=0;y<3;y++)await years.putTile(`${c}/${y}`,c*10+y)}
const tests=[]
async function test(name,fn){await fn();tests.push(name)}

await test('derived tiles are computed from their inputs, through several levels',async()=>{
 const {years,summary,pyramid}=build({years:new MemoryStore()});await seed(years)
 assert.equal(await summary.fetchTile('2'),20+21+22)
 assert.equal(await pyramid.fetchTile('0'),3+33+63+93)
 assert.equal(summary.computed,4)
 // The base class's own methods are untouched.
 assert.equal(pyramid.get('x'),'property x');assert.equal(pyramid.load(),'base load');pyramid.changed();assert.equal(pyramid.revision,1)
})
await test('stored tiles are reused while their inputs are unchanged',async()=>{
 const stores={years:new MemoryStore(),summary:new MemoryStore(),pyramid:new MemoryStore()}
 const first=build(stores);await seed(first.years);await first.pyramid.fetchTile('0')
 // A fresh graph over the same stores (a new session): nothing is recomputed.
 const second=build(stores)
 assert.equal(await second.pyramid.fetchTile('0'),192)
 assert.equal(second.summary.computed+second.pyramid.computed,0)
})
await test('a changed root tile makes everything derived from it stale, and only that',async()=>{
 const stores={years:new MemoryStore(),summary:new MemoryStore(),pyramid:new MemoryStore()}
 const {years,summary,pyramid}=build(stores);await seed(years);await pyramid.fetchTile('0')
 const changes=[];pyramid.onTilesChanged(keys=>changes.push(...keys))
 summary.computed=0;pyramid.computed=0
 await years.putTile('1/2',1000)
 assert.deepEqual(changes.sort(),['0','1/1'])
 assert.equal(await pyramid.fetchTile('0'),192-12+1000)
 // Only chunk 1's summary and the tiles above it were recomputed.
 assert.equal(summary.computed,1);assert.equal(pyramid.computed,2)
 // Also across sessions: a fresh graph sees the stored records as stale or valid correctly.
 const fresh=build(stores)
 assert.equal(await fresh.pyramid.fetchTile('0'),1180);assert.equal(fresh.summary.computed+fresh.pyramid.computed,0)
 await fresh.years.putTile('3/0',0)
 assert.equal(await fresh.pyramid.fetchTile('0'),1180-30);assert.equal(fresh.summary.computed,1)
})
await test('concurrent requests share one computation; it is cancelled only when all callers give up',async()=>{
 const {years,pyramid}=build();await seed(years)
 const a=new AbortController(),b=new AbortController()
 const first=pyramid.fetchTile('1/2',{signal:a.signal}),second=pyramid.fetchTile('1/2',{signal:b.signal})
 a.abort()
 await assert.rejects(first,{name:'AbortError'})
 assert.equal(await second,63);assert.equal(pyramid.computed,1)
 const c=new AbortController(),third=pyramid.fetchTile('1/3',{signal:c.signal});c.abort()
 await assert.rejects(third,{name:'AbortError'})
 await sleep(30);assert.equal(pyramid.graph.pending.size,0)
 assert.equal(await pyramid.fetchTile('1/3'),93)
})
await test('memory is bounded; a level may keep none (an OpenLayers layer caches)',async()=>{
 const years=new Years(),summary=new Summary(years,new MemoryStore());summary.graph.memoryLimit=2;await seed(years)
 for(const c of ['0','1','2'])await summary.fetchTile(c)
 assert.deepEqual([...summary.graph.memory.keys()],['1','2'])
 const none=new Summary(years);none.graph.memoryLimit=0;await none.fetchTile('0');assert.equal(none.graph.memory.size,0)
})
await test('storage is reported over the graph: shared levels count once',async()=>{
 const stores={years:new MemoryStore(),summary:new MemoryStore(),pyramid:new MemoryStore()}
 const {years,summary,pyramid}=build(stores);await seed(years);await pyramid.fetchTile('0')
 // A second owner reads the summaries directly (as inspections would).
 const report=await graphStorage([{id:'snow',levels:[pyramid]},{id:'inspect',levels:[summary]}])
 const [snow,inspect]=report.rows
 assert.deepEqual(snow.levels.map(level=>[level.name,level.shared]),[['pyramid',false],['summary',true],['years',true]])
 assert.equal(snow.entries,5+4+12);assert.equal(inspect.entries,4+12)
 const each=[stores.years,stores.summary,stores.pyramid]
 let bytes=0;for(const store of each)bytes+=(await store.usage()).bytes
 assert.equal(report.total,bytes)
 assert.deepEqual(reachableLevels([pyramid,summary]).map(level=>level.graph.name),['pyramid','summary','years'])
})
await test('tabs share stored tiles: a tile stored in one changes what the other derives',async()=>{
 const stores={years:new MemoryStore({name:'years'}),summary:new MemoryStore()},name=`graph-test-${Math.random()}`
 const tab=()=>{const broadcast=new TileBroadcast(new BroadcastChannel(name)),years=new Years(stores.years,broadcast),summary=new Summary(years,stores.summary);return {broadcast,years,summary}}
 const a=tab(),b=tab()
 await seed(a.years)
 assert.equal(await b.summary.fetchTile('1'),10+11+12)
 const changes=[];b.summary.onTilesChanged(keys=>changes.push(...keys))
 await a.years.putTile('1/0',100)
 for(let i=0;i<50&&!changes.length;i++)await sleep(2)
 assert.deepEqual(changes,['1']);assert.equal(await b.summary.fetchTile('1'),100+11+12)
 // Unnamed stores and derived levels don't announce; a disposed level doesn't hear.
 assert.equal(a.summary.graph.broadcast,null)
 b.years.disposeGraph();await a.years.putTile('1/1',0);await sleep(10)
 assert.equal(await b.summary.fetchTile('1'),100+11+12)
 a.broadcast.close();b.broadcast.close()
})
console.log(JSON.stringify({passed:tests},null,1))
