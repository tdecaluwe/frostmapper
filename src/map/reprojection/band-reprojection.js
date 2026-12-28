import {StepTileGrid} from './step-tile-grid.js'
import './step-preload.js?v=responsive-v7'
import {equivalent} from 'ol/proj.js'
import {BandSpans} from './band-spans.js?v=band-spans-v1'
import {TileRefreshQueue} from './tile-refresh-queue.js?v=queued-reprojection-v2'
import {ZoomLevelSupervisor} from './zoom-level-supervisor.js?v=terrain-cache-reads-v1'
import {BandLayers,MIN_LAYER_SHARE} from './band-layers.js?v=band-layers-v1'
import {WarpTile} from './warp-tile.js?v=warp-tile-v2'
import {IN_VIEW} from './tile-demand.js?v=layer-demand-v2'
import {toSize} from 'ol/size.js'

// Band reprojection: each reprojected target tile is assembled band by
// band in target space (band-layers.js, warp-tile.js), planned with the projection pair's
// distortion spline in target coordinates: a band's pixels are reprojected at
// the source zoom its distortion calls for.
// Bands of the zoom lookup: distortions within ±MAX_LOOKUP_ZOOM zoom levels
// (beyond, a band's zoom is computed and clamped).
const MAX_LOOKUP_ZOOM=20
// ?splineInfo=1: a fingerprint of each spline (leaves, entries, checksum of
// its controls, from its worker: spline-host.js), to compare a device's
// spline with another's.
const SPLINE_INFO=new URL(globalThis.location?.href??'http://localhost/').searchParams.get('splineInfo')==='1'
let splineInfo=null
function showSplineInfo(entry){
 const info=entry.spline?.info;if(!info)return
 if(!splineInfo){splineInfo=document.createElement('pre');splineInfo.style.cssText='position:fixed;left:4px;top:24px;z-index:9;margin:0;padding:3px 5px;background:#000c;color:#fff;font:10px/1.3 ui-monospace,monospace;pointer-events:none';document.body.append(splineInfo)}
 const built=info.buildMs?`, built in ${Math.round(info.buildMs)} ms`:''
 const line=`${entry.coordinateProjection} ${entry.status}: ${info.leaves} leaves, ${info.entries} entries, #${info.checksum}${built}`
 const lines=(splineInfo.textContent?splineInfo.textContent.split('\n'):[]).filter(l=>!l.startsWith(entry.coordinateProjection+' '));lines.push(line);splineInfo.textContent=lines.join('\n')
 console.info('Distortion spline',line)
}

