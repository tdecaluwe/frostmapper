import CanvasTileLayerRenderer from 'ol/renderer/canvas/TileLayer.js'
import TileLayer from 'ol/layer/Tile.js'
import TileState from 'ol/TileState.js'
import {inView} from 'ol/layer/Layer.js'
import {getUid} from 'ol/util.js'
import {getKeyZXY} from 'ol/tilecoord.js'
import {buffer,getWidth,intersects} from 'ol/extent.js'
import {equivalent,transformExtent} from 'ol/proj.js'
import {hasStoredTile} from '../../offline/stored-tile.js?v=stored-tile-v1'

// Tiles hidden under opaque layers are neither requested, decoded nor drawn.
// This is a rendering concern only: offline downloads store every tile of
// the view for the layer chosen, as layers can be switched on and off.
//
// Layers take part through the Occludable mixin, in two roles:
// - below: their renderer (OccludableTileLayerRenderer) asks the layers
//   above how they cover each tile before creating it;
// - above: a layer with a border coverage (`tileCoverage`, coverage.js)
//   answers (`occlusionOf`).
//
// A tile of a lower layer is COVERED by a layer above when that
// layer is visible, fully opaque and in range; the tile's extent (plus a few
// pixels for the clip's antialiasing) lies inside its border; and its tiles
// that the frame draws there are loaded, finished fading in, and fully opaque
// (their pixels are checked once per image: an empty or partly transparent
// tile, e.g. beyond the provider's own data, does not cover). A COVERED tile
// is skipped: the renderer gets no tile, so nothing is created, queued or
// drawn.
//
// While those tiles are still loading (or not yet created: layers render
// bottom up), or while the layer above, about to be shown, still loads its
// border (`coverageLoading`, at startup), the tile is PENDING: one already
// loaded (or in flight) is kept and drawn until the layer above is ready, so
// the area never goes blank; one not yet requested waits. The upper tile
// settling (loaded, or failed: then it no longer covers) re-renders the map,
// and the lower tile is skipped or requested then. Hiding the layer above,
// lowering its opacity or panning off its border makes every tile OPEN again
// at the next frame; tiles still in the renderer's cache are drawn at once,
// others are requested.
//
// The renderer overrides OpenLayers' CanvasTileLayerRenderer#getTile (OL
// 10.6.1: enqueueTiles skips a null tile, renderFrame draws tilesByZ only).
// It works in any view projection: tiles are those of the view's grid, and a
// reprojected (band) tile skipped here never requests its source tiles.
export const OPEN=0,PENDING=1,COVERED=2

/** Whether occlusion is on (the app turns it off with ?occlusion=0). */
export const tileOcclusion={enabled:true}

// Beyond this many upper tiles per lower tile, do not look (keep it).
const MAX_OCCLUDER_TILES=16

/** A canvas tile renderer that skips tiles hidden under the layers above. */
export class OccludableTileLayerRenderer extends CanvasTileLayerRenderer{
 getTile(z,x,y,frameState){
  if(!tileOcclusion.enabled)return super.getTile(z,x,y,frameState)
  const state=this.occlusion(z,x,y,frameState)
  if(state===OPEN)return super.getTile(z,x,y,frameState)
  if(state===COVERED){this.occludedTiles=(this.occludedTiles??0)+1;return null}
  // PENDING: keep a tile that is loaded or on its way; hold back a new one.
  const tileState=cachedTile(this,z,x,y)?.getState()
  if(tileState===TileState.LOADED||tileState===TileState.LOADING)return super.getTile(z,x,y,frameState)
  // One stored offline costs no request: it shows until the layer above does.
  if(this.isStored(z,x,y,frameState))return super.getTile(z,x,y,frameState)
  this.deferredTiles=(this.deferredTiles??0)+1
  return null
 }
 /** Whether the tile's file is stored offline. Looked up once, with a render
  * when it is; false until then, and in reprojected views (several files). */
 isStored(z,x,y,{pixelRatio,viewState:{projection}}){
  const layer=this.getLayer(),source=layer.getSource()
  if(!source.getTileUrlFunction||!equivalent(source.getProjection(),projection))return false
  const coord=source.getTileCoordForTileUrlFunction([z,x,y],projection),url=coord&&source.getTileUrlFunction()(coord,pixelRatio,projection)
  if(!url)return false
  const known=this.storedTiles??=new Map()
  if(!known.has(url)){
   if(known.size>=5000)known.clear()
   known.set(url,false)
   hasStoredTile(url).then(stored=>{if(stored){known.set(url,true);layer.changed()}})
  }
  return known.get(url)
 }
 /** How the layers above cover tile [z,x,y] of this layer's view grid in
  * this frame: OPEN, PENDING or COVERED. */
 occlusion(z,x,y,frameState){
  const states=frameState?.layerStatesArray,layer=this.getLayer()
  const index=states?states.findIndex(state=>state.layer===layer):-1
  if(index<0)return OPEN
  const extent=layer.getSource().getTileGridForProjection(frameState.viewState.projection).getTileCoordExtent([z,x,y])
  let result=OPEN
  for(let i=index+1;i<states.length;i++){
   const state=states[i].layer.occlusionOf?.(extent,frameState,states[i])??OPEN
   if(state===COVERED)return COVERED
   if(state===PENDING)result=PENDING
  }
  return result
 }
}

