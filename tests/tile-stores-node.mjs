// IndexedDBStore (src/tiles/stores.js) over an in-memory IndexedDB
// (helpers/memory-indexeddb.mjs): records, reopening, levels sharing one
// object store by prefix, usage, clearing, pruning, the meta store (pruning and
// usage never read values) and the upgrade from version 1; and the tile graph on it.
import assert from 'node:assert/strict'
import {IndexedDBStore,MemoryStore,metaStoreName} from '../src/tiles/stores.js'
import {TileGraph} from '../src/tiles/graph.js'
import {memoryIndexedDB,MemoryKeyRange} from './helpers/memory-indexeddb.mjs'

let clock=0
const store=(factory,prefix,options={})=>new IndexedDBStore({database:'tiles-test',prefix,implementation:factory,keyRange:MemoryKeyRange,now:()=>++clock,...options})
// Records and usage without the ownership details (tested separately).
const plain=record=>record&&{version:record.version,value:record.value,bytes:record.bytes}
const total=usage=>usage&&{bytes:usage.bytes,entries:usage.entries}
const tests=[]
async function test(name,fn){await fn();tests.push(name)}

await test('the fake behaves like IndexedDB where the store relies on it',async()=>{
 const factory=memoryIndexedDB(),db=await new Promise(resolve=>{const request=factory.open('x',1);request.onupgradeneeded=()=>request.result.createObjectStore('s',{keyPath:'id'});request.onsuccess=()=>resolve(request.result)})
 // Read-only transactions refuse writes; values are copies; transactions complete after their requests.
 assert.throws(()=>db.transaction('s','readonly').objectStore('s').put({id:'a'}),{name:'ReadOnlyError'})
 const value={id:'a',list:[1]},order=[]
 await new Promise(resolve=>{const tx=db.transaction('s','readwrite');tx.objectStore('s').put(value).onsuccess=()=>order.push('put');tx.oncomplete=()=>{order.push('complete');resolve()}})
 value.list.push(2)
 const read=await new Promise(resolve=>{const request=db.transaction('s').objectStore('s').get('a');request.onsuccess=()=>resolve(request.result)})
 assert.deepEqual(order,['put','complete']);assert.deepEqual(read.list,[1])
 assert.throws(()=>db.transaction('missing'),{name:'NotFoundError'})
})
await test('records are written, read back, replaced and deleted',async()=>{
 const levels=store(memoryIndexedDB(),'summary')
 assert.equal(await levels.get('a'),undefined)
 const value=new Float32Array([1,2,3])
 await levels.put('a',{version:'v1',value,bytes:12})
 const record=await levels.get('a')
 assert.deepEqual(plain(record),{version:'v1',value,bytes:12});assert.notEqual(record.value,value)
 await levels.put('a',{version:'v2',value:'x',bytes:2});assert.equal((await levels.get('a')).version,'v2')
 await levels.delete('a');assert.equal(await levels.get('a'),undefined)
})
await test('batched reads share a transaction and preserve order around writes',async()=>{
 const level=store(memoryIndexedDB(),'batch-reads',{batchReads:true})
 for(let i=0;i<8;i++)await level.put(`tile-${i}`,{version:'original',value:i})
 const transaction=level.transaction.bind(level)
 let reads=0
 level.transaction=(mode,body)=>{
  if(mode==='readonly')reads++
  return transaction(mode,body)
 }
 const results=await Promise.all(Array.from({length:8},(_,i)=>level.get(`tile-${i}`)))
 assert.deepEqual(results.map(record=>record.value),[0,1,2,3,4,5,6,7])
 assert.equal(reads,1)
 const original=level.get('tile-0')
 const replace=level.put('tile-0',{version:'updated',value:42})
 const updated=level.get('tile-0')
 assert.equal((await original).value,0)
 await replace
 assert.equal((await updated).value,42)
 const missing=level.get('tile-5')
 const remove=level.delete('tile-5')
 assert.equal((await missing).value,5)
 await remove
 assert.equal(await level.get('tile-5'),undefined)
})
await test('an aborted multi-read transaction can recover individual records',async()=>{
 const level=store(memoryIndexedDB(),'retry-batch',{batchReads:true})
 await level.put('a',{version:'fresh',value:27})
 await level.put('b',{version:'fresh',value:31})
 const transaction=level.transaction.bind(level)
 let fail=true
 level.transaction=(mode,body)=>{
  if(mode==='readonly'&&fail){fail=false;return Promise.reject(Error('aborted batch'))}
  return transaction(mode,body)
 }
 const records=await Promise.all([level.get('a'),level.get('b')])
 assert.deepEqual(records.map(record=>record.value),[27,31])
})
await test('a failed batch read does not prevent a later write',async()=>{
 const level=store(memoryIndexedDB(),'failed-batch',{batchReads:true})
 const transaction=level.transaction.bind(level)
 level.transaction=(mode,body)=>mode==='readonly'?Promise.reject(Error('failed read')):transaction(mode,body)
 const result=assert.rejects(level.get('key'),/failed read/)
 await level.put('key',{version:'fresh',value:27})
 await result
 level.transaction=transaction
 assert.equal((await level.get('key')).value,27)
})
await test('a new store on the same database sees earlier records (a new session)',async()=>{
 const factory=memoryIndexedDB()
 await store(factory,'years').put('3/2020',{version:'v',value:[1,2],bytes:16})
 assert.deepEqual(plain(await store(factory,'years').get('3/2020')),{version:'v',value:[1,2],bytes:16})
 // A different database is separate.
 assert.equal(await store(factory,'years',{database:'other'}).get('3/2020'),undefined)
})
await test('levels in one object store are kept apart by prefix',async()=>{
 const factory=memoryIndexedDB(),years=store(factory,'years'),summary=store(factory,'summary'),similar=store(factory,'years-old')
 for(let i=0;i<3;i++)await years.put(`${i}`,{version:'v',value:null,bytes:10})
 await summary.put('0',{version:'s',value:null,bytes:100});await similar.put('0',{version:'o',value:null,bytes:1000})
 assert.deepEqual(total(await years.usage()),{bytes:30,entries:3})
 assert.deepEqual(total(await summary.usage()),{bytes:100,entries:1})
 assert.equal((await summary.get('0')).version,'s');assert.equal((await years.get('0')).version,'v')
 await years.clear()
 assert.deepEqual(total(await years.usage()),{bytes:0,entries:0})
 assert.deepEqual(total(await summary.usage()),{bytes:100,entries:1});assert.deepEqual(total(await similar.usage()),{bytes:1000,entries:1})
})
await test('a level beyond its maximum drops its least recently written records',async()=>{
 const factory=memoryIndexedDB(),levels=store(factory,'display',{maximum:20}),other=store(factory,'other')
 await other.put('keep',{version:'v',value:null,bytes:1})
 for(let i=0;i<31;i++)await levels.put(`${i}`,{version:'v',value:null,bytes:1})
 // Pruning is batched: nothing is dropped before the 32nd write.
 assert.equal((await levels.usage()).entries,31)
 await levels.put('0',{version:'v2',value:null,bytes:1})
 const left=(await Promise.all(Array.from({length:31},async(_,i)=>(await levels.get(`${i}`))?i:null))).filter(i=>i!==null)
 // Tile 0 was rewritten last, so 1..11 (the oldest writes) went.
 assert.deepEqual(left,[0,...Array.from({length:19},(_,i)=>i+12)])
 assert.equal((await other.usage()).entries,1)
})
await test('without IndexedDB the store holds nothing and reports nothing',async()=>{
 const none=store(null,'x');await none.put('a',{version:'v',value:1,bytes:1})
 assert.equal(await none.get('a'),undefined);assert.equal(await none.usage(),undefined)
})
await test('the tile graph reuses IndexedDB records across sessions and recomputes after a change',async()=>{
 class Root extends TileGraph(){constructor(s){super();this.initGraph({name:'root',store:s})}}
 class Sum extends TileGraph(){
  constructor(root,s){super();this.root=root;this.computed=0;this.initGraph({name:'sum',store:s,inputLevels:[root]})}
  tileInputs(key){return [0,1,2].map(i=>({level:this.root,key:`${key}/${i}`}))}
  computeTile(key,values){this.computed++;return values.reduce((a,b)=>a+b,0)}
  dependentTiles(level,keys){return [...new Set(keys.map(key=>key.split('/')[0]))]}
 }
 const factory=memoryIndexedDB(),session=()=>{const root=new Root(store(factory,'root'));return {root,sum:new Sum(root,store(factory,'sum'))}}
 const first=session();for(let i=0;i<3;i++)await first.root.putTile(`a/${i}`,i+1)
 assert.equal(await first.sum.fetchTile('a'),6)
 const second=session();assert.equal(await second.sum.fetchTile('a'),6);assert.equal(second.sum.computed,0)
 await second.root.putTile('a/1',10)
 const third=session();assert.equal(await third.sum.fetchTile('a'),14);assert.equal(third.sum.computed,1)
})
await test('pruning, usage and ownership read only the meta store, never the values',async()=>{
 const factory=memoryIndexedDB(),levels=store(factory,'big',{maximum:20})
 for(let i=0;i<20;i++)await levels.put(`${i}`,{version:'v',value:new Uint8Array(1000),bytes:1000},{owner:'offline:x'})
 // Count every value-store cursor step from here on: there must be none.
 const db=factory.databases.get('tiles-test'),values=db.stores.get('tiles'),meta=db.stores.get(metaStoreName('tiles'))
 assert.ok(meta,'meta store exists');let read=0
 const records=values.records;values.records=new Proxy(records,{get(target,name){const value=Reflect.get(target,name,target);if(name==='get')return key=>{read++;return value.call(target,key)};return typeof value==='function'?value.bind(target):value}})
 for(let i=20;i<32;i++)await levels.put(`${i}`,{version:'v',value:null,bytes:1},{owner:'offline:x'}) // the 32nd write prunes the 12 oldest
 assert.equal(read,0,'prune read no values')
 assert.equal((await levels.usage()).entries,20);assert.equal(read,0,'usage read no values')
 assert.equal((await levels.owned('offline:x')).length,20);assert.equal(read,0,'owned read no values')
 values.records=records
 // What pruning dropped is gone from both stores.
 assert.equal(values.records.size,meta.records.size)
 assert.equal(await levels.get('0'),undefined);assert.equal((await levels.get('31'))?.bytes,1)
})
await test('a version 1 database is upgraded: every record gets its meta record, owners kept',async()=>{
 const factory=memoryIndexedDB()
 // Version 1 layout: one store, owners inside the records.
 await new Promise(resolve=>{const request=factory.open('tiles-test',1);request.onupgradeneeded=()=>request.result.createObjectStore('tiles',{keyPath:'id'});request.onsuccess=()=>{
  const tx=request.result.transaction('tiles','readwrite'),s=tx.objectStore('tiles')
  s.put({id:'old/a',version:'v1',value:new Uint8Array(4),bytes:4,owners:{'offline:x':5}})
  s.put({id:'old/b',version:'v1',value:[1],bytes:8}) // no owners: anonymous
  s.put({id:'other/c',version:'v1',value:null,bytes:2,cost:3,owners:{y:1}})
  tx.oncomplete=resolve}})
 const old=store(factory,'old'),other=store(factory,'other')
 assert.deepEqual(plain(await old.get('a')),{version:'v1',value:new Uint8Array(4),bytes:4})
 assert.deepEqual((await old.get('a')).owners,{'offline:x':5})
 assert.deepEqual(await old.owned('offline:x'),[{key:'a',bytes:4}])
 assert.deepEqual(total(await old.usage()),{bytes:12,entries:2});assert.deepEqual(total(await other.usage()),{bytes:2,entries:1})
 assert.deepEqual(Object.keys((await old.usage()).owners).sort(),['','x']) // families: offline:x counts as x
 // Releasing the only owner deletes the record from both stores.
 assert.equal(await old.release('a','offline:x'),true);assert.equal(await old.get('a'),undefined)
 const db=factory.databases.get('tiles-test');assert.equal(db.stores.get('tiles').records.has('old/a'),false);assert.equal(db.stores.get(metaStoreName('tiles')).records.has('old/a'),false)
 assert.equal(db.version,2)
})
await test('clearing an owner removes records without other owners from both stores',async()=>{
 const factory=memoryIndexedDB(),levels=store(factory,'claims')
 await levels.put('a',{version:'v',value:1,bytes:1},{owner:'p'});await levels.put('b',{version:'v',value:2,bytes:1},{owner:['p','q']})
 assert.deepEqual(await levels.clearOwner('p'),['a'])
 assert.equal(await levels.get('a'),undefined);assert.deepEqual((await levels.get('b')).owners.q!==undefined,true)
 const db=factory.databases.get('tiles-test');assert.equal(db.stores.get('tiles').records.size,1);assert.equal(db.stores.get(metaStoreName('tiles')).records.size,1)
})
console.log(JSON.stringify({passed:tests},null,1))
