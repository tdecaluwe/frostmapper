// Tile ownership (src/tiles/stores.js, graph.js): records remember which
// owners used them; derived tiles pass their owner to their inputs; each
// owner prunes by its own policy and clears its own claim; a record goes only
// when no owner is left. For the memory and the IndexedDB store.
import assert from 'node:assert/strict'
import {MemoryStore,IndexedDBStore} from '../src/tiles/stores.js'
import {TileGraph} from '../src/tiles/graph.js'
import {memoryIndexedDB,MemoryKeyRange} from './helpers/memory-indexeddb.mjs'

const tests=[]
async function test(name,fn){await fn();tests.push(name)}
let clock=0
const now=()=>++clock
const kinds={
 memory:(maximum)=>new MemoryStore({maximum,now}),
 indexeddb:(()=>{const factory=memoryIndexedDB();let n=0;return maximum=>new IndexedDBStore({database:'owners',prefix:`p${++n}`,maximum,implementation:factory,keyRange:MemoryKeyRange,now})})(),
}
class Root extends TileGraph(){
 constructor(store){super();this.computed=0;this.initGraph({name:'root',store,broadcast:null})}
 computeTile(key){this.computed++;return Number(key)}
}
class Double extends TileGraph(){
 constructor(root,store){super();this.root=root;this.computed=0;this.initGraph({name:'double',store,inputLevels:[root],broadcast:null})}
 tileInputs(key){return [{level:this.root,key}]}
 computeTile(key,[value]){this.computed++;return 2*value}
 dependentTiles(level,keys){return keys}
}
const owners=async(store,key)=>Object.keys((await store.get(key))?.owners??{}).sort()

for(const [kind,make] of Object.entries(kinds)){
 await test(`${kind}: records remember every owner that used them; derived tiles pass theirs on`,async()=>{
  const store=make(),root=new Root(store),derived=new Double(root,make())
  await root.fetchTile('1',{owner:'steepness'})
  await root.fetchTile('1',{owner:'winter-sun'})
  await derived.fetchTile('2',{owner:'snow'})
  await store.flush()
  assert.deepEqual(await owners(store,'1'),['steepness','winter-sun'])
  assert.deepEqual(await owners(store,'2'),['snow'],'the input of a derived tile is owned by its owner')
  assert.deepEqual(await owners(derived.graph.store,'2'),['snow'])
  // Without an owner: anonymous.
  await root.putTile('3',3);assert.deepEqual(await owners(store,'3'),[''])
 })
 await test(`${kind}: each owner prunes by its own policy; a record goes when no owner is left`,async()=>{
  const store=make(),root=new Root(store)
  root.setPolicy('winter-sun',{maximum:2});root.setPolicy('offline',{maximum:Infinity})
  for(const key of ['1','2','3','4'])await root.fetchTile(key,{owner:'winter-sun'})
  await root.fetchTile('1',{owner:'offline'})
  await store.flush();await store.prune()
  // Winter sun keeps its two most recent; tile 1 stays for the offline owner.
  assert.deepEqual(await owners(store,'1'),['offline'])
  assert.equal(await store.get('2'),undefined)
  assert.deepEqual(await owners(store,'3'),['winter-sun']);assert.deepEqual(await owners(store,'4'),['winter-sun'])
 })
 await test(`${kind}: clearing an owner deletes only what nobody else owns, and derived tiles follow`,async()=>{
  const store=make(),root=new Root(store),derived=new Double(root,make())
  for(const key of ['1','2'])await root.fetchTile(key,{owner:'steepness'})
  await root.fetchTile('2',{owner:'routing'})
  assert.equal(await derived.fetchTile('1',{owner:'steepness'}),2)
  const changed=[];derived.onTilesChanged(keys=>changed.push(...keys))
  assert.deepEqual(await root.clearOwner('steepness'),['1'])
  assert.equal(await store.get('1'),undefined);assert.deepEqual(await owners(store,'2'),['routing'])
  assert.deepEqual(changed,['1'],'derived tiles of deleted ones change')
  assert.deepEqual(await derived.clearOwner('steepness'),['1'])
  // Asked for again: computed again.
  const before=root.computed;assert.equal(await derived.fetchTile('1',{owner:'steepness'}),2);assert.equal(root.computed,before+1)
 })
 await test(`${kind}: usage by owner; shared records count for each owner, once in total`,async()=>{
  const store=make(),root=new Root(store)
  await root.fetchTile('1',{owner:'a'});await root.fetchTile('2',{owner:'a'});await root.fetchTile('2',{owner:'b'})
  const usage=await root.storageUsage()
  assert.equal(usage.entries,2);assert.deepEqual(Object.keys(usage.owners).sort(),['a','b'])
  assert.equal(usage.owners.a.entries,2);assert.equal(usage.owners.b.entries,1)
  assert.equal(usage.bytes,usage.owners.a.bytes)
 })
}
await test('batched uses are written by the timer, without an explicit flush',async()=>{
 for(const store of [new MemoryStore({touchMs:10}),new IndexedDBStore({database:'timer',prefix:'p',touchMs:10,implementation:memoryIndexedDB(),keyRange:MemoryKeyRange})]){
  await store.put('k',{version:'v',value:1,bytes:1},{owner:'a'})
  store.touch('k','b');await new Promise(resolve=>setTimeout(resolve,40))
  assert.deepEqual(Object.keys((await store.get('k')).owners).sort(),['a','b'])
 }
})
console.log(JSON.stringify({passed:tests},null,1))
