import {equivalent,transformExtent} from 'ol/proj.js'
import {buffer,getWidth} from 'ol/extent.js'
import {OUTSIDE,PARTIAL,INSIDE,HIDDEN} from '../../offline/tile-region.js?v=occlusion-v3'

// A bordered layer as an occluder: what it covers, shared by the map (layers
// below skip tiles it covers, see occlusion.js) and offline downloads (they
// leave those tiles out, see offline/tile-region.js). The two differ only in
// how they know the occluder's tiles are there: drawn (loaded and opaque) on
// the map, stored offline.
//
// An extent is covered when it lies, padded for the clip's antialiasing (2
// pixels at the resolution it is drawn at), inside the border, and the
// occluder's tiles over it, at the zoom it draws at that resolution, are all
// there. Extents, grids and border may each be in their own projection.

/** The clip's antialiasing margin, in pixels at the drawn resolution. */
export const CLIP_MARGIN_PIXELS=2

/** A stored-tile index with every tile (for tests and tools that do not
 * track stores). */
export const ALL_STORED={countRect:(z,minX,minY,maxX,maxY)=>(maxX-minX+1)*(maxY-minY+1)}

export class Occluder{
 /** @param {Object} options coverage (layers/coverage.js, in `projection`,
  *  the occluder's source projection), zDirection of its source. */
 constructor({coverage,projection,zDirection=0}){
  Object.assign(this,{coverage,projection,zDirection});this.cache=new Map()
 }

 /** Where `extent` (in `projection`, drawn at `resolution`) lies against the
  * border: OUTSIDE, PARTIAL or INSIDE. */
 border(extent,projection,resolution){
  const padded=buffer(extent,CLIP_MARGIN_PIXELS*resolution),key=`${projection.getCode()}:${padded.join(',')}`
  let state=this.cache.get(key)
  if(state===undefined){
   const e=into(wrapped(padded,projection),projection,this.projection),box=this.coverage.extent
   state=!e||box&&!(e[0]<box[2]&&e[2]>box[0]&&e[1]<box[3]&&e[3]>box[1])?OUTSIDE:this.coverage.classifyExtent(e)
   if(this.cache.size>20000)this.cache.clear()
   this.cache.set(key,state)
  }
  return state
 }

 /** The zoom of `grid` (in `gridProjection`) drawn over `extent` (in
  * `projection`) at `resolution`, as OpenLayers picks it. */
 zoom(grid,gridProjection,extent,projection,resolution){
  const e=into(extent,projection,gridProjection)
  return e?grid.getZForResolution(resolution*getWidth(e)/getWidth(extent),this.zDirection):null
 }

 /** The tiles of `grid` (in `gridProjection`) over `extent` at zoom `z`. */
 tiles(grid,gridProjection,extent,projection,z){
  const e=into(extent,projection,gridProjection)
  return e?grid.getTileRangeForExtentAndZ(buffer(e,-1e-9*getWidth(e)),z):null
 }

 /** For offline regions: which tiles of `lower` ({grid, projection}) it
  * hides, with its source `grid`, its stored-tile index `stored` and the
  * zooms it draws (`minZoom`..`maxZoom` of that grid). Offline, the map falls
  * back to the lower layer wherever this layer's tile is missing, so a tile
  * is hidden only where this layer's tiles are stored.
  * `hides(z,x,y,maxZoom)`: INSIDE (hidden at this zoom and every deeper one,
  * the subtree goes), HIDDEN (at this zoom only), PARTIAL (perhaps partly,
  * deeper: the tile is used) or OUTSIDE. */
 offline(lower,{grid,stored,minZoom=-Infinity,maxZoom=Infinity}){
  const stores=(extent,z)=>{
   if(z<minZoom||z>maxZoom)return false
   const range=this.tiles(grid,this.projection,extent,lower.projection,z)
   return !!range&&stored.countRect(z,range.minX,range.minY,range.maxX,range.maxY)===range.getWidth()*range.getHeight()
  }
  return {
   hides:(z,x,y,maxLevel)=>{
    const extent=lower.grid.getTileCoordExtent([z,x,y]),resolution=lower.grid.getResolution(z)
    const state=this.border(extent,lower.projection,resolution)
    if(state!==INSIDE)return state
    const here=this.zoom(grid,this.projection,extent,lower.projection,resolution)
    if(here===null)return PARTIAL
    // The subtree goes when every zoom drawn from here on is stored, also
    // beyond the lower layer's last (its last tiles are scaled up beneath).
    let subtree=true
    for(let level=here;level<=grid.getMaxZoom()&&subtree;level++)subtree=stores(extent,level)
    if(subtree)return INSIDE
    return z<maxLevel&&stores(extent,here)?HIDDEN:PARTIAL
   }
  }
 }
}

// An extent in another projection (null where it does not transform).
function into(extent,from,to){
 if(equivalent(from,to))return extent
 try{const e=transformExtent(extent,from,to,8);return e.every(Number.isFinite)?e:null}catch{return null}
}
// A wrapping projection repeats the world: the copy of `extent` inside it.
function wrapped(extent,projection){
 const world=projection.getExtent()
 if(!projection.canWrapX()||!world)return extent
 const width=getWidth(world),shift=Math.floor(((extent[0]+extent[2])/2-world[0])/width)*width
 return shift?[extent[0]-shift,extent[1],extent[2]-shift,extent[3]]:extent
}
