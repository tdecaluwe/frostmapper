import Control from 'ol/control/Control.js'
import Feature from 'ol/Feature.js'
import Point from 'ol/geom/Point.js'
import {circular} from 'ol/geom/Polygon.js'
import VectorLayer from 'ol/layer/Vector.js'
import VectorSource from 'ol/source/Vector.js'
import {Style,Fill,Stroke,Circle as CircleStyle} from 'ol/style.js'
import {transform,getPointResolution} from 'ol/proj.js'
import {getDistance} from 'ol/sphere.js'

// Ground metres per pixel when the button zooms in on a fix: about zoom 16 at
// mid latitudes. The view only zooms in, never out, and further out when the
// fix is too inaccurate to show at this scale.
const TARGET_METRES_PER_PIXEL=2
const ROUND_TRIP_TOLERANCE_METRES=100

const ICON='<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><circle cx="12" cy="12" r="1" fill="currentColor"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/></svg>'

// The view coordinate of a longitude/latitude, or null where the projection
// can't show it (outside its extent, or not round-tripping, e.g. the far side
// of a polar projection).
export function viewCoordinate(lonLat,projection){
 try{
  const point=transform(lonLat,'EPSG:4326',projection)
  if(!point.every(Number.isFinite))return null
  const extent=projection.getExtent()
  if(extent&&(point[1]<extent[1]||point[1]>extent[3]||(!projection.canWrapX()&&(point[0]<extent[0]||point[0]>extent[2]))))return null
  const back=transform(point,projection,'EPSG:4326')
  if(!back.every(Number.isFinite)||getDistance(lonLat,back)>ROUND_TRIP_TOLERANCE_METRES)return null
  return point
 }catch{return null}
}

// "Go to my location": a button in the map controls bar. A press asks the
// browser for one position fix, centres the map on it and marks it with a dot
// and its accuracy circle. The mark follows projection changes and stays until
// the next press.
export class GeolocateControl extends Control{
 constructor({target,geolocation=globalThis.navigator?.geolocation}={}){
  const element=document.createElement('div');element.className='frost-geolocate ol-unselectable ol-control'
  super({element,target})
  this.geolocation=geolocation;this.fix=null;this.pending=false
  const button=document.createElement('button');button.type='button';button.innerHTML=ICON
  element.append(button);this.button=button;this.setStatus('idle')
  button.addEventListener('click',()=>this.locate())
  this.source=new VectorSource()
  this.layer=new VectorLayer({source:this.source,zIndex:60,updateWhileAnimating:true,updateWhileInteracting:true,style:feature=>feature.get('kind')==='accuracy'?ACCURACY_STYLE:POSITION_STYLE})
 }
 setMap(map){
  this.viewKey&&this.getMap()?.un('change:view',this.viewKey)
  this.getMap()?.removeLayer(this.layer)
  super.setMap(map)
  if(!map)return
  map.addLayer(this.layer)
  this.viewKey=()=>this.draw();map.on('change:view',this.viewKey)
 }
 setStatus(status,message){
  const titles={idle:'Go to my location',busy:'Finding your location…',found:'Go to my location',error:message}
  this.button.title=titles[status];this.button.setAttribute('aria-label',this.button.title)
  this.element.dataset.status=status
  if(status==='busy')this.button.setAttribute('aria-busy','true');else this.button.removeAttribute('aria-busy')
 }
 locate(){
  if(this.pending)return
  if(!this.geolocation){this.setStatus('error','Location is not available in this browser');return}
  this.pending=true;this.setStatus('busy')
  this.geolocation.getCurrentPosition(position=>{
   this.pending=false
   const {longitude,latitude,accuracy}=position.coords
   this.fix={lonLat:[longitude,latitude],accuracy:Number.isFinite(accuracy)?accuracy:0}
   this.draw()
   if(this.goTo())this.setStatus('found')
   else this.setStatus('error','Your location is outside this projection. Choose another projection to see it')
  },error=>{
   this.pending=false
   this.setStatus('error',error.code===1?'Location permission was denied':error.code===3?'Finding your location took too long. Try again':'Your location could not be found. Try again')
  },{enableHighAccuracy:true,timeout:20000,maximumAge:0})
 }
 // Centres the view on the fix, zooming in (only) so its accuracy circle fits.
 goTo(){
  const map=this.getMap(),view=map?.getView();if(!view||!this.fix)return false
  const projection=view.getProjection(),center=viewCoordinate(this.fix.lonLat,projection);if(!center)return false
  const size=map.getSize()??[256,256],pixels=Math.max(64,Math.min(...size)/2-32)
  const metresPerPixel=Math.max(TARGET_METRES_PER_PIXEL,this.fix.accuracy/pixels)
  const groundPerUnit=getPointResolution(projection,1,center,'m')
  const current=view.getResolution()
  const resolution=Number.isFinite(groundPerUnit)&&groundPerUnit>0?Math.min(current,metresPerPixel/groundPerUnit):current
  view.cancelAnimations()
  view.animate({center,resolution,duration:matchMedia?.('(prefers-reduced-motion: reduce)').matches?0:500})
  return true
 }
 // The position mark, in the current view projection.
 draw(){
  this.source.clear()
  const projection=this.getMap()?.getView().getProjection();if(!projection||!this.fix)return
  const center=viewCoordinate(this.fix.lonLat,projection);if(!center)return
  const features=[new Feature({kind:'position',geometry:new Point(center)})]
  if(this.fix.accuracy>0){
   const ring=circular(this.fix.lonLat,this.fix.accuracy,64)
   try{ring.transform('EPSG:4326',projection);if(ring.getCoordinates()[0].flat().every(Number.isFinite))features.unshift(new Feature({kind:'accuracy',geometry:ring}))}catch{}
  }
  this.source.addFeatures(features)
 }
}

const ACCURACY_STYLE=new Style({fill:new Fill({color:'rgba(21,120,156,.12)'}),stroke:new Stroke({color:'rgba(21,120,156,.5)',width:1})})
const POSITION_STYLE=new Style({image:new CircleStyle({radius:7,fill:new Fill({color:'#15789c'}),stroke:new Stroke({color:'#fff',width:2.5})})})
