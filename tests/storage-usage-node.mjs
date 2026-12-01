import test from 'node:test'
import assert from 'node:assert/strict'
import {savedDataBytes,formatStorageBytes,inspectLayerStorage} from '../src/map/storage/usage.js'
import {layerStorageDefinitions} from '../src/map/storage/layers.js'
test('saved data counts compressed buffers, typed-array views, blobs and UTF-8 legacy values',()=>{
 assert.equal(savedDataBytes({id:'not part of payload',payload:{format:'deflate',data:new ArrayBuffer(4096)}}),4096)
 assert.equal(savedDataBytes({payload:{data:new Uint8Array(new ArrayBuffer(100),10,20)}}),20)
 assert.equal(savedDataBytes({payload:{data:new Blob(['snow'])}}),4)
 assert.equal(savedDataBytes({value:'ø'}),4)
 assert.equal(savedDataBytes({value:{days:0}}),10);assert.equal(savedDataBytes({value:null}),4)
})
test('size labels distinguish bytes, binary units, zero and unavailable readings',()=>{
 assert.equal(formatStorageBytes(0),'0 B');assert.equal(formatStorageBytes(1023),'1023 B');assert.equal(formatStorageBytes(1024),'1 KiB');assert.equal(formatStorageBytes(1048576),'1 MiB');assert.equal(formatStorageBytes(null),'Unavailable')
})
test('layer definitions include hidden layers, traverse groups and deduplicate stores',()=>{
 const layer=properties=>({get:key=>properties[key]})
 const snow={storageLabel:'Snow',storageId:'snow',storageStores:[{database:'db',store:'chunks'}]}
 const group={getLayers:()=>({getArray:()=>[layer(snow),layer(snow),layer({})]})}
 const definitions=layerStorageDefinitions({getLayers:()=>({getArray:()=>[layer({storageLabel:'Base'}),group]})})
 assert.deepEqual(definitions,[{id:'Base',label:'Base',stores:[]},{id:'snow',label:'Snow',stores:[{database:'db',store:'chunks'}]}])
})
test('unavailable IndexedDB is distinct from a layer with no IndexedDB cache',async()=>{
 const result=await inspectLayerStorage([{id:'base',label:'Base',stores:[]},{id:'snow',label:'Snow',stores:[{database:'db',store:'chunks'}]}],{implementation:null})
 assert.equal(result.supported,false);assert.equal(result.rows[0].bytes,0);assert.equal(result.rows[1].bytes,null);assert.equal(result.total,null)
})
test('tile levels: read by location, summed per layer, shared levels counted once',async()=>{
 const {IndexedDBStore,MemoryStore}=await import('../src/tiles/stores.js')
 const {TileGraph}=await import('../src/tiles/graph.js')
 const {inspectLevelStores}=await import('../src/map/storage/usage.js')
 const {levelLocations,withLevelStorage}=await import('../src/map/storage/level-usage.js')
 const {memoryIndexedDB,MemoryKeyRange}=await import('./helpers/memory-indexeddb.mjs')
 const factory=memoryIndexedDB(),store=prefix=>new IndexedDBStore({database:'levels',prefix,implementation:factory,keyRange:MemoryKeyRange})
 class Level extends TileGraph(){constructor(name,store,inputs=[]){super();this.initGraph({name,store,inputLevels:inputs,broadcast:null})}}
 // Winters feed both the snow display and an inspection layer; memory-only display.
 const winters=new Level('winters',store('winters')),summaries=new Level('summaries',store('summaries'),[winters])
 const display=new Level('display',new MemoryStore(),[summaries]),inspect=new Level('inspect',null,[winters])
 for(let i=0;i<3;i++)await winters.graph.store.put(`w${i}`,{version:'v',value:null,bytes:100})
 await summaries.graph.store.put('s',{version:'v',value:null,bytes:10})
 await display.graph.store.put('d',{version:'v',value:null,bytes:1})
 await store('elsewhere').put('x',{version:'v',value:null,bytes:5000})
 const layers=[{id:'snow',label:'Snow',stores:[],levels:[display]},{id:'look',label:'Look',stores:[],levels:[inspect]},{id:'base',label:'Base',stores:[]}]
 const located=levelLocations(layers)
 assert.deepEqual(located.map(item=>item.location.prefix),['summaries','winters'])
 const read=await inspectLevelStores(located.map(item=>item.location),{implementation:factory,keyRange:MemoryKeyRange})
 assert.deepEqual(read,[{bytes:10,entries:1},{bytes:300,entries:3}])
 const usage=new Map(located.map((item,i)=>[item.level,read[i]]))
 const saved={supported:true,total:0,rows:layers.map(({id,label})=>({id,label,bytes:0,entries:0,hasCache:false,available:true,stores:[]}))}
 const result=await withLevelStorage(saved,layers,level=>usage.has(level)?usage.get(level):level.storageUsage())
 const [snow,look,base]=result.rows
 assert.equal(snow.bytes,311);assert.equal(snow.entries,5);assert.equal(look.bytes,300);assert.equal(base.bytes,0)
 assert.deepEqual(snow.levels.map(level=>[level.name,level.shared]),[['display',false],['summaries',false],['winters',true]])
 assert.equal(result.total,311,'winters once')
 // A database that doesn't exist reads as empty, without being created.
 assert.deepEqual(await inspectLevelStores([{database:'none',store:'tiles',prefix:'p'}],{implementation:factory,keyRange:MemoryKeyRange}),[{bytes:0,entries:0}])
})
