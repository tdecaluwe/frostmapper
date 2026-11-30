import {StepTileGrid} from './step-tile-grid.js'
import {StepTilePool} from './step-tile.js?v=sync-masks-v1'
import {equivalent} from 'ol/proj.js'
import {wrapAndSliceX} from 'ol/extent.js'
import {DistortionField} from './distortion.js?v=atlas-fast-v2'
import {ContourPlanner} from './contour-planner.js?v=shared-masks-v1'
import {SourceTileAssembler} from './source-assembler.js?v=canvas-memory-v1'
import {TileRefreshQueue} from './tile-refresh-queue.js?v=queued-reprojection-v1'
import {ZoomLevelSupervisor} from './zoom-level-supervisor.js?v=atlas-rework-v1'
import {BandTile} from './band-tile.js?v=band-aa-v1'
import {toSize} from 'ol/size.js'

// Prototype (?bandTiles=1): target tiles assembled band by band in target
// space (band-tile.js), planned with a target-coordinate contour atlas.
// ?atlasInfo=1: a fingerprint of each atlas snapshot (stage, paths, curves,
// checksum), to compare a device's atlas with another's.
const ATLAS_INFO=new URL(globalThis.location?.href??'http://localhost/').searchParams.get('atlasInfo')==='1'
let atlasInfo=null
function showAtlasInfo(entry){
 const data=entry.data;if(!data)return
 let curves=0,sum=0
 for(const path of data.paths)for(const curve of path.curves){curves++;for(let i=0;i<curve.length;i++)sum=(sum+Math.round(curve[i]*1e6)*(i+1))%1000000007}
 if(!atlasInfo){atlasInfo=document.createElement('pre');atlasInfo.style.cssText='position:fixed;left:4px;top:24px;z-index:9;margin:0;padding:3px 5px;background:#000c;color:#fff;font:10px/1.3 ui-monospace,monospace;pointer-events:none';document.body.append(atlasInfo)}
 const line=`${entry.coordinateProjection} ${entry.status} r${entry.revision}: ${data.paths.length} paths, ${curves} curves, #${sum}`
 const lines=(atlasInfo.textContent?atlasInfo.textContent.split('\n'):[]).filter(l=>!l.startsWith(entry.coordinateProjection+' '));lines.push(line);atlasInfo.textContent=lines.join('\n')
 console.info('Contour atlas',line)
}
export const BAND_TILES=new URL(globalThis.location?.href??'http://localhost/').searchParams.get('bandTiles')==='1'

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

