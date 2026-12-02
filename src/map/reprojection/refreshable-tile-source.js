import {equivalent} from 'ol/proj.js'
import TileState from 'ol/TileState.js'
import {NOT_NEEDED} from './tile-demand.js?v=responsive-v7'
import {reprojectTile} from '../layers/reprojection-budget.js?v=responsive-v7'
import {RefreshableReprojTile} from './refreshable-reproj-tile.js?v=responsive-v7'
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
export const MAX_REPROJECTION_PIXEL_RATIO=3
/** The view resolution of the current frame (set by the map, see app.js). */
export const reprojectionView={resolution:NaN}
export function reprojectionPixelRatio(source,pixelRatio,z,targetGrid){
 const coarser=targetGrid&&reprojectionView.resolution>0?targetGrid.getResolution(z)/reprojectionView.resolution:1
 const density=Math.max(1,pixelRatio||1)*Math.min(Math.SQRT2,Math.max(1,coarser||1))
 return source.getTilePixelRatio(pixelRatio)*Math.min(density,MAX_REPROJECTION_PIXEL_RATIO)
}
// Source tiles shared by the reprojected tiles of one source. OpenLayers gives
// every reprojected tile its own source tiles, so neighbouring target tiles,
// the band layers of one tile, preload and refreshes would each load (and,
// for computed layers such as steepness, compute in a worker) the same source
// tile again. Here one tile per z/x/y is shared by the reprojections holding
// it (refreshable-reproj-tile.js retains and drops it). Its demand (how soon
// it is needed, tile-demand.js) is that of its most urgent holder; loaders
// that queue work (terrain/tile-loader.js) order it by that. A tile nobody
// holds any more is released at once if it is still loading (which cancels
// its work); a loaded one stays available for a while (IDLE_SOURCE_TILES).
// ?idleTiles=<n> (an experiment): keep more of them.
const IDLE_SOURCE_TILES=Number(new URL(globalThis.location?.href??'http://localhost/').searchParams.get('idleTiles'))||64
const SHARED=Symbol('shared source tile')
class SharedSourceTiles{
 constructor(){this.entries=new Map();this.idle=new Map()}
 get(key,create){
  const entry=this.entries.get(key)
  // A failed tile is tried again for a new reprojection, as a new tile would
  // be (its other holders redraw through their refreshes once it loads).
  if(entry){if(entry.tile.getState()===TileState.ERROR)entry.tile.load();return entry.tile}
  const tile=create();if(!tile)return tile
  const created={tile,holders:new Set()};this.entries.set(key,created);this.rest(key,created)
  tile.retain=holder=>{created.holders.add(holder);this.idle.delete(key)}
  tile.drop=holder=>{if(created.holders.delete(holder)&&!created.holders.size)this.rest(key,created)}
  tile.demand=()=>{let demand=NOT_NEEDED;for(const holder of created.holders)demand=Math.min(demand,holder.demand?.()??0);return demand}
  return tile
 }
 rest(key,entry){
  const state=entry.tile.getState()
  // Unheld and still loading (or failed): not wanted any more.
  if(entry.tile.retain&&(state===TileState.LOADING||state===TileState.ERROR)){this.idle.delete(key);this.entries.delete(key);entry.tile.release();return}
  this.idle.delete(key);this.idle.set(key,entry)
  while(this.idle.size>IDLE_SOURCE_TILES){
   const [oldest,evicted]=this.idle.entries().next().value
   this.idle.delete(oldest);this.entries.delete(oldest);evicted.tile.release()
  }
 }
 clear(){for(const entry of this.idle.values())entry.tile.release();this.idle.clear();this.entries.clear()}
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
   return this.reprojectedTile(z,x,y,pixelRatio,projection)
  }
  /** A reprojection of target tile z/x/y (reprojection-budget.js): at source
   * zoom `zoom` (else OpenLayers' choice), of `box` only (else the whole
   * tile), from shared source tiles, refreshed when they change. */
  reprojectedTile(z,x,y,pixelRatio,projection,{zoom=null,box=null,keep=null}={}){
   const tile=reprojectTile(this,{z,x,y,pixelRatio,projection,zoom,box,keep,TileClass:ReprojectionTile,sourceTile:(tz,tx,ty,ratio,sourceProjection)=>this.getTileInternal(tz,tx,ty,ratio,sourceProjection,SHARED)})
   tile.attachRefreshQueue?.(this.reprojectionRefreshQueue);return tile
  }
  // Reprojections ask for shared source tiles (the reprojection guard passes
  // the marker through when it culls). Keyed by the source's key, so tiles of
  // an earlier configuration are never reused.
  getTileInternal(z,x,y,pixelRatio,projection,shared){
   if(shared!==SHARED)return super.getTileInternal(z,x,y,pixelRatio,projection)
   this.sharedSourceTiles??=new SharedSourceTiles()
   const key=`${this.getKey()}|${projection?.getCode()}|${z}/${x}/${y}|${pixelRatio}`
   return this.sharedSourceTiles.get(key,()=>super.getTileInternal(z,x,y,pixelRatio,projection))
  }
  clear(){this.sharedSourceTiles?.clear();super.clear?.()}
  disposeInternal(){this.sharedSourceTiles?.clear();if(!this.sharedRefreshQueue)this.reprojectionRefreshQueue.dispose();super.disposeInternal()}
 }
}
