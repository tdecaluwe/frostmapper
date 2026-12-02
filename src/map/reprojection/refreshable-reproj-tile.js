import ReprojTile from 'ol/reproj/Tile.js'
import TileState from 'ol/TileState.js'
import {releaseCanvas} from 'ol/dom.js'
import {canvasPool,render as renderReprojected} from 'ol/reproj.js'
import {OUTSIDE,sourceExtentVisible,tileDemand} from './tile-demand.js?v=responsive-v8'
import {forgetImage,warpTile} from './webgl-warp.js?v=responsive-v7'
// A tile image is a canvas (pooled again) or an ImageBitmap (WebGL warp: closed).
const recycle=image=>{if(!image)return;if(image.getContext){releaseCanvas(image.getContext('2d'));canvasPool.push(image)}else image.close?.()}

// OpenLayers' canvas warp, with the browser's better resampling filter
// ('high' instead of bilinear 'low'): OpenLayers creates its canvases
// internally, so drawImage is patched during this render only.
function canvasWarp(args){
 const draw=CanvasRenderingContext2D.prototype.drawImage
 CanvasRenderingContext2D.prototype.drawImage=function(...a){this.imageSmoothingQuality='high';return draw.apply(this,a)}
 try{return renderReprojected(...args)}finally{CanvasRenderingContext2D.prototype.drawImage=draw}
}

// Progressive tiles: a reprojected tile is drawn once the source tiles under
// its visible part are in (the rest transparent), and finished as the others
// arrive (as refreshes). Those others are needed after everything in view:
// their demand is that of work outside the view. Off with ?progressive=0, or
// at run time (the benchmark compares both).
export const progressiveTiles={enabled:new URL(globalThis.location?.href??'http://localhost/').searchParams.get('progressive')!=='0'}
const pending=tile=>{const state=tile.getState();return state===TileState.IDLE||state===TileState.LOADING}

/** Adds stale-image refreshes to OL's load-once reprojection lifecycle.
 * The private sourceTiles_/canvas_/reproject_ contract (and the fields
 * reproject_ reads) is pinned to OL 10.6.1. */
/** Tiles drawn before all their source tiles were in (for the benchmark). */
export const progressStats={early:0}
export function RefreshableReprojection(Base){
 return class extends Base{
  constructor(...args){
   super(...args)
   this.dependencies=this.sourceTiles_?.slice()??[];this.sourceVersion=0;this.preparedVersion=-1;this.publishedVersion=-1;this.failedVersion=-1;this.publishedImage=null;this.refreshQueue=null
   // A source tile that changed (not just started loading): its image's
   // texture (webgl-warp.js) is stale, and this tile is drawn or redrawn.
   this.dependencyChanged=event=>{
    const source=event?.target;if(source&&pending(source))return
    forgetImage(source?.getImage?.());this.sourceVersion++
    if(this.state===TileState.LOADING)this.drawVisiblePart()
    // Progressive: an off-screen part arriving while others still load is
    // drawn with the last of them (one redraw, not one per source tile).
    else if(this.state===TileState.LOADED&&!(progressiveTiles.enabled&&source&&this.partial&&!this.sourceVisible(source)))this.refreshQueue?.dirty(this)
   }
   for(const {tile} of this.dependencies){tile.addEventListener('change',this.dependencyChanged);tile.retain?.(this)}
  }
  /** How soon this reprojection is needed: its band tile's demand, else its own tile's. */
  demand(){return this.owner?.demand?.()??tileDemand(this.targetTileGrid_?.getTileCoordExtent(this.wrappedTileCoord_))}
  /** A source tile's demand for this tile: this tile's, or (progressive) after
   * everything in view if it lies outside the view. */
  demandFor(tile){const demand=this.demand();return progressiveTiles.enabled&&!this.sourceVisible(tile)?demand+OUTSIDE:demand}
  sourceVisible(tile){
   const entry=this.dependencies.find(d=>d.tile===tile),extent=this.sourceTileGrid_.getTileCoordExtent(tile.tileCoord)
   if(entry?.offset){extent[0]+=entry.offset;extent[2]+=entry.offset}
   return sourceExtentVisible(extent,this.sourceProjection)
  }
  /** Whether the drawn image still waits for source tiles (progressive). */
  get partial(){return this.state===TileState.LOADED&&this.dependencies.some(({tile})=>pending(tile))}
  load(){super.load();this.drawVisiblePart()}
  // Progressive: draws the tile once every source tile under its visible
  // part is in, if others are still loading. OpenLayers' own wait (all
  // source tiles) then ends; the others arrive as refreshes.
  drawVisiblePart(){
   if(!progressiveTiles.enabled||this.state!==TileState.LOADING||!this.sourcesListenerKeys_)return
   let waiting=false,shown=false,loaded=false
   for(const {tile} of this.dependencies){
    const visible=this.sourceVisible(tile)
    if(pending(tile)){if(visible)return;waiting=true}
    else if(tile.getState()===TileState.LOADED)loaded=true
    if(visible)shown=true
   }
   if(!waiting||!shown||!loaded)return
   progressStats.early++
   this.unlistenSources_();this.reproject_()
  }
  attachRefreshQueue(queue){this.refreshQueue=queue;this.refreshGeneration=queue.generation}
  reproject_(){
   const previous=this.canvas_,version=this.sourceVersion
   this.sourceTiles_=this.dependencies.slice()
   this.warp_()
   if(this.state===TileState.LOADED){
    this.preparedVersion=version
    if(!this.publishedImage){this.publishedImage=this.canvas_;this.publishedVersion=version}
    if(previous&&previous!==this.publishedImage&&previous!==this.canvas_)recycle(previous)
   }
  }
  // OpenLayers' reproject_ (10.6.1): the loaded source images, warped
  // through the triangulation, with WebGL (webgl-warp.js) or else OpenLayers'
  // canvas warp.
  warp_(){
   const sources=[]
   for(const {tile,offset} of this.sourceTiles_){
    if(tile?.getState()!==TileState.LOADED)continue
    const extent=this.sourceTileGrid_.getTileCoordExtent(tile.tileCoord);extent[0]+=offset;extent[2]+=offset
    const clipExtent=this.clipExtent_?.slice();if(clipExtent){clipExtent[0]+=offset;clipExtent[2]+=offset}
    sources.push({extent,clipExtent,image:tile.getImage()})
   }
   this.sourceTiles_.length=0
   if(!sources.length)this.state=TileState.ERROR
   else{
    const z=this.wrappedTileCoord_[0],size=this.targetTileGrid_.getTileSize(z)
    const args=[typeof size==='number'?size:size[0],typeof size==='number'?size:size[1],this.pixelRatio_,this.sourceTileGrid_.getResolution(this.sourceZ_),this.sourceTileGrid_.getExtent(),this.targetTileGrid_.getResolution(z),this.targetTileGrid_.getTileCoordExtent(this.wrappedTileCoord_),this.triangulation_,sources,this.gutter_,this.renderEdges_,this.interpolate]
    this.canvas_=warpTile(...args)??canvasWarp(args)
    this.state=TileState.LOADED
   }
   this.changed()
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
   // OpenLayers pools the canvas; a bitmap is closed here.
   if(this.canvas_&&!this.canvas_.getContext){this.canvas_.close();this.canvas_=null}
   super.release();this.publishedImage=null
  }
 }
}
export class RefreshableReprojTile extends RefreshableReprojection(ReprojTile){}
