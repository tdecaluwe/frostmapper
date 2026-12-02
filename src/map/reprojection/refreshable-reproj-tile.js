import ReprojTile from 'ol/reproj/Tile.js'
import TileState from 'ol/TileState.js'
import {releaseCanvas} from 'ol/dom.js'
import {canvasPool} from 'ol/reproj.js'
import {tileDemand} from './tile-demand.js?v=responsive-v3'
const recycle=canvas=>{if(canvas){releaseCanvas(canvas.getContext('2d'));canvasPool.push(canvas)}}

/** Adds stale-image refreshes to OL's load-once reprojection lifecycle.
 * The private sourceTiles_/canvas_/reproject_ contract is pinned to OL 10.6.1. */
export function RefreshableReprojection(Base){
 return class extends Base{
  constructor(...args){
   super(...args)
   this.dependencies=this.sourceTiles_?.slice()??[];this.sourceVersion=0;this.preparedVersion=-1;this.publishedVersion=-1;this.failedVersion=-1;this.publishedImage=null;this.refreshQueue=null
   this.dependencyChanged=()=>{this.sourceVersion++;if(this.state===TileState.LOADED)this.refreshQueue?.dirty(this)}
   for(const {tile} of this.dependencies){tile.addEventListener('change',this.dependencyChanged);tile.retain?.(this)}
  }
  /** How soon this reprojection is needed: its band tile's demand, else its own tile's. */
  demand(){return this.owner?.demand?.()??tileDemand(this.targetTileGrid_?.getTileCoordExtent(this.wrappedTileCoord_))}
  attachRefreshQueue(queue){this.refreshQueue=queue;this.refreshGeneration=queue.generation}
  reproject_(){
   const previous=this.canvas_,version=this.sourceVersion
   this.sourceTiles_=this.dependencies.slice()
   // OpenLayers creates its canvases internally: ask for the browser's better
   // resampling filter ('high' instead of bilinear 'low') during this render only.
   // reproject_ announces the result (changed()) before it returns: listeners
   // that draw (band tiles composite) must not run under the patch, so the
   // announcement waits until it is removed.
   const draw=CanvasRenderingContext2D.prototype.drawImage
   CanvasRenderingContext2D.prototype.drawImage=function(...args){this.imageSmoothingQuality='high';return draw.apply(this,args)}
   let announce=false;this.changed=()=>{announce=true}
   try{super.reproject_()}finally{CanvasRenderingContext2D.prototype.drawImage=draw;delete this.changed;if(announce)this.changed()}
   if(this.state===TileState.LOADED){
    this.preparedVersion=version
    if(!this.publishedImage){this.publishedImage=this.canvas_;this.publishedVersion=version}
    if(previous&&previous!==this.publishedImage&&previous!==this.canvas_)recycle(previous)
   }
  }
  needsRefresh(){return this.state===TileState.LOADED&&this.sourceVersion!==this.preparedVersion&&this.sourceVersion!==this.failedVersion}
  getImage(){
   const image=this.publishedImage??super.getImage()
   if(image&&this.needsRefresh())this.refreshQueue?.enqueue(this)
   return image
  }
  prepareRefresh(){
   if(!this.needsRefresh())return false
   try{
    this.reproject_()
    if(this.state!==TileState.LOADED)throw new Error('Reprojection has no loaded source images')
    return this.canvas_!==this.publishedImage
   }catch(error){
    this.discardRefresh();this.state=TileState.LOADED;this.failedVersion=this.sourceVersion;throw error
   }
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
   for(const {tile} of this.dependencies){tile.removeEventListener('change',this.dependencyChanged);tile.drop?.(this)}
   this.refreshQueue?.remove(this);this.discardRefresh();this.dependencies=[]
   super.release();this.publishedImage=null
  }
 }
}
export class RefreshableReprojTile extends RefreshableReprojection(ReprojTile){}
