import {equivalent,transformExtent} from 'ol/proj.js'
import {buffer,getWidth} from 'ol/extent.js'
import {OUTSIDE,PARTIAL,INSIDE,HIDDEN} from './tile-region.js?v=occlusion-v2'

// An opaque bordered layer drawn above another, as seen by the other's
// offline region (tile-region.js): which of the lower layer's tiles it hides.
//
// Offline, the map falls back to the lower layer wherever the occluder's tile
// is missing, so a lower tile is hidden only where the occluder's own tiles
// are stored. Grids and projections may differ: the lower tile's extent is
// taken into the occluder's projection, the occluder's zoom is the one it
// draws at the lower level's resolution (as the map picks it), and its tiles
// over that extent must all be in its stored-tile index.
//
// Built by the Occludable layer mixin (map/layers/occlusion.js), which knows
// its coverage, grid, zoom range and store.

/** The clip's antialiasing margin, as a fraction of a tile. */
export const OCCLUSION_MARGIN=2/256

/** A stored-tile index with every tile (for tests and tools that do not
 * track stores). */
export const ALL_STORED={countRect:(z,minX,minY,maxX,maxY)=>(maxX-minX+1)*(maxY-minY+1)}

/**
 * @param {Object} occluder coverage (layers/coverage.js), grid, projection,
 *   zDirection, minZoom and maxZoom (grid zooms it draws), stored (its
 *   stored-tile index: countRect(z,minX,minY,maxX,maxY)).
 * @param {Object} lower grid and projection of the lower layer's tiles.
 * @return {{hides(z,x,y,maxZoom):number}} INSIDE: hidden at this zoom and
 *   every deeper one (the subtree goes); HIDDEN: hidden at this zoom only;
 *   PARTIAL: perhaps partly, deeper (the tile is used); OUTSIDE: not at all.
 */
export function offlineOccluder({coverage,grid,projection,zDirection=0,minZoom=-Infinity,maxZoom=Infinity,stored},lower){
 const identity=equivalent(projection,lower.projection)
 const toOccluder=extent=>{
  if(identity)return extent
  try{const e=transformExtent(extent,lower.projection,projection,8);return e.every(Number.isFinite)?e:null}catch{return null}
 }
 const box=coverage.extent
 const overlapsBox=e=>!box||(e[0]<box[2]&&e[2]>box[0]&&e[1]<box[3]&&e[3]>box[1])
 // The occluder's zoom while the map shows the lower layer's `level`.
 const zoomAt=(level,scale)=>grid.getZForResolution(lower.grid.getResolution(level)*scale,zDirection)
 // All of the occluder's tiles over `extent` at zoom `z` are drawn and stored.
 const available=(z,extent)=>{
  if(z<minZoom||z>maxZoom)return false
  const range=grid.getTileRangeForExtentAndZ(buffer(extent,-1e-9*getWidth(extent)),z)
  return stored.countRect(z,range.minX,range.minY,range.maxX,range.maxY)===range.getWidth()*range.getHeight()
 }
 return {
  hides(z,x,y,maxLevel){
   const tile=lower.grid.getTileCoordExtent([z,x,y]),padded=buffer(tile,OCCLUSION_MARGIN*getWidth(tile))
   const e=toOccluder(padded)
   if(!e||!overlapsBox(e))return OUTSIDE
   const state=coverage.classifyExtent(e)
   if(state===OUTSIDE)return OUTSIDE
   if(state!==INSIDE)return PARTIAL
   const area=identity?tile:toOccluder(tile)
   if(!area)return PARTIAL
   // Occluder units per lower-layer unit, here.
   const scale=getWidth(e)/getWidth(padded),here=zoomAt(z,scale)
   // The subtree is hidden when every zoom the occluder draws from here on
   // is stored, including its zooms beyond the lower layer's last (whose
   // tiles the map scales up beneath them).
   let subtree=true
   for(let level=here;level<=grid.getMaxZoom()&&subtree;level++)subtree=available(level,area)
   if(subtree)return INSIDE
   if(z<maxLevel&&available(here,area))return HIDDEN
   return PARTIAL
  }
 }
}
