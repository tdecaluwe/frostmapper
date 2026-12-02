import {StepTileGrid} from './step-tile-grid.js'
import './step-preload.js?v=responsive-v7'
import {equivalent} from 'ol/proj.js'
import {ContourPlanner} from './contour-planner.js?v=worker-atlas-v1'
import {TileRefreshQueue} from './tile-refresh-queue.js?v=queued-reprojection-v1'
import {ZoomLevelSupervisor} from './zoom-level-supervisor.js?v=responsive-v7'
import {BandTile} from './band-tile.js?v=responsive-v7'
import {toSize} from 'ol/size.js'
import {BezierPath} from '../../../core/bezier_path.js'

// Contour reprojection: each reprojected target tile is assembled band by
// band in target space (band-tile.js), planned with a target-coordinate
// contour atlas: a band's pixels are reprojected at the source zoom its
// distortion calls for.
// ?atlasInfo=1: a fingerprint of each atlas snapshot (stage, paths, curves,
// checksum), to compare a device's atlas with another's.
const ATLAS_INFO=new URL(globalThis.location?.href??'http://localhost/').searchParams.get('atlasInfo')==='1'
let atlasInfo=null
function showAtlasInfo(entry){
 const data=entry.data;if(!data)return
 let curves=0,sum=0
 for(const path of data.paths)for(const curve of path.curves??new BezierPath(path.points).curves()){curves++;for(let i=0;i<curve.length;i++)sum=(sum+Math.round(curve[i]*1e6)*(i+1))%1000000007}
 if(!atlasInfo){atlasInfo=document.createElement('pre');atlasInfo.style.cssText='position:fixed;left:4px;top:24px;z-index:9;margin:0;padding:3px 5px;background:#000c;color:#fff;font:10px/1.3 ui-monospace,monospace;pointer-events:none';document.body.append(atlasInfo)}
 const line=`${entry.coordinateProjection} ${entry.status} r${entry.revision}: ${data.paths.length} paths, ${curves} curves, #${sum}`
 const lines=(atlasInfo.textContent?atlasInfo.textContent.split('\n'):[]).filter(l=>!l.startsWith(entry.coordinateProjection+' '));lines.push(line);atlasInfo.textContent=lines.join('\n')
 console.info('Contour atlas',line)
}
function splitTile(extent,width,height,minimumStep){
 const midX=(extent[0]+extent[2])/2,midY=(extent[1]+extent[3])/2,midPixelX=Math.floor(width/2),midPixelY=Math.floor(height/2)
 const parts=[
  {extent:[extent[0],midY,midX,extent[3]],width:midPixelX,height:midPixelY,offset:[0,0]},
  {extent:[midX,midY,extent[2],extent[3]],width:width-midPixelX,height:midPixelY,offset:[midPixelX,0]},
  {extent:[extent[0],extent[1],midX,midY],width:midPixelX,height:height-midPixelY,offset:[0,midPixelY]},
  {extent:[midX,extent[1],extent[2],midY],width:width-midPixelX,height:height-midPixelY,offset:[midPixelX,midPixelY]}
 ]
 return parts.map(part=>({
  offset:part.offset,
  request:{extent:part.extent,width:part.width,height:part.height,minimumStep},
  makeChildren:()=>splitTile(part.extent,part.width,part.height,minimumStep)
 }))
}

