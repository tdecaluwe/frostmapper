// IndexedDBStore (src/tiles/stores.js) over an in-memory IndexedDB
// (helpers/memory-indexeddb.mjs): records, reopening, levels sharing one
// object store by prefix, usage, clearing, pruning; and the tile graph on it.
import assert from 'node:assert/strict'
import {IndexedDBStore,MemoryStore} from '../src/tiles/stores.js'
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
await test('putMany writes a batch with owners, counts toward pruning, and matches MemoryStore',async()=>{
 const indexed=store(memoryIndexedDB(),'computed',{maximum:3}),memory=new MemoryStore({maximum:3,now:()=>++clock})
 for(const s of [indexed,memory]){
  await s.putMany([1,2].map(i=>({key:`slope/1/0/${i}`,version:'v1',value:`png${i}`,bytes:10})),{owner:'Steepness'})
  assert.deepEqual(plain(await s.get('slope/1/0/2')),{version:'v1',value:'png2',bytes:10})
  assert.ok('Steepness' in (await s.get('slope/1/0/1')).owners)
  // A second owner joins an existing record.
  await s.putMany([{key:'slope/1/0/1',version:'v1',value:'png1',bytes:10}],{owner:'Other'})
  assert.deepEqual(Object.keys((await s.get('slope/1/0/1')).owners).sort(),['Other','Steepness'])
  // Over an owner's limit (the store's maximum without a policy): pruning,
  // every 32 writes, keeps that owner's most recent ones.
  await s.putMany(Array.from({length:40},(_,i)=>({key:`sun/2/0/${i}`,version:'v1',value:'x',bytes:1})),{owner:'Sun'})
  const usage=await s.usage()
  assert.equal(usage.owners.Sun.entries,3);assert.equal(usage.owners.Steepness.entries,2);assert.equal(usage.entries,5)
  // (A batch shares one time: which of its records stay is not defined.)
 }
})
console.log(JSON.stringify({passed:tests},null,1))