// Owns the projection pairs' splines (each in its own worker:
// remote-spline.js) and the band plans. addSource
// adapts a tile source (OpenLayers integration).
// The smallest layer, in units of the tile area of a 256-pixel tile at the tile's resolution: a share of a pixel
// count, not of the tile at hand, so tiles of any size at a resolution plan alike (and share their cached blocks).
const REFERENCE_TILE=256
export class BandReprojection {
 constructor(map,{steps=4}={}){
  this.map=map;this.sources=new Set();this.signature='none'
  this.spans=new BandSpans()
  // Refinements of loaded tiles (a source tile changing after the first
  // reprojection) share one main-thread budget across all band sources and
  // keep the current image visible until the redraw is ready.
  this.refreshQueue=new TileRefreshQueue({onUpdate:()=>map.render(),onError:error=>console.error('Tile refinement failed:',error)})
  this.zoomSupervisor=new ZoomLevelSupervisor({steps,onSplineChange:entry=>{
   if(SPLINE_INFO)showSplineInfo(entry)
   if(this.map.getView().getProjection().getCode()!==entry.targetCode)return
   const wasActive=this.signature===entry.targetCode
   this.setSignature(this.zoomSupervisor.getSpline(entry.targetCode,entry.sourceCode)?entry.targetCode:'none')
   if(wasActive)for(const source of this.sources)source.changed()
  }})
  map.on('change:view',()=>{this.refreshQueue.reset();this.update()})
  this.update()
 }
 update(){
  const view=this.map.getView(),projection=view.getProjection(),code=projection.getCode()
  if(code==='EPSG:3857'){this.setSignature('none');return}
  const source=[...this.sources].find(s=>s.getProjection()?.getCode()==='EPSG:3857')
  if(!source){this.setSignature('none');return}
  this.zoomSupervisor.anticipateProjectionTranslation(code,source.getProjection().getCode()).catch(error=>console.error('Distortion spline preparation failed:',error))
  this.setSignature(this.zoomSupervisor.getSpline(code,source.getProjection().getCode())?code:'none')
 }
 setSignature(signature){
  if(this.signature===signature)return
  this.signature=signature
  for(const source of this.sources)source.changed()
 }
 // Sources take part through ZoomBandSource (zoom-band-source.js), whose tile
 // grid, key and tiles come from the methods below.
 addSource(source){
  if(this.sources.has(source))return
  this.sources.add(source);source.useReprojectionRefreshQueue?.(this.refreshQueue)
  this.update()
 }
 /** The step grid (quarter-zoom levels) standing for `grid` in `projection`. */
 stepGrid(projection,grid){
  this.stepGrids??=new WeakMap()
  let grids=this.stepGrids.get(grid);if(!grids){grids=new Map();this.stepGrids.set(grid,grids)}
  const code=projection.getCode()
  if(!grids.has(code))grids.set(code,new StepTileGrid(grid,this.zoomSupervisor.steps))
  return grids.get(code)
 }
 /** What a source's key adds: whether the spline its tiles are planned with
  * is ready (a tile waits for its plan, so the key only changes with it). */
 keySuffix(source){
  return `bands:${this.signature}|${this.zoomSupervisor.getSpline(this.signature,source.getProjection()?.getCode())?'ready':'pending'}`
 }
 /** The band tile for target tile z/x/y of `source`: planned in target space,
  * each band reprojected at its own zoom; null until the spline is ready (or
  * where the tile is known to have no valued pixel), when the source
  * reprojects the tile as a whole. */
 bandTile(source,z,x,y,pixelRatio,target){
  const src=source.getProjection(),supervisor=this.zoomSupervisor,spline=target&&src&&supervisor.getSpline(target.getCode(),src.getCode())
  if(!spline||equivalent(src,target))return null
  const coord=source.getTileCoordForTileUrlFunction([z,x,y],target);if(!coord)return null
  const srcCode=src.getCode(),code=target.getCode()
  const sourceGrid=source.getTileGridForProjection(src),targetGrid=source.getTileGridForProjection(target),size=toSize(targetGrid.getTileSize(z)),extent=targetGrid.getTileCoordExtent(coord),resolution=targetGrid.getResolution(z)
  const steps=supervisor.steps,id=supervisor.splineId(code,srcCode),minArea=MIN_LAYER_SHARE*REFERENCE_TILE**2*(extent[2]-extent[0])/size[0]*(extent[3]-extent[1])/size[1]
  // Masks are planned at the canvas's own density (exact band edges).
  const ratio=source.reprojectionPixelRatio?.(pixelRatio,z,targetGrid)??pixelRatio,width=Math.round(size[0]*ratio),height=Math.round(size[1]*ratio)
  // A known plan with no valued pixel: the source reprojects the tile as a whole.
  const request={extent,width,height,steps,minArea},key=BandSpans.key(id,request)
  if(this.spans.peek(key)===null)return null
  const reference=Math.log2(sourceGrid.getResolution(0)/resolution)+(targetGrid.phase?.(z)||0)
  const lookup=supervisor.sourceZoomLookup(code,srcCode,z,reference,sourceGrid.getMinZoom(),sourceGrid.getMaxZoom(),-MAX_LOOKUP_ZOOM*steps,MAX_LOOKUP_ZOOM*steps,steps)
  const zoomOf=band=>{const i=band-lookup.minBand;return i>=0&&i<lookup.zooms.length?lookup.zooms[i]:Math.max(sourceGrid.getMinZoom(),Math.min(sourceGrid.getMaxZoom(),Math.round(reference-band/steps)))}
  // The tile's passes, one per source zoom its pixels call for, each over the part of the
  // tile it draws (the first the base: all that is planned; the others through masks); a
  // tile with no valued pixel is one pass at OpenLayers' choice of zoom.
  const planPasses=spans=>{
   const pass=(zoom,keep)=>source.reprojectionPass(z,x,y,pixelRatio,target,{zoom,keep})
   if(!spans)return pass(null,null)
   const bands=new BandLayers({extent,resolution:(extent[2]-extent[0])/width,width,height,spans,zoomOf}),passes=[]
   let common=null
   bands.layers.forEach((layer,index)=>{
    const plan=pass(layer.zoom,bands.keep(layer));if(!plan)return
    common??=plan
    Object.assign(plan.passes[0],{mask:index?bands.mask(index):null,wanted:()=>index===0||bands.layerDemand(layer)<IN_VIEW,demand:()=>bands.layerDemand(layer)})
    passes.push(plan.passes[0])
   })
   return common&&{...common,passes}
  }
  const planner=async(signal,demand)=>planPasses(this.spans.peek(key)??await this.spans.plan(spline,key,request,{signal,demand}))
  const tile=new WarpTile([z,x,y],{planner,extent},{...source.tileOptions,transition:0})
  tile.attachRefreshQueue(source.reprojectionRefreshQueue)
  this.debugTiles?.add(new WeakRef(tile))
  tile.key=source.getKey();return tile
 }

}
