import ReprojTile from 'ol/reproj/Tile.js'
import TileState from 'ol/TileState.js'
import {releaseCanvas} from 'ol/dom.js'
import {canvasPool,render as renderReprojected} from 'ol/reproj.js'
import {tileDemand} from './tile-demand.js?v=layer-demand-v2'
import {CANCELLED,forgetImage,warpTileAsync} from './warp.js?v=warp-worker-v24'
// A tile image is a canvas (pooled again) or an ImageBitmap (WebGL warp: closed).
// A bitmap or a ring canvas of the WebGPU warp has close(): a bitmap is released, a ring canvas frees its slot.
const recycle=image=>{if(!image)return;if(image.close)image.close();else if(image.getContext){releaseCanvas(image.getContext('2d'));canvasPool.push(image)}}

// OpenLayers' canvas warp, with the browser's better resampling filter
// ('high' instead of bilinear 'low'): OpenLayers creates its canvases
// internally, so drawImage is patched during this render only.
function canvasWarp(args){
 const draw=CanvasRenderingContext2D.prototype.drawImage
 CanvasRenderingContext2D.prototype.drawImage=function(...a){this.imageSmoothingQuality='high';return draw.apply(this,a)}
 try{return renderReprojected(...args)}finally{CanvasRenderingContext2D.prototype.drawImage=draw}
}

// Whether the closed rectangle [x0,y0,x1,y1] meets the triangle a,b,c
// (separating axes: the rectangle's sides, then the triangle's edges).
function meetsTriangle(x0,y0,x1,y1,a,b,c){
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

/** Adds stale-image refreshes to OL's load-once reprojection lifecycle.
 * The private sourceTiles_/canvas_/reproject_ contract (and the fields
 * reproject_ reads) is pinned to OL 10.6.1. */
export function RefreshableReprojection(Base){
 return class extends Base{
  constructor(...args){
   super(...args)
   // OpenLayers takes every source tile in the bounding box of the triangulation's source footprint;
   // only those meeting a triangle are needed (the others are never loaded, decoded or warped).
   if(this.sourceTiles_?.length&&this.triangulation_){
    const triangles=this.triangulation_.getTriangles()
    this.sourceTiles_=this.sourceTiles_.filter(({tile,offset})=>{
     const [x0,y0,x1,y1]=this.sourceTileGrid_.getTileCoordExtent(tile.tileCoord)
     return triangles.some(({source:[a,b,c]})=>meetsTriangle(x0+offset,y0,x1+offset,y1,a,b,c))
    })
    if(!this.sourceTiles_.length)this.state=TileState.EMPTY
   }
   this.dependencies=this.sourceTiles_?.slice()??[];this.sourceVersion=0;this.preparedVersion=-1;this.publishedVersion=-1;this.failedVersion=-1;this.publishedImage=null;this.refreshQueue=null;this.refreshing=false
   // A changed source tile: its image's texture (warp.js) is stale.
   this.dependencyChanged=event=>{forgetImage(event?.target?.getImage?.());this.sourceVersion++;if(this.state===TileState.LOADED)this.refreshQueue?.dirty(this)}
   for(const {tile} of this.dependencies){tile.addEventListener('change',this.dependencyChanged);tile.retain?.(this)}
  }
  /** How soon this reprojection is needed: its band tile's demand, else its own tile's. */
  demand(){return this.owner?.demand?.()??tileDemand(this.targetTileGrid_?.getTileCoordExtent(this.wrappedTileCoord_))}
  attachRefreshQueue(queue){this.refreshQueue=queue;this.refreshGeneration=queue.generation}
  // OpenLayers' reproject_ (10.6.1), for the first load and for a refresh (the tile is then LOADED): the
  // loaded source images warped through the triangulation in the warp worker (warp.js), else with
  // OpenLayers' canvas warp. Returns whether a new image is staged, or a promise of it: a first load
  // stays LOADING until the worker answers; a refresh stages the image (the queue publishes it).
  reproject_(){
   const version=this.sourceVersion,refresh=this.state===TileState.LOADED,sources=[]
   this.sourceTiles_=this.dependencies.slice()
   for(const {tile,offset} of this.sourceTiles_){
    if(tile?.getState()!==TileState.LOADED)continue
    const extent=this.sourceTileGrid_.getTileCoordExtent(tile.tileCoord);extent[0]+=offset;extent[2]+=offset
    const clipExtent=this.clipExtent_?.slice();if(clipExtent){clipExtent[0]+=offset;clipExtent[2]+=offset}
    sources.push({extent,clipExtent,image:tile.getImage()})
   }
   this.sourceTiles_.length=0
   if(!sources.length){
    if(refresh)throw new Error('Reprojection has no loaded source images')
    this.state=TileState.ERROR;this.changed();return false
   }
   const z=this.wrappedTileCoord_[0],size=this.targetTileGrid_.getTileSize(z)
   const args=[typeof size==='number'?size:size[0],typeof size==='number'?size:size[1],this.pixelRatio_,this.sourceTileGrid_.getResolution(this.sourceZ_),this.sourceTileGrid_.getExtent(),this.targetTileGrid_.getResolution(z),this.targetTileGrid_.getTileCoordExtent(this.wrappedTileCoord_),this.triangulation_,sources,this.gutter_,this.renderEdges_,this.interpolate]
   const apply=image=>{
    const previous=this.canvas_;this.canvas_=image;this.preparedVersion=version
    if(!refresh){this.state=TileState.LOADED;this.publishedImage=image;this.publishedVersion=version;this.changed();return false}
    if(previous&&previous!==this.publishedImage)recycle(previous)
    return image!==this.publishedImage
   }
   const queued=warpTileAsync(args,{demand:()=>this.demand()});this.warpRequest=queued
   if(!queued)return apply(canvasWarp(args))
   return queued.then(result=>{
    if(this.released_){if(result&&result!==CANCELLED)result.close?.();return false}
    if(result===CANCELLED)return false
    return apply(result??canvasWarp(args))
   })
  }
  needsRefresh(){return this.state===TileState.LOADED&&!this.refreshing&&this.sourceVersion!==this.preparedVersion&&this.sourceVersion!==this.failedVersion}
  getImage(){
   const image=this.publishedImage??super.getImage()
   if(image&&this.needsRefresh())this.refreshQueue?.enqueue(this)
   return image
  }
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
  // Hands the published canvas to the caller, who then owns it: release()
  // will neither pool nor clear it. A staged refresh is discarded.
  takeImage(){
   const image=this.publishedImage??this.canvas_
   if(this.canvas_&&this.canvas_!==image)recycle(this.canvas_)
   this.canvas_=null;this.publishedImage=null;return image
  }
  release(){
   this.released_=true;this.warpRequest?.cancel?.()
   for(const {tile} of this.dependencies){tile.removeEventListener('change',this.dependencyChanged);tile.drop?.(this)}
   this.refreshQueue?.remove(this);this.discardRefresh();this.dependencies=[]
   // OpenLayers pools the canvas; a bitmap is closed here.
   if(this.canvas_?.close){this.canvas_.close();this.canvas_=null}
   super.release();this.publishedImage=null
  }
 }
}
export class RefreshableReprojTile extends RefreshableReprojection(ReprojTile){}
