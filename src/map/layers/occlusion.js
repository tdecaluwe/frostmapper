import CanvasTileLayerRenderer from 'ol/renderer/canvas/TileLayer.js'
import TileLayer from 'ol/layer/Tile.js'
import TileState from 'ol/TileState.js'
import {inView} from 'ol/layer/Layer.js'
import {getUid} from 'ol/util.js'
import {getKeyZXY} from 'ol/tilecoord.js'
import {equivalent,transformExtent} from 'ol/proj.js'
import {buffer,getWidth,intersects} from 'ol/extent.js'

// Tiles hidden under opaque layers are neither requested, decoded nor drawn.
//
// An occluder is a tile layer with a border coverage (`tileCoverage`, see
// coverage.js) that is visible, fully opaque and in range at this view. A
// tile of a lower layer is COVERED when its extent (plus a few pixels for
// the clip's antialiasing) lies inside the occluder's border, and the
// occluder's tiles that the frame draws there are loaded, finished fading
// in, and fully opaque (their pixels are checked once per image: an empty
// or partly transparent tile, e.g. beyond the provider's own data, does not
// cover). A COVERED tile is skipped: the renderer gets no tile, so nothing
// is created, queued or drawn.
//
// While the occluder's tiles there are still loading (or not yet created:
// layers render bottom up), or while a layer that is about to be shown still
// loads its border (`coverageLoading`, at startup), the lower tile is
// PENDING: one already loaded (or in flight) is kept and drawn until the
// occluder's tiles are ready, so the area never goes blank; one not yet
// requested waits. The occluder's tile settling (loaded, or failed: then
// it no longer covers) re-renders the map, and the lower tile is skipped or
// requested then. Hiding the occluder, lowering its opacity or panning off
// its border makes every tile OPEN again at the next frame; tiles still in
// the renderer's cache are drawn at once, others are requested.
//
// Layers opt in through the Occludable mixin (below): their renderer, a
// subclass of OpenLayers' CanvasTileLayerRenderer, overrides getTile (OL
// 10.6.1: enqueueTiles skips a null tile, renderFrame draws tilesByZ only).
// It works in any view projection: tiles are those of the view's grid, and
// a reprojected (band) tile skipped here never requests its source tiles.
export const OPEN=0,PENDING=1,COVERED=2
// Beyond this many occluder tiles per lower tile, do not look (keep it).
const MAX_OCCLUDER_TILES=16
const CLIP_MARGIN_PIXELS=2

const opacity=new WeakMap()
let scratch=null
/** Whether every pixel of a tile image is opaque (cached per image). */
export function isOpaqueImage(image){
 if(!image)return false
 let value=opacity.get(image)
 if(value===undefined){value=measureOpacity(image);opacity.set(image,value)}
 return value
}
function measureOpacity(image){
 const width=image.naturalWidth||image.width,height=image.naturalHeight||image.height
 if(!width||!height)return false
 scratch??=document.createElement('canvas').getContext('2d',{willReadFrequently:true})
 const canvas=scratch.canvas
 if(canvas.width!==width||canvas.height!==height){canvas.width=width;canvas.height=height}else scratch.clearRect(0,0,width,height)
 try{
  scratch.drawImage(image,0,0)
  const data=scratch.getImageData(0,0,width,height).data
  for(let i=3;i<data.length;i+=4)if(data[i]!==255)return false
  return true
 }catch{return false}
}

// OL 10.6.1 renderer cache key (renderer/canvas/TileLayer.js getCacheKey).
const cacheKey=(source,z,x,y)=>`${getUid(source)},${source.getKey()},${getKeyZXY(z,x,y)}`
function cachedTile(renderer,z,x,y){
 const source=renderer.getLayer().getSource(),cache=renderer.getTileCache(),key=cacheKey(source,z,x,y)
 return cache.containsKey(key)?cache.peek(key):null
}

// Border coverage of an extent (view projection), cached per occluder.
const coverageCache=new WeakMap()
function coverageState(layer,coverage,extent,viewProjection){
 const source=layer.getSource(),sourceProjection=source.getProjection()
 let byKey=coverageCache.get(coverage)
 if(!byKey){byKey=new Map();coverageCache.set(coverage,byKey)}
 const key=`${viewProjection.getCode()}:${extent.join(',')}`
 let state=byKey.get(key)
 if(state===undefined){
  // A wrapping view repeats the world: look at the copy inside it.
  let e=extent
  const world=viewProjection.getExtent()
  if(viewProjection.canWrapX()&&world){const width=getWidth(world),shift=Math.floor(((e[0]+e[2])/2-world[0])/width)*width;if(shift)e=[e[0]-shift,e[1],e[2]-shift,e[3]]}
  if(!equivalent(viewProjection,sourceProjection)){
   try{e=transformExtent(e,viewProjection,sourceProjection,8)}catch{e=null}
  }
  state=e&&e.every(Number.isFinite)?coverage.classifyExtent(e):0
  if(byKey.size>20000)byKey.clear()
  byKey.set(key,state)
 }
 return state
}

