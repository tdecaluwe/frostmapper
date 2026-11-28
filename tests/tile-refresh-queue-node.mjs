import test from 'node:test'
import assert from 'node:assert/strict'
import {TileRefreshQueue} from '../src/map/reprojection/tile-refresh-queue.js'
function fixture(options={}){
 let time=0,updates=0;const tasks=new Map();let next=0
 const queue=new TileRefreshQueue({budgetMs:4,now:()=>time,schedule:fn=>{tasks.set(++next,fn);return next},cancel:id=>tasks.delete(id),onUpdate:()=>updates++,...options})
 const run=()=>{const [id,fn]=tasks.entries().next().value;tasks.delete(id);fn()}
 const tile=()=>({refreshGeneration:queue.generation,version:1,prepared:0,published:0,stagedBytes:16,needsRefresh(){return this.version!==this.prepared},prepareRefresh(){time+=5;this.prepared=this.version;return true},publishRefresh(){this.published=this.prepared;return true},discardRefresh(){this.prepared=this.published}})
 return {queue,tasks,run,tile,get updates(){return updates}}
}
test('yields between expensive tiles and stages a complete batch',()=>{
 const f=fixture(),a=f.tile(),b=f.tile();f.queue.enqueue(a);f.queue.enqueue(b)
 assert.equal(a.prepared,0);f.run();assert.equal(a.prepared,1);assert.equal(a.published,0);assert.equal(b.prepared,0)
 f.run();assert.equal(a.published,1);assert.equal(b.published,1);assert.equal(f.updates,1)
})
test('staging budget publishes bounded groups',()=>{
 const f=fixture({maximumStagedBytes:16}),a=f.tile(),b=f.tile();f.queue.enqueue(a);f.queue.enqueue(b);f.run()
 assert.equal(a.published,1);assert.equal(b.published,0);assert.equal(f.queue.stagedBytes(),0)
})
test('pause discards staged images and cancels work; resume can retry',()=>{
 const f=fixture(),a=f.tile(),b=f.tile();f.queue.enqueue(a);f.queue.enqueue(b);f.run();f.queue.setPaused(true)
 assert.equal(a.prepared,0);assert.equal(f.tasks.size,0);assert.equal(f.queue.prepared.size,0)
 f.queue.enqueue(a);assert.equal(f.tasks.size,0);f.queue.setPaused(false);f.queue.enqueue(a);f.run();assert.equal(a.published,1)
})
test('reset rejects tiles from an obsolete source configuration',()=>{
 const f=fixture(),a=f.tile();f.queue.enqueue(a);f.queue.reset();f.queue.enqueue(a);assert.equal(f.tasks.size,0)
 const b=f.tile();f.queue.enqueue(b);f.run();assert.equal(b.published,1)
})
test('source changes during a batch rebuild before publication',()=>{
 const f=fixture(),a=f.tile(),b=f.tile();f.queue.enqueue(a);f.queue.enqueue(b);f.run();a.version=2;f.run()
 assert.equal(a.published,0);f.run();assert.equal(a.published,2)
})
test('released tiles discard their staged image and queued job',()=>{
 const f=fixture(),a=f.tile(),b=f.tile();f.queue.enqueue(a);f.queue.enqueue(b);f.run();f.queue.remove(a)
 assert.equal(a.prepared,0);f.run();assert.equal(a.published,0);assert.equal(b.published,1)
})
test('failure reports once without blocking other tiles',()=>{
 const errors=[],f=fixture({onError:e=>errors.push(e)}),a=f.tile(),b=f.tile();a.prepareRefresh=()=>{a.prepared=a.version;throw Error('failed')}
 f.queue.enqueue(a);f.queue.enqueue(b);while(f.tasks.size)f.run();assert.equal(errors.length,1);assert.equal(b.published,1)
})
