import {ContourAtlasPreparer} from './contour-atlas-preparer.js?v=antarctica-v1'
import {get as getProjection} from 'ol/proj.js'
import {invertAtlas} from './atlas-inversion.js?v=band-tiles-v1'

// Owns projection-pair atlas lifecycles and announces each usable snapshot to
// the contour planner. It also fixes band-to-source zoom mappings per target
// zoom so panning cannot change a band’s translation.
export class ZoomLevelSupervisor {
 constructor({planClient,onAtlasChange=()=>{},preparer=new ContourAtlasPreparer(),steps=4,deriveTarget=false}={}){
  if(!Number.isInteger(steps)||steps<1)throw Error('Zoom-level steps must be a positive integer')
  this.planClient=planClient;this.onAtlasChange=onAtlasChange;this.preparer=preparer;this.steps=steps;this.entries=new Map();this.deriveTarget=deriveTarget
 }
 key(targetCode,sourceCode,coordinateProjection){return `${targetCode}|${sourceCode}|${coordinateProjection}|steps=${this.steps}`}
 atlasId(targetCode,sourceCode,coordinateProjection){return `${targetCode}:${sourceCode}:${coordinateProjection}:steps-${this.steps}`}
 register(targetCode,sourceCode='EPSG:3857',coordinateProjection='source'){
  const key=this.key(targetCode,sourceCode,coordinateProjection)
  if(!this.entries.has(key))this.entries.set(key,{key,targetCode,sourceCode,coordinateProjection,steps:this.steps,status:'registered',data:null,revision:0,promise:null,anticipated:false,translations:new Map(),zoomLookups:new Map()})
  return this.entries.get(key)
 }
 // Signal likely future need before a reprojection tile asks for its mask.
 anticipateProjectionTranslation(targetCode,sourceCode='EPSG:3857',coordinateProjection='source'){
  const entry=this.register(targetCode,sourceCode,coordinateProjection)
  entry.anticipated=true
  if(entry.promise||entry.status==='ready'||entry.status==='failed')return entry.promise
  entry.status='preparing'
  const onUpdate=(data,stage)=>{
   entry.data=data;entry.revision++;entry.status=stage==='complete'?'ready':'refining'
   this.planClient?.register(this.atlasId(targetCode,sourceCode,coordinateProjection),data)
   if(this.deriveTarget&&coordinateProjection==='source')this.deriveTargetAtlas(entry,stage)
   this.onAtlasChange(entry,stage)
  }
  entry.promise=this.preparer.prepare(targetCode,sourceCode,coordinateProjection,this.steps,onUpdate).then(data=>{
   entry.data=data;entry.status='ready';return data
  }).catch(error=>{
   entry.status='failed';entry.error=error;this.onAtlasChange(entry,'failed');throw error
  })
  entry.promise.catch(()=>{})
  return entry.promise
 }
 // The target-coordinate atlas follows each source snapshot, inverted
 // (atlas-inversion.js) rather than built: building in target coordinates
 // needs the target's inverse transform at every sample.
 deriveTargetAtlas(sourceEntry,stage){
  const {targetCode,sourceCode}=sourceEntry,entry=this.register(targetCode,sourceCode,'target')
  try{entry.data=invertAtlas(sourceEntry.data,getProjection(sourceCode),getProjection(targetCode))}catch(error){console.error('Contour atlas inversion failed:',error);return}
  entry.revision++;entry.status=sourceEntry.status
  this.planClient?.register(this.atlasId(targetCode,sourceCode,'target'),entry.data)
  this.onAtlasChange(entry,stage)
 }
 getAtlas(targetCode,sourceCode='EPSG:3857',coordinateProjection='source'){
  return this.register(targetCode,sourceCode,coordinateProjection).data
 }
 getRevision(targetCode,sourceCode='EPSG:3857',coordinateProjection='source'){
  return this.register(targetCode,sourceCode,coordinateProjection).revision
 }
 getStatus(targetCode,sourceCode='EPSG:3857',coordinateProjection='source'){
  return this.register(targetCode,sourceCode,coordinateProjection).status
 }
 referenceFor(targetCode,sourceCode,targetZoom,reference){
  const entry=this.register(targetCode,sourceCode,'source'),key=String(targetZoom)
  if(!entry.translations.has(key))entry.translations.set(key,reference)
  return entry.translations.get(key)
 }
 zoomCorrectionForBand(band,steps=this.steps){return Math.round(band/steps)}
 sourceZoomForBand(targetCode,sourceCode,targetZoom,reference,band,minimum,maximum,steps=this.steps){
  const fixedReference=this.referenceFor(targetCode,sourceCode,targetZoom,reference)
  return Math.max(minimum,Math.min(maximum,Math.round(fixedReference-band/steps)))
 }
 sourceZoomBoundsForBands(targetCode,sourceCode,targetZoom,reference,minBand,maxBand,minimum,maximum,steps=this.steps){
  const fixedReference=this.referenceFor(targetCode,sourceCode,targetZoom,reference),low=Math.max(minimum,Math.min(maximum,Math.round(fixedReference-maxBand/steps))),high=Math.max(minimum,Math.min(maximum,Math.round(fixedReference-minBand/steps)))
  return {minimum:Math.min(low,high),maximum:Math.max(low,high)}
 }
 sourceZoomLookup(targetCode,sourceCode,targetZoom,reference,minimum,maximum,minBand,maxBand,steps=this.steps){
  const entry=this.register(targetCode,sourceCode,'source'),fixedReference=this.referenceFor(targetCode,sourceCode,targetZoom,reference),key=[targetZoom,fixedReference,minimum,maximum,minBand,maxBand,steps].join('/');let lookup=entry.zoomLookups.get(key)
  if(!lookup){
   const zooms=new Int16Array(maxBand-minBand+1)
   for(let band=minBand;band<=maxBand;band++)zooms[band-minBand]=Math.max(minimum,Math.min(maximum,Math.round(fixedReference-band/steps)))
   lookup={minBand,maxBand,zooms};entry.zoomLookups.set(key,lookup)
  }
  return lookup
 }
}
