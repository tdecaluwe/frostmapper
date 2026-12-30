import {equivalent} from 'ol/proj.js'
import TileState from 'ol/TileState.js'
import {NOT_NEEDED} from './tile-demand.js?v=layer-demand-v2'
import {planReprojection,reprojectTile} from '../layers/reprojection-budget.js?v=stored-tiles-v1'
import {TileRefreshQueue} from './tile-refresh-queue.js?v=queued-reprojection-v2'

/** TileImage-family source adapter. Native tileClass remains configurable.
 * Reprojected tiles are WarpTiles (warp-tile.js), planned by reprojectTile
 * (reprojection-budget.js) from OpenLayers' Triangulation. */
// Reprojected tiles are rendered at the screen's pixel density (OpenLayers
// uses the source's tile pixel ratio, 1, and the canvas is then upscaled:
// blurry on high-density screens). A tile of a coarser grid level than the
// view is rendered that much finer (up to √2, the largest gap), so drawing it
// into the view never upscales. The source zoom does not depend on any of
// this, and source images are warped at their own resolution, so only the
// output canvas grows.
export const MAX_REPROJECTION_PIXEL_RATIO=3
export const REPROJECTION_RATIO_STEPS=4 // pixel ratios are multiples of 1/4
/** The view resolution of the current frame (set by the map, see app.js). */
export const reprojectionView={resolution:NaN}
export function reprojectionPixelRatio(source,pixelRatio,z,targetGrid){
 const coarser=targetGrid&&reprojectionView.resolution>0?targetGrid.getResolution(z)/reprojectionView.resolution:1
 const density=Math.max(1,pixelRatio||1)*Math.min(Math.SQRT2,Math.max(1,coarser||1))
 const tileRatio=source.getTilePixelRatio(pixelRatio),ratio=tileRatio*Math.min(density,MAX_REPROJECTION_PIXEL_RATIO)
 // Rounded up to a quarter: a tile's pixels (and the lattice blocks its band plan is cached in, band-lattice.js) then
 // come in a few sizes per zoom, not one per view resolution; 256-pixel tiles get whole pixel counts. On a device
 // pixel ratio of 3 the ratio is already at its cap and does not change.
 return Math.min(Math.ceil(ratio*REPROJECTION_RATIO_STEPS-1e-9)/REPROJECTION_RATIO_STEPS,tileRatio*MAX_REPROJECTION_PIXEL_RATIO)
}
// Source tiles shared by the reprojected tiles of one source. OpenLayers gives
// every reprojected tile its own source tiles, so neighbouring target tiles,
// the band layers of one tile, preload and refreshes would each load (and,
// for computed layers such as steepness, compute in a worker) the same source
// tile again. Here one tile per z/x/y is shared by the reprojections holding
// it (warp-tile.js retains and drops it). Its demand (how soon
// it is needed, tile-demand.js) is that of its most urgent holder; loaders
// that queue work (terrain/tile-loader.js) order it by that. A tile nobody
// holds any more is released at once if it is still loading (which cancels
// its work); a loaded one stays available, least recently used out, within
// a memory budget shared by all sources (IDLE_BYTES, decoded image sizes).
// Kept tiles make coming back cheap: switching back to a projection, or
// zooming out over levels seen before (on an iPhone with three data layers,
// 96 MB against 16 MB: pinch-out 5-7 s instead of 9-12 s with half the image
// requests, switching back 0.1-0.3 s instead of 1.2-1.4 s). Steepness and
// sun tiles are not stored, so a dropped one is computed again. 64 MB by
// default; ?idleMB=<n> overrides it.
const IDLE_BYTES=(Number(new URL(globalThis.location?.href??'http://localhost/').searchParams.get('idleMB'))||64)*1024*1024
const IDLE_MAX_TILES=4096,DEFAULT_TILE_BYTES=256*256*4
const idlePool={entries:new Map(),bytes:0}
const imageBytes=tile=>{const image=tile.getImage?.(),w=image?.naturalWidth||image?.width,h=image?.naturalHeight||image?.height;return w&&h?w*h*4:tile.getState()===TileState.LOADED?DEFAULT_TILE_BYTES:0}
function idleAdd(owner,key,entry){
 const bytes=imageBytes(entry.tile);idlePool.entries.set(entry,{owner,key,bytes});idlePool.bytes+=bytes
 for(const [oldest,item] of idlePool.entries){
  if(idlePool.bytes<=IDLE_BYTES&&idlePool.entries.size<=IDLE_MAX_TILES)break
  item.owner.evict(item.key,oldest)
 }
}
function idleRemove(entry){const item=idlePool.entries.get(entry);if(item){idlePool.bytes-=item.bytes;idlePool.entries.delete(entry)}}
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
  tile.retain=holder=>{created.holders.add(holder);this.idle.delete(key);idleRemove(created)}
  tile.drop=holder=>{if(created.holders.delete(holder)&&!created.holders.size)this.rest(key,created)}
  tile.demand=()=>{let demand=NOT_NEEDED;for(const holder of created.holders)demand=Math.min(demand,holder.demand?.()??0);return demand}
  return tile
 }
 rest(key,entry){
  const state=entry.tile.getState()
  // Unheld and still loading (or failed): not wanted any more.
  if(entry.tile.retain&&(state===TileState.LOADING||state===TileState.ERROR)){this.idle.delete(key);idleRemove(entry);this.entries.delete(key);entry.tile.release();return}
  this.idle.delete(key);idleRemove(entry);this.idle.set(key,entry);idleAdd(this,key,entry)
 }
 evict(key,entry){idleRemove(entry);if(this.idle.get(key)===entry){this.idle.delete(key);this.entries.delete(key);entry.tile.release()}}
 clear(){for(const entry of this.idle.values()){idleRemove(entry);entry.tile.release()}this.idle.clear();this.entries.clear()}
}
export function RefreshableTileSource(Base,{refreshOptions={}}={}){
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
  /** A reprojection of target tile z/x/y (reprojection-budget.js), from
   * shared source tiles, refreshed when they change. */
  reprojectedTile(z,x,y,pixelRatio,projection){
   const tile=reprojectTile(this,{z,x,y,pixelRatio,projection,sourceTile:this.sharedSourceTile})
   tile.attachRefreshQueue?.(this.reprojectionRefreshQueue);return tile
  }
  /** The plan of one pass of a reprojection of target tile z/x/y (a band
   * layer: at source zoom `zoom`, the triangles passing `keep`), or null where
   * it is empty (see planReprojection). */
  reprojectionPass(z,x,y,pixelRatio,projection,{zoom=null,keep=null}={}){
   return planReprojection(this,{z,x,y,pixelRatio,projection,zoom,keep,sourceTile:this.sharedSourceTile})
  }
  sharedSourceTile=(tz,tx,ty,ratio,sourceProjection)=>this.getTileInternal(tz,tx,ty,ratio,sourceProjection,SHARED)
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