/** Mixin for tile layers (ol/layer/Tile.js and subclasses): their hidden
 * tiles are skipped, and, with a `tileCoverage`, they hide the tiles of
 * Occludable layers below them. */
export function Occludable(Base){
 return class extends Base{
  createRenderer(){return new OccludableTileLayerRenderer(this,{cacheSize:this.getCacheSize()})}

  /** How this layer, as drawn in `frameState` (its `layerState`), covers
   * `extent` (view projection): OPEN, PENDING or COVERED. */
  occlusionOf(extent,frameState,layerState){
   // About to be shown, its border still loading: it may cover anything.
   // Its extent is known as soon as the border is, before its source (a
   // capabilities request, which may stall) is ready.
   if(this.get('coverageLoading')){
    if(layerState.extent&&!intersects(layerState.extent,extent))return OPEN
    return held(this,this)?PENDING:OPEN
   }
   const coverage=this.get('tileCoverage'),source=this.getSource(),viewState=frameState.viewState
   if(!coverage||!layerState.visible||layerState.opacity<1||!inView(layerState,viewState)||source?.getState()!=='ready')return OPEN
   if(layerState.extent&&!intersects(layerState.extent,extent))return OPEN
   if(borderState(coverage,source.getProjection(),extent,viewState)!==2)return OPEN
   // Its tiles drawn there (in the view's grid), from its renderer's cache:
   // loaded, opaque and done fading in.
   const grid=source.getTileGridForProjection(viewState.projection),z=grid.getZForResolution(viewState.resolution,source.zDirection)
   const range=grid.getTileRangeForExtentAndZ(buffer(extent,-1e-9*getWidth(extent)),z)
   if(range.getWidth()*range.getHeight()>MAX_OCCLUDER_TILES)return OPEN
   const renderer=this.getRenderer(),uid=getUid(renderer)
   let pending=false
   for(let x=range.minX;x<=range.maxX;x++)for(let y=range.minY;y<=range.maxY;y++){
    const tile=cachedTile(renderer,z,x,y),state=tile?.getState()
    if(!tile||state===TileState.IDLE||state===TileState.LOADING){if(tile&&state===TileState.LOADING&&!held(this,tile))return OPEN;pending=true;continue}
    if(state!==TileState.LOADED||!isOpaqueImage(renderer.getTileImage(tile)))return OPEN
    if(tile.inTransition(uid))pending=true
   }
   return pending?PENDING:COVERED
  }
 }
}
export const OccludableTileLayer=Occludable(TileLayer)

// Whether tiles below still wait for `item` (a layer about to be shown, or a
// tile of it). On a bad connection its request may never be answered, while
// the tiles below may arrive: they wait HOLD_MS at most (stored ones not at
// all, isStored).
const HOLD_MS=10000,heldSince=new WeakMap()
function held(layer,item){
 const now=performance.now()
 let since=heldSince.get(item)
 if(since===undefined)heldSince.set(item,since=now)
 if(now-since>=HOLD_MS)return false
 // A render when the wait is over: nothing else may cause one.
 layer.holdTimer||=setTimeout(()=>{layer.holdTimer=0;layer.changed()},HOLD_MS+50-(now-since))
 return true
}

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

// Where `extent` (view projection) lies against a border (in the layer's
// source projection), padded for the clip's antialiasing: 0 outside, 1 across
// it, 2 inside. Cached per border.
const CLIP_MARGIN_PIXELS=2
const borderCache=new WeakMap()
function borderState(coverage,sourceProjection,extent,{projection,resolution}){
 let cache=borderCache.get(coverage)
 if(!cache){cache=new Map();borderCache.set(coverage,cache)}
 const padded=buffer(extent,CLIP_MARGIN_PIXELS*resolution),key=`${projection.getCode()}:${padded.join(',')}`
 let state=cache.get(key)
 if(state===undefined){
  // A wrapping view repeats the world: look at the copy inside it.
  let e=padded
  const world=projection.getExtent()
  if(projection.canWrapX()&&world){const width=getWidth(world),shift=Math.floor(((e[0]+e[2])/2-world[0])/width)*width;if(shift)e=[e[0]-shift,e[1],e[2]-shift,e[3]]}
  if(!equivalent(projection,sourceProjection)){try{e=transformExtent(e,projection,sourceProjection,8)}catch{e=null}}
  state=e&&e.every(Number.isFinite)?coverage.classifyExtent(e):0
  if(cache.size>20000)cache.clear()
  cache.set(key,state)
 }
 return state
}
