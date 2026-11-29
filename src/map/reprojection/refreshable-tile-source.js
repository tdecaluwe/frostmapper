import {equivalent} from 'ol/proj.js'
import {RefreshableReprojTile} from './refreshable-reproj-tile.js?v=queued-reprojection-v1'
import {TileRefreshQueue} from './tile-refresh-queue.js?v=queued-reprojection-v1'

/** TileImage-family source adapter. Native tileClass remains configurable.
 * Only OL 10.6.1's ReprojTile construction is mirrored here; its triangulation,
 * source selection and initial loading are inherited without modification. */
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
  getTile(z,x,y,pixelRatio,projection){
   const sourceProjection=this.getProjection()
   if(!sourceProjection||!projection||equivalent(sourceProjection,projection))return super.getTile(z,x,y,pixelRatio,projection)
   const tile=new ReprojectionTile(
    sourceProjection,this.getTileGridForProjection(sourceProjection),projection,this.getTileGridForProjection(projection),[z,x,y],this.getTileCoordForTileUrlFunction([z,x,y],projection),this.getTilePixelRatio(pixelRatio),this.getGutter(),
    (z,x,y,ratio)=>this.getTileInternal(z,x,y,ratio,sourceProjection),this.reprojectionErrorThreshold_,this.renderReprojectionEdges_,this.tileOptions
   )
   tile.key=this.getKey();tile.attachRefreshQueue(this.reprojectionRefreshQueue);return tile
  }
  disposeInternal(){if(!this.sharedRefreshQueue)this.reprojectionRefreshQueue.dispose();super.disposeInternal()}
 }
}