/** How the layers above `layer` cover `extent` (view projection) in this
 * frame: OPEN, PENDING or COVERED. */
export function occlusionState(layer,extent,frameState){
 const states=frameState.layerStatesArray,viewState=frameState.viewState,projection=viewState.projection
 const index=states.findIndex(state=>state.layer===layer)
 if(index<0)return OPEN
 const padded=buffer(extent,CLIP_MARGIN_PIXELS*viewState.resolution)
 let result=OPEN
 for(let i=index+1;i<states.length;i++){
  const state=states[i],upper=state.layer,coverage=upper.get('tileCoverage')
  // A layer about to be shown whose border is still loading may hide this tile.
  if(upper.get('coverageLoading')){result=PENDING;continue}
  if(!coverage?.classifyExtent||!state.visible||state.opacity<1||!inView(state,viewState))continue
  const source=upper.getSource()
  if(!source||source.getState()!=='ready'||!upper.getRenderer)continue
  if(state.extent&&!intersects(state.extent,padded))continue
  if(coverageState(upper,coverage,padded,projection)!==2)continue
  // The occluder's tiles at the zoom it draws in this view.
  const grid=source.getTileGridForProjection(projection),z=grid.getZForResolution(viewState.resolution,source.zDirection)
  const inset=buffer(extent,-1e-9*getWidth(extent)),range=grid.getTileRangeForExtentAndZ(inset,z)
  if(range.getWidth()*range.getHeight()>MAX_OCCLUDER_TILES)continue
  const renderer=upper.getRenderer(),uid=getUid(renderer)
  let covers=true,pending=false
  for(let x=range.minX;x<=range.maxX&&covers;x++)for(let y=range.minY;y<=range.maxY;y++){
   const tile=cachedTile(renderer,z,x,y),tileState=tile?.getState()
   if(!tile||tileState===TileState.IDLE||tileState===TileState.LOADING){pending=true;continue}
   if(tileState!==TileState.LOADED||!isOpaqueImage(renderer.getTileImage?renderer.getTileImage(tile):tile.getImage())){covers=false;break}
   if(tile.inTransition(uid))pending=true
  }
  if(!covers)continue
  if(!pending)return COVERED
  result=PENDING
 }
 return result
}

/** Whether occlusion is on (the app turns it off with ?occlusion=0). */
export const tileOcclusion={enabled:true}

/** A canvas tile renderer that skips tiles hidden under the layers above. */
export class OccludableTileLayerRenderer extends CanvasTileLayerRenderer{
 getTile(z,x,y,frameState){
  const layer=this.getLayer(),states=frameState?.layerStatesArray
  if(!tileOcclusion.enabled||!states||states.length<2)return super.getTile(z,x,y,frameState)
  const grid=layer.getSource().getTileGridForProjection(frameState.viewState.projection)
  const state=occlusionState(layer,grid.getTileCoordExtent([z,x,y]),frameState)
  if(state===OPEN)return super.getTile(z,x,y,frameState)
  if(state===COVERED){this.occludedTiles=(this.occludedTiles??0)+1;return null}
  // PENDING: keep a tile that is loaded or on its way; hold back a new one.
  const tileState=cachedTile(this,z,x,y)?.getState()
  if(tileState===TileState.LOADED||tileState===TileState.LOADING)return super.getTile(z,x,y,frameState)
  this.deferredTiles=(this.deferredTiles??0)+1
  return null
 }
}

/** Mixin for tile layers (ol/layer/Tile.js and subclasses) whose hidden tiles
 * are skipped: the layer renders with OccludableTileLayerRenderer. Layers
 * above it hide its tiles whether or not they use it themselves. */
export function Occludable(Base){
 return class extends Base{
  createRenderer(){return new OccludableTileLayerRenderer(this,{cacheSize:this.getCacheSize()})}
 }
}
export const OccludableTileLayer=Occludable(TileLayer)
