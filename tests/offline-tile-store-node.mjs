// Offline tiles in IndexedDB (src/offline/tile-store.js): index, bytes,
// shared URLs, clearing, and the copy from the Cache Storage of earlier
// versions. Run: node tests/offline-tile-store-node.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {memoryIndexedDB,MemoryKeyRange} from './helpers/memory-indexeddb.mjs'
import {TileStore,migrateLegacyTiles,tileCacheName} from '../src/offline/tile-store.js'

const blob=(size,type='image/png')=>new Blob([new Uint8Array(size).fill(7)],{type})
const store=(layer,factory,legacy=null)=>new TileStore(layer,{implementation:factory,keyRange:MemoryKeyRange,legacy})

// A Cache Storage stand-in: caches of url → {body, headers}.
function fakeCaches(content={}){
 const caches=new Map(Object.entries(content).map(([name,entries])=>[name,new Map(Object.entries(entries))]))
 const response=({body,headers})=>new Response(body,{headers})
 return {
  caches,
  has:async name=>caches.has(name),
  keys:async()=>[...caches.keys()],
  delete:async name=>caches.delete(name),
  open:async name=>{
   if(!caches.has(name))caches.set(name,new Map())
   const cache=caches.get(name)
   return {keys:async()=>[...cache.keys()].map(url=>({url})),match:async request=>{const entry=cache.get(request.url??request);return entry?response(entry):undefined}}
  }
 }
}
const legacyTile=(z,x,y,size=100)=>({body:new Uint8Array(size),headers:{'Content-Type':'image/png','X-Frostmapper-Tile':`${z}/${x}/${y}`,'X-Frostmapper-Bytes':String(size)}})

test('tiles are indexed and counted, and found again in a new session',async()=>{
 const factory=memoryIndexedDB(),first=await store('Topo',factory).load()
 await first.put('https://t/1/0/0.png',blob(100),'image/png',[1,0,0])
 await first.put('https://t/1/1/0.png',blob(50),'image/png',[1,1,0])
 await first.put('https://t/caps.xml',blob(10,'text/xml'),'text/xml',null)
 assert.equal(first.count,2);assert.equal(first.bytes,160);assert.ok(first.has(1,1,0))
 const second=await store('Topo',factory).load()
 assert.equal(second.count,2);assert.equal(second.bytes,160);assert.ok(second.has(1,0,0))
 assert.equal(await second.hasFile('https://t/caps.xml'),true);assert.equal(await second.hasFile('https://t/none'),false)
 // Replacing a file counts its new size only.
 await second.put('https://t/1/0/0.png',blob(30),'image/png',[1,0,0])
 assert.equal(second.bytes,90);assert.equal(second.count,2)
})

test('the service worker finds a body by URL',async()=>{
 const factory=memoryIndexedDB(),tiles=await store('Topo',factory).load()
 await tiles.put('https://t/2/1/1.png',blob(64,'image/webp'),'image/webp',[2,1,1])
 const db=await tiles.database(),stored=await new Promise(resolve=>{const request=db.transaction('bodies').objectStore('bodies').get('https://t/2/1/1.png');request.onsuccess=()=>resolve(request.result)})
 assert.equal(stored.type,'image/webp');assert.equal(stored.body.byteLength,64);assert.deepEqual(stored.layers,['Topo'])
})

test('deleting and clearing keep a URL another layer stores',async()=>{
 const factory=memoryIndexedDB(),a=await store('A',factory).load(),b=await store('B',factory).load()
 await a.put('https://t/shared.png',blob(10),'image/png',[3,0,0]);await b.put('https://t/shared.png',blob(10),'image/png',[3,0,0])
 await a.put('https://t/a.png',blob(20),'image/png',[3,1,0])
 await a.delete('https://t/shared.png',[3,0,0])
 assert.equal(a.count,1);assert.equal(a.bytes,20);assert.equal(await b.hasFile('https://t/shared.png'),true)
 await b.clear()
 assert.equal(b.count,0);assert.equal((await store('B',factory).load()).count,0)
 assert.equal((await store('A',factory).load()).count,1)
 const db=await a.database(),body=url=>new Promise(resolve=>{const request=db.transaction('bodies').objectStore('bodies').get(url);request.onsuccess=()=>resolve(request.result)})
 assert.equal(await body('https://t/shared.png'),undefined);assert.ok(await body('https://t/a.png'))
})