// Owns the projection-pair atlases and short-lived band plans. addSource
// adapts a tile source (OpenLayers integration).
export class ContourReprojection {
 constructor(map,{steps=4}={}){
  this.map=map;this.sources=new Set();this.signature='none'
  this.planner=new ContourPlanner()
  // Refinements of loaded tiles (a source tile changing after the first
  // reprojection) share one main-thread budget across all band sources and
  // keep the current image visible until the redraw is ready.
  this.refreshQueue=new TileRefreshQueue({onUpdate:()=>map.render(),onError:error=>console.error('Tile refinement failed:',error)})
  this.zoomSupervisor=new ZoomLevelSupervisor({planClient:this.planner,steps,onAtlasChange:entry=>{
   if(ATLAS_INFO)showAtlasInfo(entry)
   if(this.map.getView().getProjection().getCode()!==entry.targetCode)return
   const wasActive=this.signature===entry.targetCode
   this.setSignature(this.zoomSupervisor.getAtlas(entry.targetCode,entry.sourceCode)?entry.targetCode:'none')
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
  this.zoomSupervisor.anticipateProjectionTranslation(code,source.getProjection().getCode()).catch(error=>console.error('Contour atlas preparation failed:',error))
  this.setSignature(this.zoomSupervisor.getAtlas(code,source.getProjection().getCode())?code:'none')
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
 /** What a source's key adds: the atlas a tile was planned with (plans are
  * synchronous, so the key only changes with the atlas itself). */
 keySuffix(source){
  const supervisor=this.zoomSupervisor,sourceCode=source.getProjection()?.getCode()
  return `bands:${this.signature}|atlas:${supervisor.getRevision(this.signature,sourceCode)}|${supervisor.getAtlas(this.signature,sourceCode)?'ready':'pending'}`
 }
 /** The band tile for target tile z/x/y of `source`: planned in target space,
  * each band reprojected at its own zoom; null until the atlas (or the tile's
  * plan) is ready, when the source reprojects the tile as a whole. */
 bandTile(source,z,x,y,pixelRatio,target){
  const src=source.getProjection(),supervisor=this.zoomSupervisor,atlas=target&&src&&supervisor.getAtlas(target.getCode(),src.getCode())
  if(!atlas||equivalent(src,target))return null
  const coord=source.getTileCoordForTileUrlFunction([z,x,y],target);if(!coord)return null
  const srcCode=src.getCode(),code=target.getCode()
  const sourceGrid=source.getTileGridForProjection(src),targetGrid=source.getTileGridForProjection(target),size=toSize(targetGrid.getTileSize(z)),extent=targetGrid.getTileCoordExtent(coord),resolution=targetGrid.getResolution(z)
  const steps=atlas.steps||supervisor.steps||1,id=supervisor.atlasId(code,srcCode),revision=supervisor.getRevision(code,srcCode)
  // Masks are planned at the canvas's own density (exact band edges).
  const ratio=source.reprojectionPixelRatio?.(pixelRatio,z,targetGrid)??pixelRatio,width=Math.round(size[0]*ratio),height=Math.round(size[1]*ratio)
  const plan=this.planner.plan(id,`band/${width}x${height}/${extent.map(value=>Math.round(value*1000)).join(',')}|atlas:${revision}`,{extent,width,height,minimumStep:-Infinity},()=>splitTile(extent,width,height,-Infinity))
  if(!plan.spans)return null
  const reference=Math.log2(sourceGrid.getResolution(0)/resolution)+(targetGrid.phase?.(z)||0)
  const lookup=supervisor.sourceZoomLookup(code,srcCode,z,reference,sourceGrid.getMinZoom(),sourceGrid.getMaxZoom(),atlas.minStep??-80,atlas.maxStep??80,steps)
  const zoomOf=band=>{const i=band-lookup.minBand;return i>=0&&i<lookup.zooms.length?lookup.zooms[i]:Math.max(sourceGrid.getMinZoom(),Math.min(sourceGrid.getMaxZoom(),Math.round(reference-band/steps)))}
  const tile=new BandTile([z,x,y],{
   extent,resolution:(extent[2]-extent[0])/width,width,height,spans:plan.spans,zoomOf,
   // An ordinary reprojection of this tile at a band's source zoom, of the
   // band's box only (the whole tile for the base layer).
   reprojected:(sourceZoom,box,keep)=>source.reprojectedTile(z,x,y,pixelRatio,target,{zoom:sourceZoom,box,keep}),
   onRefresh:()=>this.map.render()
  },source.tileOptions)
  tile.key=source.getKey();return tile
 }

}
