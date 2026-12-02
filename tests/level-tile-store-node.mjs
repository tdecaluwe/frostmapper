// Offline tiles kept in a tile level (src/offline/level-tile-store.js): the
// offline download owns the tiles it stores or finds already stored; removing
// releases its claim, so tiles other layers use stay; a new session rebuilds
// the index; the overview counts the download with its layer, each tile once.
import assert from 'node:assert/strict'
import {LevelTileStore} from '../src/offline/level-tile-store.js'
import {ElevationTiles} from '../src/map/terrain/elevation-level.js'
import {sourceKeyOf,sourceUrl} from '../src/map/terrain/elevation.js'
import {MemoryStore,usageOf} from '../src/tiles/stores.js'

const tests=[]
async function test(name,fn){await fn();tests.push(name)}
// The steepness layer's offline URL of grid tile z/x/y: the source tile serving it.
const url=(z,x,y)=>sourceUrl(sourceKeyOf(z,x,y))
const png=size=>new Blob([new Uint8Array(size)],{type:'image/png'})
const level=()=>{const fetched=[];const tiles=new ElevationTiles({store:new MemoryStore(),fetchImpl:async u=>{fetched.push(u);return new Response(new Uint8Array(500))}});tiles.fetched=fetched;return tiles}
const owners=async(tiles,key)=>Object.keys((await tiles.graph.store.get(key))?.owners??{}).sort()

await test('downloads are stored in the level and indexed for every grid tile they serve; tiles seen while browsing are claimed',async()=>{
 const tiles=level(),store=await new LevelTileStore('Steepness',tiles).load()
 await store.put(url(9,1,2),png(300),'image/png',[9,1,2])
 assert.ok(store.has(9,1,2)&&store.has(9,0,2)&&store.has(9,1,3)&&store.has(9,0,3),'one source tile serves four');assert.equal(store.count,4)
 assert.deepEqual(await owners(tiles,'8/0/1'),['offline:Steepness'])
 // Browsing stored 9/6/6 for steepness: the download claims it, no request.
 await tiles.source(9,6,6,{owner:'Steepness'})
 assert.equal(await store.adopt(url(9,6,6),[9,6,6]),true);await store.flush()
 assert.ok(store.has(9,7,7))
 assert.deepEqual(await owners(tiles,'8/3/3'),['Steepness','offline:Steepness']);assert.equal(tiles.fetched.length,1)
 assert.equal(await store.adopt(url(9,10,10),[9,10,10]),false,'not stored: to be downloaded')
 // The app gets a downloaded tile from the level without a request.
 assert.equal((await tiles.source(9,1,2,{owner:'Steepness'})).png.byteLength,300);assert.equal(tiles.fetched.length,1)
})
await test('a tile the server does not have is stored as such; the app uses its stored ancestor',async()=>{
 const tiles=level(),store=await new LevelTileStore('Steepness',tiles).load()
 assert.equal(store.acceptsMissing,true)
 await store.put(url(9,1,2),png(300),'image/png',[9,1,2])
 await store.put(url(11,4,8),null,null,[11,4,8])
 await store.put(url(10,2,4),null,null,[10,2,4])
 assert.ok(store.has(11,5,9))
 const found=await tiles.source(11,4,8,{owner:'Steepness'})
 assert.equal(found.key,'8/0/1');assert.equal(found.png.byteLength,300);assert.equal(tiles.fetched.length,0)
})
await test('removing releases the claim: tiles other layers use stay',async()=>{
 const tiles=level(),store=await new LevelTileStore('Steepness',tiles).load()
 await tiles.source(9,6,6,{owner:'routing'});await store.adopt(url(9,6,6),[9,6,6])
 await store.put(url(9,1,2),png(300),'image/png',[9,1,2])
 await store.delete(url(9,6,6),[9,6,6]);await store.delete(url(9,1,2),[9,1,2])
 assert.equal(store.count,0,'siblings go with their source tile')
 assert.deepEqual(await owners(tiles,'8/3/3'),['routing'],'routing still uses it')
 assert.equal(await tiles.graph.store.get('8/0/1'),undefined,'nobody else used it')
 await store.put(url(9,8,8),png(10),'image/png',[9,8,8]);await store.clear()
 assert.equal(store.count,0);assert.equal(await tiles.graph.store.get('8/4/4'),undefined)
})
await test('a new session rebuilds the index; the overview counts download and layer together',async()=>{
 const tiles=level(),first=await new LevelTileStore('Steepness',tiles).load()
 await first.put(url(9,1,2),png(300),'image/png',[9,1,2]);await tiles.source(9,1,2,{owner:'Steepness'})
 await first.put(url(9,2,2),png(200),'image/png',[9,2,2])
 const second=await new LevelTileStore('Steepness',tiles).load()
 assert.ok(second.has(9,1,2)&&second.has(9,2,2)&&second.has(9,3,3));assert.equal(second.count,8)
 const usage=await tiles.storageUsage()
 assert.equal(usage.owners.Steepness.bytes,500,'each tile once for the layer');assert.equal(usage.owners['offline:Steepness'],undefined)
 // Offline downloads keep everything regardless of the layer's own limit.
 tiles.setPolicy('Steepness',{maximum:0});await tiles.graph.store.prune()
 assert.equal((await tiles.storageUsage()).entries,2)
 assert.equal(typeof usageOf,'function')
})
console.log(JSON.stringify({passed:tests},null,1))
