// Offline tiles kept in a tile level (src/offline/level-tile-store.js): the
// offline download owns the tiles it stores or finds already stored; removing
// releases its claim, so tiles other layers use stay; a new session rebuilds
// the index; the overview counts the download with its layer, each tile once.
import assert from 'node:assert/strict'
import {LevelTileStore} from '../src/offline/level-tile-store.js'
import {ElevationTiles} from '../src/map/terrain/elevation-level.js'
import {MemoryStore,usageOf} from '../src/tiles/stores.js'

const tests=[]
async function test(name,fn){await fn();tests.push(name)}
const url=(z,x,y)=>`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`
const png=size=>new Blob([new Uint8Array(size)],{type:'image/png'})
const level=()=>{const fetched=[];const tiles=new ElevationTiles({store:new MemoryStore(),fetchImpl:async u=>{fetched.push(u);return new Response(new Uint8Array(500))}});tiles.fetched=fetched;return tiles}
const owners=async(tiles,key)=>Object.keys((await tiles.graph.store.get(key))?.owners??{}).sort()

await test('downloads are stored in the level and indexed; tiles seen while browsing are claimed',async()=>{
 const tiles=level(),store=await new LevelTileStore('Steepness',tiles).load()
 await store.put(url(9,1,2),png(300),'image/png',[9,1,2])
 assert.ok(store.has(9,1,2));assert.equal(store.count,1)
 assert.deepEqual(await owners(tiles,'9/1/2'),['offline:Steepness'])
 // Browsing stored 9/3/3 for steepness: the download claims it, no request.
 await tiles.png(9,3,3,{owner:'Steepness'})
 assert.equal(await store.adopt(url(9,3,3),[9,3,3]),true);await store.flush()
 assert.deepEqual(await owners(tiles,'9/3/3'),['Steepness','offline:Steepness']);assert.equal(tiles.fetched.length,1)
 assert.equal(await store.adopt(url(9,5,5),[9,5,5]),false,'not stored: to be downloaded')
 // The app gets a downloaded tile from the level without a request.
 assert.equal((await tiles.png(9,1,2,{owner:'Steepness'})).byteLength,300);assert.equal(tiles.fetched.length,1)
})
await test('removing releases the claim: tiles other layers use stay',async()=>{
 const tiles=level(),store=await new LevelTileStore('Steepness',tiles).load()
 await tiles.png(9,3,3,{owner:'routing'});await store.adopt(url(9,3,3),[9,3,3])
 await store.put(url(9,1,2),png(300),'image/png',[9,1,2])
 await store.delete(url(9,3,3),[9,3,3]);await store.delete(url(9,1,2),[9,1,2])
 assert.equal(store.count,0)
 assert.deepEqual(await owners(tiles,'9/3/3'),['routing'],'routing still uses it')
 assert.equal(await tiles.graph.store.get('9/1/2'),undefined,'nobody else used it')
 await store.put(url(9,4,4),png(10),'image/png',[9,4,4]);await store.clear()
 assert.equal(store.count,0);assert.equal(await tiles.graph.store.get('9/4/4'),undefined)
})
await test('a new session rebuilds the index; the overview counts download and layer together',async()=>{
 const tiles=level(),first=await new LevelTileStore('Steepness',tiles).load()
 await first.put(url(9,1,2),png(300),'image/png',[9,1,2]);await tiles.png(9,1,2,{owner:'Steepness'})
 await first.put(url(9,2,2),png(200),'image/png',[9,2,2])
 const second=await new LevelTileStore('Steepness',tiles).load()
 assert.ok(second.has(9,1,2)&&second.has(9,2,2));assert.equal(second.count,2)
 const usage=await tiles.storageUsage()
 assert.equal(usage.owners.Steepness.bytes,500,'each tile once for the layer');assert.equal(usage.owners['offline:Steepness'],undefined)
 // Offline downloads keep everything regardless of the layer's own limit.
 tiles.setPolicy('Steepness',{maximum:0});await tiles.graph.store.prune()
 assert.equal((await tiles.storageUsage()).entries,2)
 assert.equal(typeof usageOf,'function')
})
console.log(JSON.stringify({passed:tests},null,1))
