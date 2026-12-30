import Tile from 'ol/Tile.js'
import TileState from 'ol/TileState.js'
import {listen,unlistenByKey} from 'ol/events.js'
import {releaseCanvas} from 'ol/dom.js'
import {canvasPool} from 'ol/reproj.js'
import {tileDemand} from './tile-demand.js?v=layer-demand-v2'
import {isFetching} from '../tile-slots.js?v=stored-tiles-v1'
import {CANCELLED,forgetImage,warpPassesAsync,warpTileAsync} from './warp.js?v=warp-worker-v25'

// A tile image is a canvas (pooled again) or an ImageBitmap (WebGL warp: closed).
// A bitmap or a ring canvas of the WebGPU warp has close(): a bitmap is released, a ring canvas frees its slot.
const recycle=image=>{if(!image)return;if(image.close)image.close();else if(image.getContext){releaseCanvas(image.getContext('2d'));canvasPool.push(image)}}

/** Whether the closed rectangle [x0,y0,x1,y1] meets the triangle a,b,c
 * (separating axes: the rectangle's sides, then the triangle's edges). */
export function meetsTriangle(x0,y0,x1,y1,a,b,c){
 if(Math.max(a[0],b[0],c[0])<x0||Math.min(a[0],b[0],c[0])>x1||Math.max(a[1],b[1],c[1])<y0||Math.min(a[1],b[1],c[1])>y1)return false
 const sign=(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0])
 for(const [p,q] of [[a,b],[b,c],[c,a]]){
  // The rectangle lies strictly outside the edge p→q when every corner does.
  let outside=true
  for(const [x,y] of [[x0,y0],[x1,y0],[x1,y1],[x0,y1]]){
   if(((q[0]-p[0])*(y-p[1])-(q[1]-p[1])*(x-p[0]))*sign>=0){outside=false;break}
  }
  if(outside)return false
 }
 return true
}

/**
 * A tile of a reprojected source: the loaded source images warped, in the
 * warp worker (warp.js), through lists of triangles (OpenLayers'
 * Triangulation: source and target positions) into the tile's frame, a
 * rectangle of the target grid. A tile is one or several passes, each at one
 * source zoom (the band layers: the zoom changes over the tile, a pass is the
 * part of it that wants that zoom); the passes are drawn in order into one
 * picture, those above the first through their masks (warp-mask.js). Every
 * source image is its own texture, so nothing is stitched. The planning
 * (which source zooms, which source tiles, which triangles) is
 * reprojectTile's (layers/reprojection-budget.js) and the bands' (band-layers.js).
 *
 * The tile keeps its image refreshed: a source tile that changes (a new
 * revision of its image, or a pass whose source tiles arrive late) gets the
 * tile warped again, staged and published by the source's refresh queue
 * (tile-refresh-queue.js), never torn.
 *
 * options: extent (of the target tile: its demand is the view's), and
 * - plan: the plan, or
 * - planner(signal,demand): a promise of it (or of null: the tile is empty),
 *   asked when the tile loads (the bands' plan comes from a worker).
 * plan:
 * - frame {extent,width,height}: the rectangle drawn, and its size in CSS
 *   pixels (the image is width×pixelRatio, rounded);
 * - sourceGrid and passes [{sourceZ,sources:[{tile,offset}],triangles:[{source,target}]}]:
 *   a pass warps the source tiles of level sourceZ (the offset: worlds away) through
 *   the triangles. Optional per pass: mask (see warp-mask.js: it is laid over the
 *   passes before it), wanted() (whether the tile waits for it: the first load waits
 *   for these; the others join in a refresh), demand() (how soon its pixels are
 *   needed);
 * - targetResolution, clipExtent (the source projection's extent when it wraps in x),
 *   pixelRatio, gutter, renderEdges: as the source's.
 */
