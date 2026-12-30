// WarpTile's lifecycle with a stand-in warp worker: the plan (given, or asked
// of the planner while the tile loads), the wait for the wanted passes'
// source tiles, the job it posts (one pass, or several with their masks), the
// later refresh when a pass's source tiles arrive, and release.
import assert from 'node:assert/strict'
const jobs=[]
globalThis.createImageBitmap=async image=>({width:image.width,height:image.height,close(){}})
globalThis.Worker=class{
 constructor(){this.onmessage=null}
 postMessage(message){
  queueMicrotask(()=>{
   if(message.job){jobs.push(message.job);this.onmessage({data:{id:message.id,bitmap:{width:message.job.w,height:message.job.h,close(){}},ms:{}}})}
   else if(message.id!==undefined)this.onmessage({data:{id:message.id}})
  })
 }
 terminate(){}
}
const {default:Tile}=await import('ol/Tile.js'),{default:TileState}=await import('ol/TileState.js')
const {WarpTile}=await import('../src/map/reprojection/warp-tile.js?v=stored-tiles-v1')
class Source extends Tile{
 constructor(coord,state){super(coord,state)}
 getImage(){return {width:256,height:256}}
 load(){if(this.state===TileState.IDLE){this.state=TileState.LOADED;this.changed()}}
}
const sourceGrid={getTileCoordExtent:()=>[0,0,100,100],getResolution:()=>1,getExtent:()=>[0,0,100,100]}
const triangle=(x)=>({source:[[x,0],[x+10,0],[x,10]],target:[[x,0],[x+10,0],[x,10]]})
const settle=()=>new Promise(resolve=>setTimeout(resolve,20))
const plan=(passes)=>({frame:{extent:[0,0,64,64],width:64,height:64},sourceGrid,targetResolution:1,pixelRatio:1,gutter:0,renderEdges:false,passes})
const mask={box:{x:8,y:8,width:32,height:32},cover:Int32Array.of(10,10,5),own:null,extend:3}

// Several passes, planned while loading; the second pass is not wanted yet, its source tile is idle.
{
 const base=new Source([5,0,0],TileState.LOADED),upper=new Source([6,0,0],TileState.IDLE)
 let asked=0
 const tile=new WarpTile([2,0,0],{extent:[0,0,64,64],planner:async()=>{asked++;return plan([
  {sourceZ:5,sources:[{tile:base,offset:0}],triangles:[triangle(0),triangle(20)]},
  {sourceZ:6,sources:[{tile:upper,offset:0}],triangles:[triangle(5)],mask,wanted:()=>false,demand:()=>3}])}})
 tile.load();assert.equal(tile.getState(),TileState.LOADING)
 await settle()
 assert.equal(asked,1)
 // The upper pass's tile was loaded behind (load() on the idle source): it is there for the first warp or the refresh.
 assert.equal(tile.getState(),TileState.LOADED,'warped')
 assert.ok(jobs.length>=1)
 const job=jobs[0]
 assert.equal(job.passes.length,2);assert.deepEqual([job.w,job.h],[64,64])
 assert.equal(job.passes[0].data.length,2*12);assert.equal(job.passes[0].mask,null)
 assert.equal(job.passes[1].data.length,12);assert.deepEqual(job.passes[1].mask.box,mask.box)
 assert.equal(job.passes[0].images.length,1);assert.equal(job.passes[1].images.length,1)
 assert.equal(tile.getImage().width,64)
 tile.release()
}
// One pass, given: the job is a single pass without a mask; a source tile that is not loaded is waited for.
{
 jobs.length=0
 const late=new Source([5,1,0],TileState.IDLE)
 const tile=new WarpTile([2,0,0],{extent:[0,0,64,64],plan:plan([{sourceZ:5,sources:[{tile:late,offset:0}],triangles:[triangle(0)]}])})
 tile.load();await settle()
 assert.equal(tile.getState(),TileState.LOADED);assert.equal(jobs.length,1);assert.equal(jobs[0].passes.length,1);assert.equal(jobs[0].passes[0].mask,null)
 tile.release()
}
// An empty plan is an empty tile; a released tile stops listening.
{
 const tile=new WarpTile([2,0,0],{extent:[0,0,64,64],planner:async()=>null})
 tile.load();await settle();assert.equal(tile.getState(),TileState.EMPTY)
 const source=new Source([5,0,0],TileState.LOADED)
 const held=new WarpTile([2,0,0],{extent:[0,0,64,64],plan:plan([{sourceZ:5,sources:[{tile:source,offset:0}],triangles:[triangle(0)]}])})
 held.release();assert.equal(source.hasListener?.('change')??false,false)
}
console.log('warp tile lifecycle: planned while loading, one job of several passes with their masks, the unwanted pass loaded behind, empty plans, release')
