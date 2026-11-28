import {hasCell,CHUNK_SIZE,countCompletedYears} from './annual-chunk-codec.js?v=snow-incremental-v1'
import {nativeCell,chunkKey} from './chunk-grid.js?v=snow-serial-v6'
import {snowFetchBlock} from './area-grid.js?v=snow-serial-v6'

/** Rank whole chunks at each annual checkpoint. Log scores preserve ordering
 * even when the Gaussian weight would underflow far outside the viewport. */
export class SnowCollectionQueue{
 constructor(){this.jobs=new Map();this.extent=null;this.distances=null;this.total=0;this.completed=0}
 has(key){return this.jobs.has(key)}
 setViewport(extent,distances){
  this.extent=extent?.every(Number.isFinite)&&extent[0]<extent[2]&&extent[1]<extent[3]?[...extent]:null
  this.distances=distances
 }
 addChunk(chunk){
  const key=chunkKey(chunk.cx,chunk.cy)
  if(this.jobs.has(key))return
  const block=snowFetchBlock(chunk.cx,chunk.cy)
  let pending=0
  for(let row=0;row<block.height;row++)for(let col=0;col<block.width;col++)if(!hasCell(chunk,row*CHUNK_SIZE+col))pending++
  const missing=pending?chunk.years-countCompletedYears(chunk.completedYears):0
  this.jobs.set(key,{block,pending,missing,reserved:false})
  this.total+=block.cells*chunk.years
  this.completed+=block.cells*chunk.years-pending*missing
 }
 distance(block){
  const distance=this.distances?.[block.key]
  if(Number.isFinite(distance))return distance
  if(!this.extent)return 0
  const [left,bottom,right,top]=this.extent,[west,south,east,north]=block.extent
  const sigma=Math.min(right-left,top-bottom)/2
  return (Math.hypot((west+east-left-right)/2,(south+north-bottom-top)/2)/sigma)**2
 }
 takeBlock(){
  let selected=null,best=-Infinity
  for(const job of this.jobs.values()){
   if(!job.missing||job.reserved)continue
   const score=Math.log(job.missing)-this.distance(job.block)/2
   if(!selected||score>best){selected=job;best=score}
  }
  if(!selected)return null
  selected.reserved=true
  return selected.block
 }
 completeYear(block,missing){
  const job=this.jobs.get(block.key)
  this.completed+=job.pending*(job.missing-missing)
  job.missing=missing
 }
 releaseBlock(block){this.jobs.get(block.key).reserved=false}
}

export function pendingBlockCells(block,chunk){
 const cells=[]
 for(let row=0;row<block.height;row++)for(let col=0;col<block.width;col++){
  const index=row*CHUNK_SIZE+col
  if(!hasCell(chunk,index))cells.push({...nativeCell(chunk.cx,chunk.cy,index),index,localIndex:row*block.width+col})
 }
 return cells
}
