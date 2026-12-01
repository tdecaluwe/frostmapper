import {registerMapInspection} from '../controls/map-inspection.js?v=seasonal-inspect-v1'
import {persistToggle} from '../state/persisted.js?v=app-state-v1'
import {layerMenu} from '../controls/layer-menus.js?v=layer-menus-v1'
import TileLayer from 'ol/layer/Tile.js'
import TileWMS from 'ol/source/TileWMS.js'
import VectorLayer from 'ol/layer/Vector.js'
import VectorSource from 'ol/source/Vector.js'
import Style from 'ol/style/Style.js'
import Stroke from 'ol/style/Stroke.js'
import Fill from 'ol/style/Fill.js'
import {transform,fromLonLat} from 'ol/proj.js'
import {guardReprojection} from './reprojection-budget.js?v=band-default-v1'
import {ParcelService,parcelDetails,PARCEL_PROJECTION,PARCEL_WMS} from '../cadastre/parcel-service.js?v=cadastre-v1'
import {ParcelPanel} from '../cadastre/parcel-panel.js?v=cadastre-v1'

export class CadastreLayer{
 constructor(map,{service=new ParcelService()}={}){
  this.map=map;this.service=service;this.parcels=[];this.generation=0
  const source=new TileWMS({url:PARCEL_WMS,projection:'EPSG:3857',params:{LAYERS:'eiendomsgrense,teig',VERSION:'1.3.0',FORMAT:'image/png',TRANSPARENT:true},crossOrigin:'anonymous',transition:0,wrapX:true,attributions:'<a href="https://www.kartverket.no/api-og-data/eiendomsdata/apent-tilgjengelige-data-og-tjenester">© Kartverket · Matrikkelen</a> (CC BY 4.0)'})
  guardReprojection(source)
  this.layer=new TileLayer({properties:{storageLabel:'Norway · Property boundaries'},source,visible:false,zIndex:20,cacheSize:256})
  this.selection=new VectorSource({wrapX:true});this.highlight=new VectorLayer({source:this.selection,zIndex:35,style:[new Style({stroke:new Stroke({color:'#fff',width:5})}),new Style({stroke:new Stroke({color:'#b02a83',width:2.5}),fill:new Fill({color:'rgba(176,42,131,.13)'})})]})
  map.addLayer(this.layer);map.addLayer(this.highlight);this.panel=new ParcelPanel(()=>this.clear())
  const label=document.createElement('label');this.input=document.createElement('input');this.input.type='checkbox';this.input.id='cadastre-toggle';label.append(this.input,' Norway · Property boundaries');layerMenu('property').append(label)
  this.input.addEventListener('change',()=>this.layer.setVisible(this.input.checked))
  persistToggle('layer:cadastre',this.input,{layer:this.layer})
  this.layer.on('change:visible',()=>{this.input.checked=this.layer.getVisible();if(!this.input.checked){this.clear();this.status.hidden=true}})
  // Errors stay in the layer controls; no repeated alerts during tile loading.
  this.status=document.createElement('small');this.status.className='cadastre-status';this.status.hidden=true;label.after(this.status)
  source.on('tileloaderror',()=>{if(this.layer.getVisible()){this.status.textContent='Property map unavailable. Click lookup can still be used.';this.status.hidden=false}})
  source.on('tileloadend',()=>{this.status.hidden=true})
  registerMapInspection(map,{root:this.panel.root,close:()=>this.clear(),inspect:event=>{
   if(!this.layer.getVisible())return false
   this.inspect(event.coordinate)
   return true
  }})
  map.on('change:view',()=>{this.cancel();if(this.parcels.length)this.draw();else this.panel.hide()})
  map.on('movestart',()=>{if(this.controller){this.cancel();if(!this.parcels.length)this.panel.hide()}})
 }
 cancel(){this.generation++;this.controller?.abort();this.controller=null}
 clear(){this.cancel();this.parcels=[];this.selection.clear();this.panel.hide()}
 async inspect(coordinate){
  this.clear();const generation=this.generation,controller=new AbortController();this.controller=controller
  try{
   const lonlat=transform(coordinate,this.map.getView().getProjection(),'EPSG:4326')
   lonlat[0]=((lonlat[0]+180)%360+360)%360-180
   if(!lonlat.every(Number.isFinite)||lonlat[0]<2||lonlat[0]>36||lonlat[1]<57||lonlat[1]>82){this.panel.message('No Norwegian parcel at this location.');return}
   const native=fromLonLat(lonlat,PARCEL_PROJECTION);this.panel.message('Loading parcel…')
   const features=await this.service.at(native,{signal:controller.signal})
   if(generation!==this.generation)return
   this.parcels=features
   if(!features.length){this.panel.message('No registered parcel found at this location.');return}
   this.choose(0)
  }catch(error){if(generation===this.generation&&!controller.signal.aborted)this.panel.message(error.name==='TimeoutError'?'Parcel lookup timed out. Tap the map to retry.':'Parcel lookup failed. Tap the map to retry.')}
  finally{if(this.controller===controller)this.controller=null}
 }
 choose(index){this.active=index;this.draw();this.panel.show(parcelDetails(this.parcels[index]),this.parcels,i=>this.choose(i),index)}
 draw(){
  this.selection.clear();const feature=this.parcels[this.active??0];if(!feature)return
  const copy=feature.clone();copy.setGeometry(feature.getGeometry().clone().transform(PARCEL_PROJECTION,this.map.getView().getProjection()));this.selection.addFeature(copy)
 }
}
export function addCadastreLayer(map){return new CadastreLayer(map)}
