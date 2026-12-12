import Tile from 'ol/Tile.js'
import TileState from 'ol/TileState.js'
import {listen,unlistenByKey} from 'ol/events.js'
import {releaseCanvas} from 'ol/dom.js'
import {canvasPool} from 'ol/reproj.js'
import {tileDemand} from './tile-demand.js?v=layer-demand-v2'
import {CANCELLED,forgetImage,warpTileAsync} from './warp.js?v=warp-worker-v24'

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
 * warp worker (warp.js), through a list of triangles (OpenLayers'
 * Triangulation: source and target positions) into the tile's frame, a
 * rectangle of the target grid (the whole tile, or a box of it: the band
 * layers). One tile, one pass; every source image is its own texture, so
 * nothing is stitched. The planning (which source zoom, which source tiles,
 * which triangles) is reprojectTile's (layers/reprojection-budget.js).
 *
 * The tile keeps its image refreshed: a source tile that changes (a new
 * revision of its image) gets the tile warped again, staged and published by
 * the source's refresh queue (tile-refresh-queue.js), never torn.
 *
 * plan:
 * - frame {extent,width,height}: the rectangle drawn, and its size in CSS
 *   pixels (the image is width×pixelRatio, rounded);
 * - triangles: [{source,target}], the ones to warp;
 * - sources: [{tile,offset}], the source tiles under them (the offset: worlds away);
 * - sourceGrid, sourceZ: the grid and level of those tiles;
 * - targetResolution, targetExtent: of the target tile the frame is in (the demand is its);
 * - clipExtent: the source projection's extent when it wraps in x;
 * - pixelRatio, gutter, renderEdges: as the source's.
 */
export class WarpTile extends Tile{
 constructor(tileCoord,plan,options){
  super(tileCoord,TileState.IDLE,options)
  Object.assign(this,{frame:plan.frame,triangles:plan.triangles,sourceGrid:plan.sourceGrid,sourceZ_:plan.sourceZ,targetResolution:plan.targetResolution,targetExtent:plan.targetExtent,clipExtent:plan.clipExtent,pixelRatio_:plan.pixelRatio,gutter_:plan.gutter??0,renderEdges_:plan.renderEdges??false})
  this.sourceTiles=plan.sources.slice()
  this.listenerKeys=null;this.canvas_=null;this.released_=false;this.warpRequest=null
  this.dependencies=this.sourceTiles.slice();this.sourceVersion=0;this.preparedVersion=-1;this.publishedVersion=-1;this.failedVersion=-1;this.publishedImage=null;this.refreshQueue=null;this.refreshing=false
  // A changed source tile: its image's texture (warp.js) is stale.
  this.dependencyChanged=event=>{forgetImage(event?.target?.getImage?.());this.sourceVersion++;if(this.state===TileState.LOADED)this.refreshQueue?.dirty(this)}
  for(const {tile} of this.dependencies){tile.addEventListener('change',this.dependencyChanged);tile.retain?.(this)}
 }
 /** How soon this tile is needed: its band tile's demand, else its own tile's. */
 demand(){return this.owner?.demand?.()??tileDemand(this.targetExtent)}
 attachRefreshQueue(queue){this.refreshQueue=queue;this.refreshGeneration=queue.generation}
 /** Waits for the source tiles, then warps. */
 load(){
  if(this.state!==TileState.IDLE)return
  this.state=TileState.LOADING;this.changed()
  let left=0;this.listenerKeys=[]
  for(const {tile} of this.sourceTiles){
   const state=tile.getState()
   if(state!==TileState.IDLE&&state!==TileState.LOADING)continue
   left++
   const key=listen(tile,'change',()=>{
    const now=tile.getState()
    if(now!==TileState.LOADED&&now!==TileState.ERROR&&now!==TileState.EMPTY)return
    unlistenByKey(key);if(--left===0){this.unlisten();this.reproject_()}
   })
   this.listenerKeys.push(key)
  }
  if(left===0)setTimeout(()=>{if(!this.released_)this.reproject_()},0)
  else for(const {tile} of this.sourceTiles)if(tile.getState()===TileState.IDLE)tile.load()
 }
 unlisten(){this.listenerKeys?.forEach(unlistenByKey);this.listenerKeys=null}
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
  const version=this.sourceVersion,refresh=this.state===TileState.LOADED,sources=[]
  for(const {tile,offset} of this.dependencies){
   if(tile?.getState()!==TileState.LOADED)continue
   const extent=this.sourceGrid.getTileCoordExtent(tile.tileCoord);extent[0]+=offset;extent[2]+=offset
   const clipExtent=this.clipExtent?.slice();if(clipExtent){clipExtent[0]+=offset;clipExtent[2]+=offset}
   sources.push({extent,clipExtent,image:tile.getImage()})
  }
  if(!sources.length){
   if(refresh)throw new Error('Reprojection has no loaded source images')
   this.state=TileState.ERROR;this.changed();return false
  }
  const {extent,width,height}=this.frame,triangles=this.triangles
  const args=[width,height,this.pixelRatio_,this.sourceGrid.getResolution(this.sourceZ_),this.sourceGrid.getExtent(),this.targetResolution,extent,{getTriangles:()=>triangles},sources,this.gutter_,this.renderEdges_,this.interpolate]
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
  const queued=warpTileAsync(args,{demand:()=>this.demand()});this.warpRequest=queued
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
 // Hands the published image to the caller, who then owns it: release()
 // will not close it. A staged refresh is discarded.
 takeImage(){
  const image=this.publishedImage??this.canvas_
  if(this.canvas_&&this.canvas_!==image)recycle(this.canvas_)
  this.canvas_=null;this.publishedImage=null;return image
 }
 release(){
  this.released_=true;this.warpRequest?.cancel?.();this.unlisten()
  for(const {tile} of this.dependencies){tile.removeEventListener('change',this.dependencyChanged);tile.drop?.(this)}
  this.refreshQueue?.remove(this);this.discardRefresh();this.dependencies=[];this.sourceTiles=[]
  recycle(this.canvas_);this.canvas_=null;this.publishedImage=null
  super.release()
 }
}
