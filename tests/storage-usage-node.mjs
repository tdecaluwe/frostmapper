import test from 'node:test'
import assert from 'node:assert/strict'
import {savedDataBytes,formatStorageBytes,inspectLayerStorage} from '../src/map/storage/usage.js'
import {layerStorageDefinitions} from '../src/map/storage/layers.js'
test('saved data counts compressed buffers, typed-array views, blobs and UTF-8 legacy values',()=>{
 assert.equal(savedDataBytes({id:'not part of payload',payload:{format:'deflate',data:new ArrayBuffer(4096)}}),4096)
 assert.equal(savedDataBytes({payload:{data:new Uint8Array(new ArrayBuffer(100),10,20)}}),20)
 assert.equal(savedDataBytes({payload:{data:new Blob(['snow'])}}),4)
 assert.equal(savedDataBytes({value:'ø'}),4)
 assert.equal(savedDataBytes({value:{spline:{vxy:new Float64Array(8)}},bytes:64}),64) // a record that states its size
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
test('tile levels: rows count what each layer owns, the total every tile once; clearing keeps what others own',async()=>{
 const {IndexedDBStore,MemoryStore,ANONYMOUS}=await import('../src/tiles/stores.js')
 const {TileGraph}=await import('../src/tiles/graph.js')
 const {inspectLevelStores}=await import('../src/map/storage/usage.js')
 const {levelLocations,withLevelStorage,clearLayerStorage}=await import('../src/map/storage/level-usage.js')
 const {memoryIndexedDB,MemoryKeyRange}=await import('./helpers/memory-indexeddb.mjs')
 const factory=memoryIndexedDB(),store=prefix=>new IndexedDBStore({database:'levels',prefix,implementation:factory,keyRange:MemoryKeyRange})
 class Level extends TileGraph(){constructor(name,store,inputs=[]){super();this.initGraph({name,store,inputLevels:inputs,broadcast:null})}}
 // Winters feed the snow display and an inspection layer; a memory-only display.
 const winters=new Level('winters',store('winters')),summaries=new Level('summaries',store('summaries'),[winters])
 const display=new Level('display',new MemoryStore(),[summaries]),inspect=new Level('inspect',null,[winters]),legacy=new Level('legacy',store('legacy'))
 for(let i=0;i<3;i++)await winters.graph.store.put(`w${i}`,{version:'v',value:null,bytes:100},{owner:'snow'})
 await winters.graph.store.put('w0',{version:'v',value:null,bytes:100},{owner:'look'})
 await summaries.graph.store.put('s',{version:'v',value:null,bytes:10},{owner:'snow'})
 await display.graph.store.put('d',{version:'v',value:null,bytes:1},{owner:'snow'})
 // Stored before owners were recorded, in a level only snow reaches.
 await legacy.graph.store.put('old',{version:'v',value:null,bytes:7})
 const layers=[{id:'snow',label:'Snow',stores:[],levels:[display,legacy]},{id:'look',label:'Look',stores:[],levels:[inspect]},{id:'base',label:'Base',stores:[]}]
 const read=async()=>{
  const located=levelLocations(layers),usage=await inspectLevelStores(located.map(item=>item.location),{implementation:factory,keyRange:MemoryKeyRange}),byLevel=new Map(located.map((item,i)=>[item.level,usage[i]]))
  const saved={supported:true,total:0,rows:layers.map(({id,label})=>({id,label,bytes:0,entries:0,hasCache:false,available:true,stores:[]}))}
  return withLevelStorage(saved,layers,level=>byLevel.has(level)?byLevel.get(level):level.storageUsage())
 }
 let result=await read(),[snow,look,base]=result.rows
 assert.equal(snow.bytes,1+10+300+7);assert.equal(look.bytes,100,'look owns one winter');assert.equal(base.bytes,0)
 assert.deepEqual(snow.levels.map(level=>[level.name,level.bytes,level.shared]),[['display',1,false],['summaries',10,false],['winters',300,true],['legacy',7,false]])
 assert.equal(result.total,318,'every tile once')
 // Clearing Look: the winter snow also owns stays.
 await clearLayerStorage(layers[1],layers)
 assert.equal((await winters.graph.store.usage()).entries,3)
 // Clearing Snow: everything only it owns goes, including the legacy tiles.
 await clearLayerStorage(layers[0],layers)
 result=await read();[snow,look]=result.rows
 assert.equal(snow.bytes,0);assert.equal(result.total,0)
 assert.equal(await winters.graph.store.get('w0'),undefined)
})
