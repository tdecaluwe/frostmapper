import {StepTileGrid} from './step-tile-grid.js'
import {StepTile,StepTilePool} from './step-tile.js'
import {equivalent} from 'ol/proj.js'
import {wrapAndSliceX} from 'ol/extent.js'
import {DistortionField} from './distortion.js?v=atlas-fast-v2'
import {ContourPlanClient} from './contour-plan-client.js?v=antarctica-v1'
import {SourceTileAssembler} from './source-assembler.js?v=transparent-detail-v1'
import {TileRefreshQueue} from './tile-refresh-queue.js?v=queued-reprojection-v1'
import {CooperativeTasks} from './cooperative-tasks.js'
import {ZoomLevelSupervisor} from './zoom-level-supervisor.js?v=antarctica-v1'

function eachSpan(spans,callback){
 if(ArrayBuffer.isView(spans)){for(let i=0;i<spans.length;i+=4)callback(spans[i],spans[i+1],spans[i+2],spans[i+3]);return}
 for(const span of spans)callback(span.x,span.y,span.width,span.band)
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

// Owns shared projection-pair data and short-lived mask
// plans. The source adapter below owns OpenLayers integration for each layer.
export class ContourReprojection {
 constructor(map,{steps=4}={}){
  this.map=map;this.fields=new Map();this.sources=new Set();this.assemblers=new WeakMap();this.signature='none'
  this.planWorker=new ContourPlanClient()
  // Refinements of loaded tiles (detail arriving for an assembled source) and
  // rebuilds of tiles whose contour plans completed share one main-thread
  // budget across all band sources. Both keep the current image visible.
  this.refreshQueue=new TileRefreshQueue({onUpdate:()=>map.render(),onError:error=>console.error('Tile refinement failed:',error)})
  this.rebuilds=new CooperativeTasks({run:shell=>shell.rebuild?.(),onError:error=>console.error('Tile rebuild failed:',error)})
  this.zoomSupervisor=new ZoomLevelSupervisor({planClient:this.planWorker,steps,onAtlasChange:entry=>{
   if(this.map.getView().getProjection().getCode()!==entry.targetCode)return
   const wasActive=this.signature===entry.targetCode
   this.setSignature(this.zoomSupervisor.getAtlas(entry.targetCode,entry.sourceCode,entry.coordinateProjection)?entry.targetCode:'none')
   if(wasActive)for(const source of this.sources)source.changed()
  }})
  map.on('change:view',()=>{this.refreshQueue.reset();this.rebuilds.clear();this.update()})
  this.update()
 }
 field(target,source){const key=`${target.getCode()}|${source.getCode()}`;if(!this.fields.has(key))this.fields.set(key,new DistortionField(target,source));return this.fields.get(key)}
 update(){
  const view=this.map.getView(),projection=view.getProjection(),code=projection.getCode()
  if(code==='EPSG:3857'){this.setSignature('none');return}
  const source=[...this.sources].find(s=>s.getProjection()?.getCode()==='EPSG:3857')
  if(!source){this.setSignature('none');return}
  this.zoomSupervisor.anticipateProjectionTranslation(code,source.getProjection().getCode(),'source').catch(error=>console.error('Source contour atlas preparation failed:',error))
  if(this.zoomSupervisor.getAtlas(code,source.getProjection().getCode(),'source'))this.setSignature(code)
  else this.setSignature('none')
 }
 // `waits` collects plans that are still being prepared; a tile built from
 // them is rebuilt when they finish instead of invalidating every tile.
 sourcePlan(source,code,key,extent,width,height,minimumStep,waits=null){
  const sourceCode=source.getProjection().getCode(),id=this.zoomSupervisor.atlasId(code,sourceCode,'source'),versionedKey=`${key}|atlas:${this.zoomSupervisor.getRevision(code,sourceCode,'source')}`
  const plan=this.planWorker.peek(id,versionedKey)??this.planWorker.enqueue(id,versionedKey,()=>({extent,width,height,minimumStep}),()=>splitTile(extent,width,height,minimumStep))
  if(waits&&!plan.complete&&this.planWorker.pending.has(`${id}|${versionedKey}`))waits.add(`${id}|${versionedKey}`)
  return plan
 }
 footprintPlan(source,code,z,coord,sourceExtent,reference,minimumStep,steps,waits=null){
  const sourceProjection=source.getProjection(),parts=wrapAndSliceX(sourceExtent.slice(),sourceProjection,true)
  if(!parts.length)return null
  const sourceGrid=source.getTileGridForProjection(sourceProjection),width=256,height=256
  let lowest=sourceGrid.getMaxZoom(),highest=sourceGrid.getMinZoom()
  const plans=parts.map((extent,part)=>{
   const extentKey=extent.map(value=>Math.round(value*1000)).join(','),key=`footprint/${z}/${coord[1]}/${coord[2]}/${width}x${height}/s${minimumStep}/${part}/${extentKey}`
   return this.sourcePlan(source,code,key,extent,width,height,minimumStep,waits)
  })
  if(plans.some(planned=>!planned?.ready||!planned.complete||!planned.spans))return null
  for(const planned of plans){
   let minBand=Infinity,maxBand=-Infinity
   eachSpan(planned.spans,(_x,_y,_width,band)=>{minBand=Math.min(minBand,band);maxBand=Math.max(maxBand,band)})
   if(minBand!==Infinity){
    const bounds=this.zoomSupervisor.sourceZoomBoundsForBands(code,sourceProjection.getCode(),z,reference,minBand,maxBand,sourceGrid.getMinZoom(),sourceGrid.getMaxZoom(),steps)
    lowest=Math.min(lowest,bounds.minimum);highest=Math.max(highest,bounds.maximum)
   }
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
  // Plan completion is tracked per tile (see build), so the key only changes
  // with the atlas itself. This keeps OL's tile cache and the assembled-source
  // pools valid while masks stream in.
  source.getKey=function(){const sourceCode=this.getProjection()?.getCode();return `${originalKey.call(this)}|bands:${manager.signature}|atlas:${manager.zoomSupervisor.getRevision(manager.signature,sourceCode,'source')}|${manager.zoomSupervisor.getAtlas(manager.signature,sourceCode,'source')?'ready':'pending'}`}
  source.useReprojectionRefreshQueue?.(this.refreshQueue)
  // Builds an unshared reprojection tile for one target coordinate. Plans that
  // were still being prepared are added to `waits`.
  const build=function(z,x,y,pixelRatio,target,atlas,coord,waits){
   const src=this.getProjection(),sourceGrid=this.getTileGridForProjection(src),targetGrid=this.getTileGridForProjection(target)
   const reference=Math.log2(sourceGrid.getResolution(0)/targetGrid.getResolution(z))+(targetGrid.phase?.(z)||0)
   const steps=atlas.steps||manager.zoomSupervisor.steps||1,minimumStep=(reference-sourceGrid.getMaxZoom())*steps,selection={},zoomLookup=manager.zoomSupervisor.sourceZoomLookup(target.getCode(),src.getCode(),z,reference,sourceGrid.getMinZoom(),sourceGrid.getMaxZoom(),atlas.minStep??atlas.minQuarter??-80,atlas.maxStep??atlas.maxQuarter??80,steps)
   const selectZoom=sourceExtent=>{
    const result=manager.footprintPlan(this,target.getCode(),z,coord,sourceExtent,reference,minimumStep,steps,waits)
    if(!result)return undefined
    Object.assign(selection,result);return result.requested
   }
   const own=Object.prototype.hasOwnProperty.call(this,'getTileInternal')
   this.getTileInternal=function(sourceZ,sourceX,sourceY,ratio,projection){
    if(!Number.isFinite(selection.lowest))return originalInternal.call(this,sourceZ,sourceX,sourceY,ratio,projection)
    const sourceCoord=this.getTileCoordForTileUrlFunction([sourceZ,sourceX,sourceY],projection)
    if(!sourceCoord)return originalInternal.call(this,sourceZ,sourceX,sourceY,ratio,projection)
    const sourceExtent=sourceGrid.getTileCoordExtent(sourceCoord),sourceSize=sourceGrid.getTileSize(sourceZ),sourceWidth=typeof sourceSize==='number'?sourceSize:sourceSize[0],sourceHeight=typeof sourceSize==='number'?sourceSize:sourceSize[1],maximumZoom=selection.maximumZoom,sourceMinimumStep=(reference-maximumZoom)*steps,sourceKey=`${sourceZ}/${sourceCoord[1]}/${sourceCoord[2]}/${sourceWidth}/${sourceHeight}/s${sourceMinimumStep}`
    const sourcePlan=manager.sourcePlan(this,target.getCode(),sourceKey,sourceExtent,sourceWidth,sourceHeight,sourceMinimumStep,waits)
    if(!sourcePlan.ready||!sourcePlan.spans)return originalInternal.call(this,sourceZ,sourceX,sourceY,ratio,projection)
    return assembler.getTile(sourceZ,sourceX,sourceY,ratio,projection,{spans:sourcePlan.spans,complete:sourcePlan.complete,reference,steps,zoomLookup,minimumZoom:selection.lowest,maximumZoom,original:originalInternal,cacheKey:this.getKey(),parentCacheKey:originalKey.call(this)})
   }
   try{return this.getTileAtSourceZoom(z,x,y,pixelRatio,target,undefined,undefined,undefined,selectZoom)}
   finally{if(own)this.getTileInternal=originalInternal;else delete this.getTileInternal}
  }
  source.getTile=function(z,x,y,pixelRatio,target){
   const src=this.getProjection(),atlas=target&&manager.zoomSupervisor.getAtlas(target.getCode(),src?.getCode(),'source')
   if(!atlas||!src||equivalent(src,target))return original.call(this,z,x,y,pixelRatio,target)
   const coord=this.getTileCoordForTileUrlFunction([z,x,y],target)
   if(!coord)return original.call(this,z,x,y,pixelRatio,target)
   const key=this.getKey(),steps=atlas.steps||manager.zoomSupervisor.steps||1,spatialKey=[target.getCode(),key,Math.floor(z/steps),x,y,pixelRatio].join('|'),waits=new Set()
   const shell=stepTiles.wrap(build.call(this,z,x,y,pixelRatio,target,atlas,coord,waits),[z,x,y],key,spatialKey,{onStale:stale=>manager.rebuilds.add(stale),deferred:waits.size>0})
   if(!(shell instanceof StepTile))return shell
   // A drawn shell is rebuilt lazily, when next drawn, keeping its image until
   // the replacement has loaded. A waiting shell is rebuilt promptly once OL
   // has requested it, or when it is first requested.
   const watch=plans=>shell.watch(plans.size?manager.planWorker.watch(plans,()=>{shell.invalidate();if(!shell.unpublished)manager.map.render();else if(shell.requested)manager.rebuilds.add(shell)}):null)
   shell.rebuild=()=>{
    if(!shell.payload||this.getKey()!==key)return
    const current=manager.zoomSupervisor.getAtlas(target.getCode(),src.getCode(),'source')
    if(!current)return
    const plans=new Set(),tile=build.call(this,z,x,y,pixelRatio,target,current,coord,plans),payload=stepTiles.acquire(tile,spatialKey)
    if(!payload){tile?.release?.();return}
    watch(plans);shell.retarget(payload,{deferred:plans.size>0})
   }
   watch(waits)
   return shell
  }
  this.update()
 }
}