// How long the first picture waits for all its source tiles. After that it is
// drawn from those that are there (stored ones, on a weak connection); the
// others join in refreshes.
export const SOURCES_MS=1000
export class WarpTile extends Tile{
 constructor(tileCoord,{plan=null,planner=null,extent},options){
  super(tileCoord,TileState.IDLE,options)
  this.targetExtent=extent;this.planner=planner;this.passes=[];this.sourceTiles=[]
  this.listenerKeys=null;this.canvas_=null;this.released_=false;this.warpRequest=null;this.planning=null
  this.dependencies=[];this.sourceVersion=0;this.preparedVersion=-1;this.publishedVersion=-1;this.failedVersion=-1;this.publishedImage=null;this.refreshQueue=null;this.refreshing=false
  // A changed source tile: its image's texture (warp.js) is stale.
  this.dependencyChanged=event=>{forgetImage(event?.target?.getImage?.());this.sourceVersion++
   if(this.state===TileState.LOADED)this.refreshQueue?.dirty(this)
   // Failed for want of sources, and one has loaded after all (failed-tiles.js tries them again).
   else if(this.state===TileState.ERROR&&event?.target?.getState?.()===TileState.LOADED){this.state=TileState.LOADING;this.reproject_()}
  }
  if(plan)this.adopt(plan)
 }
 // The plan's passes become this tile's: their source tiles are held (retained, with the pass's demand)
 // and listened to.
 adopt(plan){
  Object.assign(this,{frame:plan.frame,sourceGrid:plan.sourceGrid,targetResolution:plan.targetResolution,clipExtent:plan.clipExtent,pixelRatio_:plan.pixelRatio,gutter_:plan.gutter??0,renderEdges_:plan.renderEdges??false})
  this.passes=plan.passes;this.sourceZ_=plan.passes[0]?.sourceZ??0
  this.dependencies=[]
  for(const pass of this.passes){
   pass.holder={demand:()=>pass.demand?.()??this.demand()}
   for(const source of pass.sources){this.dependencies.push(source);source.tile.addEventListener('change',this.dependencyChanged);source.tile.retain?.(pass.holder)}
  }
  this.sourceTiles=this.dependencies.slice()
 }
 /** How soon this tile is needed: its place in the view (tile-demand.js). */
 demand(){return tileDemand(this.targetExtent)}
 // How soon the warp is needed: that of the most urgent pass.
 jobDemand(){let soonest=Infinity;for(const pass of this.passes)soonest=Math.min(soonest,pass.demand?.()??Infinity);return soonest<Infinity?soonest:this.demand()}
 attachRefreshQueue(queue){this.refreshQueue=queue;this.refreshGeneration=queue.generation}
 /** Plans (if need be), waits for the source tiles, then warps. */
 load(){
  if(this.state!==TileState.IDLE)return
  this.state=TileState.LOADING;this.changed()
  if(!this.planner){this.loadSources();return}
  // The plan first (the worker's): the tile is loading meanwhile, and releasing it drops the request if it is still queued.
  const planning=this.planning=new AbortController()
  this.planner(planning.signal,()=>this.demand()).then(plan=>{
   if(planning.signal.aborted||this.released_)return
   this.planning=null
   if(!plan||!plan.passes.length){this.state=TileState.EMPTY;this.changed();return}
   this.adopt(plan);this.loadSources()
  },error=>{
   if(planning.signal.aborted||this.released_)return
   this.planning=null;console.error('Tile not planned:',error);this.state=TileState.ERROR;this.changed()
  })
 }
 loadSources(){
  if(!this.dependencies.length){this.state=TileState.EMPTY;this.changed();return}
  // The first warp waits for the wanted passes; the others' source tiles load behind them and join in a refresh.
  let left=0,late=false;this.listenerKeys=[]
  const start=()=>{
   if(!this.listenerKeys||left>0&&!(late&&this.dependencies.some(({tile})=>tile.getState()===TileState.LOADED)))return
   this.unlisten();this.reproject_()
  }
  for(const pass of this.passes){
   const wanted=pass.wanted?.()??true
   for(const {tile} of pass.sources){
    const state=tile.getState()
    if(state===TileState.IDLE||state===TileState.LOADING){
     if(wanted){
      left++
      const key=listen(tile,'change',()=>{
       const now=tile.getState()
       if(now!==TileState.LOADED&&now!==TileState.ERROR&&now!==TileState.EMPTY)return
       unlistenByKey(key);left--;start()
      })
      this.listenerKeys.push(key)
     }
    }
   }
  }
  if(left===0)setTimeout(()=>{if(!this.released_)this.reproject_()},0)
  else this.lateTimer=setTimeout(()=>{late=this.dependencies.some(({tile})=>isFetching(tile));start()},SOURCES_MS)
  for(const {tile} of this.dependencies)if(tile.getState()===TileState.IDLE)tile.load()
 }
 unlisten(){clearTimeout(this.lateTimer);this.listenerKeys?.forEach(unlistenByKey);this.listenerKeys=null}
 getImage(){
  const image=this.publishedImage??this.canvas_
  if(image&&this.needsRefresh())this.refreshQueue?.enqueue(this)
  return image
 }
 // The loaded source images warped in the warp worker, for the first load and for a refresh (the tile is
 // then LOADED); a tile the worker cannot draw is an error. Returns whether a new image is staged, or a
 // promise of it: a first load stays LOADING until the worker answers; a refresh stages the image (the
 // queue publishes it).
 reproject_(){
  if(this.released_)return false
  const version=this.sourceVersion,refresh=this.state===TileState.LOADED,specs=[]
  const {extent,width,height}=this.frame
  for(const pass of this.passes){
   const sources=[]
   for(const {tile,offset} of pass.sources){
    if(tile?.getState()!==TileState.LOADED)continue
    const sourceExtent=this.sourceGrid.getTileCoordExtent(tile.tileCoord);sourceExtent[0]+=offset;sourceExtent[2]+=offset
    const clipExtent=this.clipExtent?.slice();if(clipExtent){clipExtent[0]+=offset;clipExtent[2]+=offset}
    sources.push({extent:sourceExtent,clipExtent,image:tile.getImage()})
   }
   if(!sources.length)continue
   const triangles=pass.triangles
   specs.push({args:[width,height,this.pixelRatio_,this.sourceGrid.getResolution(pass.sourceZ),this.sourceGrid.getExtent(),this.targetResolution,extent,{getTriangles:()=>triangles},sources,this.gutter_,this.renderEdges_,this.interpolate],mask:pass.mask??null})
  }
  if(!specs.length){
   if(refresh)throw new Error('Reprojection has no loaded source images')
   this.state=TileState.ERROR;this.changed();return false
  }
  const apply=image=>{
   const previous=this.canvas_;this.canvas_=image;this.preparedVersion=version
   if(!refresh){this.state=TileState.LOADED;this.publishedImage=image;this.publishedVersion=version;this.changed();return false}
   if(previous&&previous!==this.publishedImage)recycle(previous)
   return image!==this.publishedImage
  }
  const unwarped=()=>{
   if(refresh)throw new Error('The warp worker cannot draw this tile')
   this.state=TileState.ERROR;this.changed();return false
  }
  const options={demand:()=>this.jobDemand()}
  const queued=this.warpRequest=specs.length===1?warpTileAsync(specs[0].args,options):warpPassesAsync(specs,options)
  if(!queued)return unwarped()
  return queued.then(result=>{
   if(this.released_){if(result&&result!==CANCELLED)result.close?.();return false}
   if(result===CANCELLED)return false
   return result?apply(result):unwarped()
  })
 }
 needsRefresh(){return this.state===TileState.LOADED&&!this.refreshing&&this.sourceVersion!==this.preparedVersion&&this.sourceVersion!==this.failedVersion}
 /** Stages a new image: true or false, or a promise of it (the queue waits for it). */
 prepareRefresh(){
  if(!this.needsRefresh())return false
  const failed=error=>{this.refreshing=false;this.discardRefresh();this.state=TileState.LOADED;this.failedVersion=this.sourceVersion;throw error}
  this.refreshing=true
  try{
   const staged=this.reproject_()
   if(typeof staged?.then==='function')return staged.then(done=>{this.refreshing=false;return done},failed)
   this.refreshing=false;return staged
  }catch(error){failed(error)}
 }
 get stagedBytes(){return this.canvas_&&this.canvas_!==this.publishedImage?this.canvas_.width*this.canvas_.height*4:0}
 publishRefresh(){
  if(this.canvas_===this.publishedImage)return false
  const previous=this.publishedImage;this.publishedImage=this.canvas_;this.publishedVersion=this.preparedVersion
  recycle(previous);this.changed();return true
 }
 discardRefresh(){
  if(this.canvas_!==this.publishedImage)recycle(this.canvas_)
  this.canvas_=this.publishedImage;this.preparedVersion=this.publishedVersion
 }
 release(){
  this.released_=true;this.planning?.abort();this.planning=null;this.warpRequest?.cancel?.();this.unlisten()
  for(const pass of this.passes)for(const {tile} of pass.sources){tile.removeEventListener('change',this.dependencyChanged);tile.drop?.(pass.holder)}
  this.refreshQueue?.remove(this);this.discardRefresh();this.dependencies=[];this.sourceTiles=[];this.passes=[]
  recycle(this.canvas_);this.canvas_=null;this.publishedImage=null
  super.release()
 }
}