// Owns shared projection-pair data and short-lived mask
// plans. The source adapter below owns OpenLayers integration for each layer.
export class ContourReprojection {
 constructor(map,{steps=4}={}){
  this.map=map;this.fields=new Map();this.sources=new Set();this.assemblers=new WeakMap();this.signature='none'
  this.planner=new ContourPlanner()
  // Refinements of loaded tiles (a source tile changing after the first
  // reprojection) share one main-thread budget across all band sources and
  // keep the current image visible until the redraw is ready.
  this.refreshQueue=new TileRefreshQueue({onUpdate:()=>map.render(),onError:error=>console.error('Tile refinement failed:',error)})
  this.zoomSupervisor=new ZoomLevelSupervisor({planClient:this.planner,steps,onAtlasChange:entry=>{
   if(ATLAS_INFO)showAtlasInfo(entry)
   if(this.map.getView().getProjection().getCode()!==entry.targetCode)return
   const wasActive=this.signature===entry.targetCode
   this.setSignature(this.zoomSupervisor.getAtlas(entry.targetCode,entry.sourceCode,'source')?entry.targetCode:'none')
   if(wasActive)for(const source of this.sources)source.changed()
  }})
  map.on('change:view',()=>{this.refreshQueue.reset();this.update()})
  this.update()
 }
 field(target,source){const key=`${target.getCode()}|${source.getCode()}`;if(!this.fields.has(key))this.fields.set(key,new DistortionField(target,source));return this.fields.get(key)}
 update(){
  const view=this.map.getView(),projection=view.getProjection(),code=projection.getCode()
  if(code==='EPSG:3857'){this.setSignature('none');return}
  const source=[...this.sources].find(s=>s.getProjection()?.getCode()==='EPSG:3857')
  if(!source){this.setSignature('none');return}
  this.zoomSupervisor.anticipateProjectionTranslation(code,source.getProjection().getCode(),'source').catch(error=>console.error('Source contour atlas preparation failed:',error))
  // Band tiles plan in target coordinates, from an atlas built in them.
  if(BAND_TILES)this.zoomSupervisor.anticipateProjectionTranslation(code,source.getProjection().getCode(),'target').catch(error=>console.error('Target contour atlas preparation failed:',error))
  if(this.zoomSupervisor.getAtlas(code,source.getProjection().getCode(),'source'))this.setSignature(code)
  else this.setSignature('none')
 }
 // Synchronous: a tile is always built from its final mask. Source masks plan
 // every contour (no minimum step): bands beyond a requester's zoom range are
 // clamped by the assembler, so one mask per source tile serves every target
 // tile and quarter step that uses it.
 sourcePlan(source,code,key,extent,width,height,minimumStep=-Infinity){
  const sourceCode=source.getProjection().getCode(),id=this.zoomSupervisor.atlasId(code,sourceCode,'source'),versionedKey=`${key}|atlas:${this.zoomSupervisor.getRevision(code,sourceCode,'source')}`
  return this.planner.plan(id,versionedKey,{extent,width,height,minimumStep},()=>splitTile(extent,width,height,minimumStep))
 }
 footprintPlan(source,code,z,sourceExtent,reference,steps){
  const sourceProjection=source.getProjection(),parts=wrapAndSliceX(sourceExtent.slice(),sourceProjection,true)
  if(!parts.length)return null
  const sourceGrid=source.getTileGridForProjection(sourceProjection),width=256,height=256
  let lowest=sourceGrid.getMaxZoom(),highest=sourceGrid.getMinZoom()
  // Only the footprint's band range is needed to choose source zooms. It is
  // found geometrically (no mask) and keyed by extent alone, so the quarter
  // steps sharing a footprint share it; bands beyond the source grid's zoom
  // range are clamped below, so no minimum step is needed either.
  const sourceCode=sourceProjection.getCode(),id=this.zoomSupervisor.atlasId(code,sourceCode,'source'),revision=this.zoomSupervisor.getRevision(code,sourceCode,'source')
  for(const extent of parts){
   const range=this.planner.bandRange(id,`range/${width}x${height}/${extent.map(value=>Math.round(value*1000)).join(',')}|atlas:${revision}`,{extent,width,height})
   if(!range)return null
   const bounds=this.zoomSupervisor.sourceZoomBoundsForBands(code,sourceCode,z,reference,range[0],range[1],sourceGrid.getMinZoom(),sourceGrid.getMaxZoom(),steps)
   lowest=Math.min(lowest,bounds.minimum);highest=Math.max(highest,bounds.maximum)
  }
  return {lowest,highest,requested:Math.min(sourceGrid.getMaxZoom(),lowest+(highest>lowest?1:0)),maximumZoom:Math.min(highest,lowest+2)}
 }
 setSignature(signature){
  if(this.signature===signature)return
  this.signature=signature
  for(const source of this.sources)source.changed()
 }
 addSource(source){
  if(this.sources.has(source))return
  this.sources.add(source);const original=source.getTile,originalKey=source.getKey,manager=this
  const originalInternal=source.getTileInternal
  const stepTiles=new StepTilePool(),stepGrids=new Map()
  const assembler=new SourceTileAssembler(source);this.assemblers.set(source,assembler)
  const originalGrid=source.getTileGridForProjection.bind(source)
  source.getTileGridForProjection=function(projection){
   if(equivalent(this.getProjection(),projection))return originalGrid(projection)
   const code=projection.getCode()
   if(!stepGrids.has(code))stepGrids.set(code,new StepTileGrid(originalGrid(projection),manager.zoomSupervisor.steps))
   return stepGrids.get(code)
  }
  // Masks are planned synchronously, so the key only changes with the atlas
  // itself; OL's tile cache and the assembled-source pools stay valid.
  source.getKey=function(){const sourceCode=this.getProjection()?.getCode();return `${originalKey.call(this)}|bands:${manager.signature}|atlas:${manager.zoomSupervisor.getRevision(manager.signature,sourceCode,'source')}${BAND_TILES?`/target:${manager.zoomSupervisor.getRevision(manager.signature,sourceCode,'target')}`:''}|${manager.zoomSupervisor.getAtlas(manager.signature,sourceCode,'source')?'ready':'pending'}`}
  source.useReprojectionRefreshQueue?.(this.refreshQueue)
  // Builds an unshared reprojection tile for one target coordinate.
  const build=function(z,x,y,pixelRatio,target,atlas,coord){
   const src=this.getProjection(),sourceGrid=this.getTileGridForProjection(src),targetGrid=this.getTileGridForProjection(target)
   const reference=Math.log2(sourceGrid.getResolution(0)/targetGrid.getResolution(z))+(targetGrid.phase?.(z)||0)
   const steps=atlas.steps||manager.zoomSupervisor.steps||1,selection={},zoomLookup=manager.zoomSupervisor.sourceZoomLookup(target.getCode(),src.getCode(),z,reference,sourceGrid.getMinZoom(),sourceGrid.getMaxZoom(),atlas.minStep??atlas.minQuarter??-80,atlas.maxStep??atlas.maxQuarter??80,steps)
   const selectZoom=sourceExtent=>{
    const result=manager.footprintPlan(this,target.getCode(),z,sourceExtent,reference,steps)
    if(!result)return undefined
    Object.assign(selection,result);return result.requested
   }
   const own=Object.prototype.hasOwnProperty.call(this,'getTileInternal')
   this.getTileInternal=function(sourceZ,sourceX,sourceY,ratio,projection){
    if(!Number.isFinite(selection.lowest))return originalInternal.call(this,sourceZ,sourceX,sourceY,ratio,projection)
    const sourceCoord=this.getTileCoordForTileUrlFunction([sourceZ,sourceX,sourceY],projection)
    if(!sourceCoord)return originalInternal.call(this,sourceZ,sourceX,sourceY,ratio,projection)
    const sourceExtent=sourceGrid.getTileCoordExtent(sourceCoord),sourceSize=sourceGrid.getTileSize(sourceZ),sourceWidth=typeof sourceSize==='number'?sourceSize:sourceSize[0],sourceHeight=typeof sourceSize==='number'?sourceSize:sourceSize[1],maximumZoom=selection.maximumZoom,sourceKey=`${sourceZ}/${sourceCoord[1]}/${sourceCoord[2]}/${sourceWidth}/${sourceHeight}`
    const sourcePlan=manager.sourcePlan(this,target.getCode(),sourceKey,sourceExtent,sourceWidth,sourceHeight)
    if(!sourcePlan.ready||!sourcePlan.spans)return originalInternal.call(this,sourceZ,sourceX,sourceY,ratio,projection)
    return assembler.getTile(sourceZ,sourceX,sourceY,ratio,projection,{spans:sourcePlan.spans,complete:sourcePlan.complete,reference,steps,zoomLookup,minimumZoom:selection.lowest,maximumZoom,original:originalInternal,cacheKey:this.getKey(),parentCacheKey:originalKey.call(this)})
   }
   try{return this.getTileAtSourceZoom(z,x,y,pixelRatio,target,undefined,undefined,undefined,selectZoom)}
   finally{if(own)this.getTileInternal=originalInternal;else delete this.getTileInternal}
  }
  // Band tiles: plan in target space, reproject each band at its own zoom.
  const bandTile=function(z,x,y,pixelRatio,target,coord){
   const src=this.getProjection(),srcCode=src.getCode(),code=target.getCode(),atlas=manager.zoomSupervisor.getAtlas(code,srcCode,'target')
   if(!atlas)return null
   const sourceGrid=this.getTileGridForProjection(src),targetGrid=this.getTileGridForProjection(target),size=toSize(targetGrid.getTileSize(z)),extent=targetGrid.getTileCoordExtent(coord),resolution=targetGrid.getResolution(z)
   const steps=atlas.steps||manager.zoomSupervisor.steps||1,id=manager.zoomSupervisor.atlasId(code,srcCode,'target'),revision=manager.zoomSupervisor.getRevision(code,srcCode,'target')
   // Masks are planned at the canvas's own density (exact band edges).
   const ratio=this.reprojectionPixelRatio?.(pixelRatio,z,targetGrid)??pixelRatio,width=Math.round(size[0]*ratio),height=Math.round(size[1]*ratio)
   const plan=manager.planner.plan(id,`band/${width}x${height}/${extent.map(value=>Math.round(value*1000)).join(',')}|atlas:${revision}`,{extent,width,height,minimumStep:-Infinity},()=>splitTile(extent,width,height,-Infinity))
   if(!plan.spans)return null
   const reference=Math.log2(sourceGrid.getResolution(0)/resolution)+(targetGrid.phase?.(z)||0)
   const lookup=manager.zoomSupervisor.sourceZoomLookup(code,srcCode,z,reference,sourceGrid.getMinZoom(),sourceGrid.getMaxZoom(),atlas.minStep??atlas.minQuarter??-80,atlas.maxStep??atlas.maxQuarter??80,steps)
   const zoomOf=band=>{const i=band-lookup.minBand;return i>=0&&i<lookup.zooms.length?lookup.zooms[i]:Math.max(sourceGrid.getMinZoom(),Math.min(sourceGrid.getMaxZoom(),Math.round(reference-band/steps)))}
   const tile=new BandTile([z,x,y],{
    extent,resolution:(extent[2]-extent[0])/width,width,height,spans:plan.spans,zoomOf,
    // An ordinary reprojection of this tile at a given source zoom, culled to
    // the triangles a band needs (the guard only chooses zoom and triangles).
    reprojected:(sourceZoom,keepTriangle)=>this.getTileAtSourceZoom(z,x,y,pixelRatio,target,sourceZoom,undefined,undefined,null,keepTriangle),
    onRefresh:()=>manager.map.render()
   },this.tileOptions)
   tile.key=this.getKey();return tile
  }
  source.getTile=function(z,x,y,pixelRatio,target){
   const src=this.getProjection(),atlas=target&&manager.zoomSupervisor.getAtlas(target.getCode(),src?.getCode(),'source')
   if(!atlas||!src||equivalent(src,target))return original.call(this,z,x,y,pixelRatio,target)
   const coord=this.getTileCoordForTileUrlFunction([z,x,y],target)
   if(!coord)return original.call(this,z,x,y,pixelRatio,target)
   if(BAND_TILES){const tile=bandTile.call(this,z,x,y,pixelRatio,target,coord);if(tile)return tile}
   const key=this.getKey(),steps=atlas.steps||manager.zoomSupervisor.steps||1,spatialKey=[target.getCode(),key,Math.floor(z/steps),x,y,pixelRatio].join('|')
   return stepTiles.wrap(build.call(this,z,x,y,pixelRatio,target,atlas,coord),[z,x,y],key,spatialKey)
  }
  this.update()
 }
}
