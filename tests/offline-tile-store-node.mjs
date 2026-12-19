// Offline tiles in IndexedDB (src/offline/tile-store.js): index, bytes,
// shared URLs, clearing. Run: node tests/offline-tile-store-node.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {memoryIndexedDB,MemoryKeyRange} from './helpers/memory-indexeddb.mjs'
import {TileStore} from '../src/offline/tile-store.js'

const blob=(size,type='image/png')=>new Blob([new Uint8Array(size).fill(7)],{type})
const store=(layer,factory)=>new TileStore(layer,{implementation:factory,keyRange:MemoryKeyRange})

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
