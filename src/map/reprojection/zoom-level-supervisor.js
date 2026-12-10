import {SplinePreparer} from './spline-preparer.js?v=spline-v1'

// Owns the projection pairs' distortion splines (one build each, then
// 'ready') and announces each to the reprojection. It also fixes
// band-to-source zoom mappings per target zoom so panning cannot change a
// band’s translation.
export class ZoomLevelSupervisor {
 constructor({onSplineChange=()=>{},preparer=new SplinePreparer(),steps=4}={}){
  if(!Number.isInteger(steps)||steps<1)throw Error('Zoom-level steps must be a positive integer')
  this.onSplineChange=onSplineChange;this.preparer=preparer;this.steps=steps;this.entries=new Map()
 }
 key(targetCode,sourceCode,coordinateProjection='target'){return `${targetCode}|${sourceCode}|${coordinateProjection}|steps=${this.steps}`}
 splineId(targetCode,sourceCode,coordinateProjection='target'){return `${targetCode}:${sourceCode}:${coordinateProjection}`}
 register(targetCode,sourceCode='EPSG:3857',coordinateProjection='target'){
  const key=this.key(targetCode,sourceCode,coordinateProjection)
  if(!this.entries.has(key))this.entries.set(key,{key,targetCode,sourceCode,coordinateProjection,steps:this.steps,status:'registered',spline:null,promise:null,anticipated:false,translations:new Map(),zoomLookups:new Map()})
  return this.entries.get(key)
 }
 // Signal likely future need before a reprojection tile asks for its mask.
 anticipateProjectionTranslation(targetCode,sourceCode='EPSG:3857',coordinateProjection='target'){
  const entry=this.register(targetCode,sourceCode,coordinateProjection)
  entry.anticipated=true
  if(entry.promise||entry.status==='ready'||entry.status==='failed')return entry.promise
  entry.status='preparing'
  entry.promise=this.preparer.prepare(targetCode,sourceCode,coordinateProjection,this.steps).then(spline=>{
   entry.spline=spline;entry.status='ready';this.onSplineChange(entry);return spline
  },error=>{
   entry.status='failed';entry.error=error;this.onSplineChange(entry);throw error
  })
  entry.promise.catch(()=>{})
  return entry.promise
 }
 getSpline(targetCode,sourceCode='EPSG:3857',coordinateProjection='target'){
  return this.register(targetCode,sourceCode,coordinateProjection).spline
 }
 getStatus(targetCode,sourceCode='EPSG:3857',coordinateProjection='target'){
  return this.register(targetCode,sourceCode,coordinateProjection).status
 }
 referenceFor(targetCode,sourceCode,targetZoom,reference){
  const entry=this.register(targetCode,sourceCode),key=String(targetZoom)
  if(!entry.translations.has(key))entry.translations.set(key,reference)
  return entry.translations.get(key)
 }
 zoomCorrectionForBand(band,steps=this.steps){return Math.round(band/steps)}
 sourceZoomForBand(targetCode,sourceCode,targetZoom,reference,band,minimum,maximum,steps=this.steps){
  const fixedReference=this.referenceFor(targetCode,sourceCode,targetZoom,reference)
  return Math.max(minimum,Math.min(maximum,Math.round(fixedReference-band/steps)))
 }
 sourceZoomLookup(targetCode,sourceCode,targetZoom,reference,minimum,maximum,minBand,maxBand,steps=this.steps){
  const entry=this.register(targetCode,sourceCode),fixedReference=this.referenceFor(targetCode,sourceCode,targetZoom,reference),key=[targetZoom,fixedReference,minimum,maximum,minBand,maxBand,steps].join('/');let lookup=entry.zoomLookups.get(key)
  if(!lookup){
   const zooms=new Int16Array(maxBand-minBand+1)
   for(let band=minBand;band<=maxBand;band++)zooms[band-minBand]=Math.max(minimum,Math.min(maximum,Math.round(fixedReference-band/steps)))
   lookup={minBand,maxBand,zooms};entry.zoomLookups.set(key,lookup)
  }
  return lookup
 }
}
