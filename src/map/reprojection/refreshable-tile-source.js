import {equivalent} from 'ol/proj.js'
import {RefreshableReprojTile} from './refreshable-reproj-tile.js?v=sharp-reproj-v1'
import {TileRefreshQueue} from './tile-refresh-queue.js?v=queued-reprojection-v1'

/** TileImage-family source adapter. Native tileClass remains configurable.
 * Only OL 10.6.1's ReprojTile construction is mirrored here; its triangulation,
 * source selection and initial loading are inherited without modification. */
// Reprojected tiles are rendered at the screen's pixel density (OpenLayers
// uses the source's tile pixel ratio, 1, and the canvas is then upscaled:
// blurry on high-density screens). A tile of a coarser grid level than the
// view is rendered that much finer (up to √2, the largest gap), so drawing it
// into the view never upscales. The source zoom does not depend on any of
// this, and the stitch of source images stays at their own resolution
// (layers/reprojection-budget.js), so only the output canvas grows.
export const MAX_REPROJECTION_PIXEL_RATIO=4.5
/** The view resolution of the current frame (set by the map, see app.js). */
export const reprojectionView={resolution:NaN}
export function reprojectionPixelRatio(source,pixelRatio,z,targetGrid){
 const coarser=targetGrid&&reprojectionView.resolution>0?targetGrid.getResolution(z)/reprojectionView.resolution:1
 const density=Math.max(1,pixelRatio||1)*Math.min(Math.SQRT2,Math.max(1,coarser||1))
 return source.getTilePixelRatio(pixelRatio)*Math.min(density,MAX_REPROJECTION_PIXEL_RATIO)
}
export function RefreshableTileSource(Base,{ReprojectionTile=RefreshableReprojTile,refreshOptions={}}={}){
 return class extends Base{
  constructor(...args){
   super(...args)
   this.reprojectionRefreshQueue=new TileRefreshQueue({...refreshOptions,onUpdate:()=>this.dispatchEvent('reprojection-pixels'),onError:error=>this.dispatchEvent({type:'reprojection-error',error})})
  }
  /** Use a queue shared with other sources (one main-thread budget); its owner
   * is responsible for rendering on update and for disposing it. */
  useReprojectionRefreshQueue(queue){
   if(queue===this.reprojectionRefreshQueue)return
   if(!this.sharedRefreshQueue)this.reprojectionRefreshQueue.dispose()
   this.reprojectionRefreshQueue=queue;this.sharedRefreshQueue=true
  }
  /** Pixel ratio of a reprojected tile canvas (see above). */
  reprojectionPixelRatio(pixelRatio,z,targetGrid){return reprojectionPixelRatio(this,pixelRatio,z,targetGrid)}
  getTile(z,x,y,pixelRatio,projection){
   const sourceProjection=this.getProjection()
   if(!sourceProjection||!projection||equivalent(sourceProjection,projection))return super.getTile(z,x,y,pixelRatio,projection)
   const tile=new ReprojectionTile(
    sourceProjection,this.getTileGridForProjection(sourceProjection),projection,this.getTileGridForProjection(projection),[z,x,y],this.getTileCoordForTileUrlFunction([z,x,y],projection),this.reprojectionPixelRatio(pixelRatio,z,this.getTileGridForProjection(projection)),this.getGutter(),
    (z,x,y,ratio)=>this.getTileInternal(z,x,y,ratio,sourceProjection),this.reprojectionErrorThreshold_,this.renderReprojectionEdges_,this.tileOptions
   )
   tile.key=this.getKey();tile.attachRefreshQueue(this.reprojectionRefreshQueue);return tile
  }
  disposeInternal(){if(!this.sharedRefreshQueue)this.reprojectionRefreshQueue.dispose();super.disposeInternal()}
 }
}
