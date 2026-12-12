import {TileGraph} from '../../tiles/graph.js?v=responsive-v7'

// The band plan of a target tile, as a data level (src/tiles/graph.js): the
// spans of its pixels per distortion band ([x,y,width,band,…], the pixel →
// band map), planned by the projection pair's spline in its worker
// (remote-spline.js, band-mask.js), or null where the tile has no valued
// pixel (it is then reprojected as a whole). Bands, not source zooms: what a
// band means in a source is the reprojection's (warp-tile.js), so every source
// and ratio of a tile shares one plan.
//
// A level keeps its plans in memory (LRU) and shares a request among its
// callers: asked by several tiles at once it is computed once, at the soonest
// demand of those still waiting (the request's rank), and dropped, if still
// queued, once every caller has given up.
export class BandSpans extends TileGraph(){
 constructor({memory=8192}={}){
  super()
  this.initGraph({name:'band spans',memory,broadcast:null})
  this.requests=new Map()
 }
 /** The key of a plan: the spline, the smallest layer and the canvas it is planned for. */
 static key(splineId,{extent,width,height,minArea}){
  return `${splineId}|${minArea}|${width}x${height}/${extent.map(value=>Math.round(value*1000)).join(',')}`
 }
 /** The plan if known: spans, null (no valued pixel), or undefined (not planned yet). */
 peek(key){
  const {memory}=this.graph,entry=memory.get(key)
  if(!entry)return undefined
  memory.delete(key);memory.set(key,entry);return entry.value
 }
 /**
  * The plan of `request` ({extent,width,height,steps,minArea}), planned by
  * `spline` (a RemoteSpline): a promise. demand(): how soon it is needed
  * (lower first, tile-demand.js); signal aborts this caller's interest.
  */
 plan(spline,key,request,{demand=()=>0,signal}={}){
  this.requests.set(key,{spline,request})
  return this.fetchTile(key,{signal,rank:demand})
 }
 async computeTile(key,values,{signal,rank}){
  const {spline,request}=this.requests.get(key)
  try{return await spline.spans(request,{demand:rank,signal})}
  catch(error){
   if(error?.name==='AbortError')throw error
   // A plan that failed is not planned again: the tile is reprojected as a whole.
   console.error('Band plan failed:',error);return null
  }finally{this.requests.delete(key)}
 }
}