test('legacy Cache Storage tiles are copied, then the cache is deleted',async()=>{
 const factory=memoryIndexedDB()
 const legacy=fakeCaches({[tileCacheName('Topo')]:{
  'https://t/4/1/2.png':legacyTile(4,1,2,100),'https://t/4/1/3.png':legacyTile(4,1,3,50),
  'https://t/caps.xml':{body:'<xml/>',headers:{'Content-Type':'text/xml'}},
  'https://frostmapper.invalid/index/meta':{body:'{}',headers:{}}
 }})
 const tiles=store('Topo',factory,legacy)
 assert.equal(await tiles.migrateLegacy({pauseMs:0}),3)
 assert.equal(legacy.caches.has(tileCacheName('Topo')),false)
 const loaded=await store('Topo',factory).load()
 assert.equal(loaded.count,2);assert.equal(loaded.bytes,156);assert.ok(loaded.has(4,1,3))
 assert.equal(await loaded.hasFile('https://t/caps.xml'),true);assert.equal(await loaded.hasFile('https://frostmapper.invalid/index/meta'),false)
})

test('an interrupted copy resumes without copying again',async()=>{
 const factory=memoryIndexedDB(),entries={}
 for(let x=0;x<30;x++)entries[`https://t/5/${x}/0.png`]=legacyTile(5,x,0,10)
 const legacy=fakeCaches({[tileCacheName('Topo')]:entries})
 const first=store('Topo',factory,legacy),copying=first.migrateLegacy({batch:5,pauseMs:5})
 await new Promise(resolve=>setTimeout(resolve,15));first.migration.cancel()
 const copiedFirst=await copying
 assert.ok(copiedFirst>0&&copiedFirst<30,`copied ${copiedFirst}`);assert.equal(legacy.caches.has(tileCacheName('Topo')),true)
 const second=store('Topo',factory,legacy)
 assert.equal(await second.migrateLegacy({pauseMs:0}),30-copiedFirst)
 assert.equal((await store('Topo',factory).load()).count,30)
})

test('migrateLegacyTiles copies every layer except skipped ones',async()=>{
 const factory=memoryIndexedDB()
 const legacy=fakeCaches({[tileCacheName('Topo')]:{'https://t/1/0/0.png':legacyTile(1,0,0)},[tileCacheName('Steepness')]:{'https://e/1/0/0.png':legacyTile(1,0,0)},'frostmapper-app-v1':{}})
 TileStore.stores.clear()
 const original=TileStore.of;TileStore.of=layerId=>store(layerId,factory,legacy)
 const seen=[]
 try{await migrateLegacyTiles({legacy,skip:id=>id==='Steepness',onLayer:(id,copied)=>seen.push([id,copied])})}
 finally{TileStore.of=original}
 assert.deepEqual(seen,[['Topo',1]]);assert.equal(legacy.caches.has(tileCacheName('Steepness')),true);assert.equal(legacy.caches.has('frostmapper-app-v1'),true)
})

test('a Cache Storage that never answers holds nothing else up',async()=>{
 const factory=memoryIndexedDB(),stuck={has:()=>new Promise(()=>{}),keys:()=>new Promise(()=>{}),open:()=>new Promise(()=>{}),delete:()=>new Promise(()=>{})}
 const tiles=store('Topo',factory,stuck);tiles.migrateLegacy()
 await tiles.load();await tiles.put('https://t/1/0/0.png',blob(5),'image/png',[1,0,0])
 assert.equal(tiles.count,1)
 await tiles.clear()
 assert.equal(tiles.count,0)
})
