import {registerMapInspection} from '../controls/map-inspection.js?v=seasonal-inspect-v1'
import {persistToggle} from '../state/persisted.js?v=app-state-v1'
import {layerMenu} from '../controls/layer-menus.js?v=layer-menus-v1'
import VectorLayer from 'ol/layer/Vector.js'
import VectorSource from 'ol/source/Vector.js'
import Cluster from 'ol/source/Cluster.js'
import Feature from 'ol/Feature.js'
import Point from 'ol/geom/Point.js'
import Style from 'ol/style/Style.js'
import Circle from 'ol/style/Circle.js'
import Fill from 'ol/style/Fill.js'
import Stroke from 'ol/style/Stroke.js'
import Text from 'ol/style/Text.js'
import {fromLonLat} from 'ol/proj.js'
import {PropertyPanel} from '../properties/panel.js?v=finn-abroad-v1'
import {filterProperty,hectaresFromSlider,snowDecision} from '../properties/filters.js?v=property-locations-v1'
const node=(tag,text)=>{const e=document.createElement(tag);if(text)e.textContent=text;return e}
export class PropertyListingsLayer{
 constructor(map,{snowLayer,cadastre,url=new URL('../../../data/properties.geojson.gz',import.meta.url)}={}){
  Object.assign(this,{map,cadastre,url,snowLayer});this.features=[];this.byId=new Map();this.styles=new Map();this.filters={minimumHa:1,minimumDays:0,includeUnknown:false};this.depth=snowLayer.minimumDepth??0;this.source=new VectorSource({wrapX:true})
  this.layer=new VectorLayer({properties:{storageLabel:'Property listings · FINN'},source:new Cluster({source:this.source,distance:30}),zIndex:45,visible:false,style:f=>this.style(f)});map.addLayer(this.layer)
  this.panel=new PropertyPanel({onClose:()=>{this.selected=null;this.panel.hide()},onSnow:()=>this.showSnowLayer(),onParcel:()=>{if(!this.selected||!cadastre)return;cadastre.layer.setVisible(true);cadastre.inspect(fromLonLat(this.selected.geometry.coordinates,map.getView().getProjection()));this.panel.hide()}})
  this.controls();snowLayer.source.on(['season-pixels','change'],()=>{this.depth=snowLayer.minimumDepth;this.cm.value=String(this.depth);this.schedule()});map.on('moveend',()=>{if(this.layer.getVisible())this.schedule()});map.on('change:view',()=>this.schedule())
  registerMapInspection(map,{root:this.panel.root,close:()=>{this.selected=null;this.panel.hide()},inspect:event=>{
   if(!this.layer.getVisible())return false
   const hit=map.forEachFeatureAtPixel(event.pixel,f=>f,{layerFilter:l=>l===this.layer,hitTolerance:8})
   if(!hit)return false
   this.hitIds=hit.get('features').map(f=>f.get('listingId'))
   this.select(this.hitIds[0])
   return true
  }})
 }
 controls(){
  const row=node('div');row.className='trek-row';const label=node('label');this.toggle=node('input');this.toggle.type='checkbox';this.toggle.id='properties-toggle';label.append(this.toggle,' Property listings · FINN');const show=node('button','↗');show.type='button';show.title='Show property listings';row.append(label,show)
  this.box=node('div');this.box.className='properties-controls';this.box.hidden=true;this.status=node('small');this.status.setAttribute('role','status')
  const area=node('label');area.textContent='Minimum land area ';this.areaOutput=node('output','1 ha');area.append(this.areaOutput);this.area=node('input');Object.assign(this.area,{type:'range',min:'0',max:'300',step:'1',value:'0',id:'properties-area'});this.area.setAttribute('aria-label','Minimum land area in hectares, logarithmic scale')
  const snow=node('label');snow.textContent='Minimum snow season ';this.daysOutput=node('output','Any');snow.append(this.daysOutput);this.days=node('input');Object.assign(this.days,{type:'range',min:'0',max:'365',step:'1',value:'0',id:'properties-days'});this.days.setAttribute('aria-label','Minimum snow-season length in days')
  const depthLabel=node('label','Minimum snow depth');this.cm=node('select');this.cm.id='properties-depth';this.cm.setAttribute('aria-label','Minimum snow depth for property filter');for(const n of [0,5,10,15,20]){const o=node('option',n?`≥ ${n} cm`:'> 0 cm');o.value=String(n);this.cm.append(o)}this.cm.value=String(this.depth);depthLabel.append(this.cm)
  const unknown=node('label');this.unknown=node('input');this.unknown.type='checkbox';unknown.append(this.unknown,' Include unknown snow data')
  const note=node('small','Advertised plot area can include shared land. Snow filtering samples the existing snow layer’s loaded tile pixels. Lighter dashed markers have estimated locations.');this.box.append(area,this.area,snow,this.days,depthLabel,unknown,this.status,note);layerMenu('property').append(row,this.box)
  this.toggle.onchange=()=>{this.layer.setVisible(this.toggle.checked);this.box.hidden=!this.toggle.checked;this.useSnowData();if(this.toggle.checked)this.load();else{this.panel.hide()}}
  show.onclick=async()=>{this.toggle.checked=true;this.layer.setVisible(true);this.box.hidden=false;this.useSnowData();save();await this.load();if(this.source.getFeatures().length)mapFit(this.map,this.source.getExtent())}
  const change=()=>{this.filters.minimumHa=hectaresFromSlider(this.area.value);this.filters.minimumDays=Number(this.days.value);this.filters.includeUnknown=this.unknown.checked;this.depth=Number(this.cm.value);if(this.snowLayer.minimumDepth!==this.depth)this.snowLayer.setMinimumDepth(this.depth);this.useSnowData();this.areaOutput.textContent=`${this.filters.minimumHa.toLocaleString(undefined,{maximumFractionDigits:1})} ha`;this.daysOutput.textContent=this.filters.minimumDays?`${this.filters.minimumDays} days`:'Any';this.schedule()}
  this.area.oninput=()=>{change();save()};this.days.oninput=()=>{change();save()};this.cm.onchange=change;this.unknown.onchange=()=>{change();save()}
  // Filters and visibility persist; the depth belongs to the snow layer.
  const save=persistToggle('layer:properties',this.toggle,{layer:this.layer,extra:{read:()=>({area:Number(this.area.value),days:Number(this.days.value),unknown:this.unknown.checked}),apply:state=>{
   if(Number.isFinite(state.area))this.area.value=String(state.area)
   if(Number.isFinite(state.days))this.days.value=String(state.days)
   if(typeof state.unknown==='boolean')this.unknown.checked=state.unknown
   change()
  }}})
 }
 async load(){
  if(this.loaded){this.rebuild();return}if(this.loading)return this.loading
  this.status.textContent='Loading property listings…'
  this.loading=(async()=>{
   const r=await fetch(this.url,{cache:'no-cache'});if(!r.ok)throw new Error(`Property feed HTTP ${r.status}`)
   const data=this.url.pathname.endsWith('.gz')?await new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).json():await r.json()
   if(data.type!=='FeatureCollection'||!Array.isArray(data.features))throw new Error('Invalid property feed')
   this.metadata=data.metadata;this.features=data.features.filter(f=>f.geometry?.type==='Point'&&f.geometry.coordinates?.length===2&&f.geometry.coordinates.every(Number.isFinite)&&!(f.geometry.coordinates[0]===0&&f.geometry.coordinates[1]===0)&&typeof f.id==='string');this.byId=new Map(this.features.map(f=>[f.id,f]));this.loaded=true;this.rebuild()
  })().catch(e=>{this.status.textContent=`Property listings unavailable: ${e.message}`}).finally(()=>{this.loading=null});return this.loading
 }
 schedule(){clearTimeout(this.timer);this.timer=setTimeout(()=>this.rebuild(),100)}
 rebuild(){
  if(!this.loaded||!this.layer.getVisible())return
  const projection=this.map.getView().getProjection(),display=[];let pending=0,matched=0
  for(const f of this.features){const record=this.filters.minimumDays>0?this.snowLayer.sampleSeasonLength(f.geometry.coordinates):null,areaMatch=filterProperty(f.properties,{...this.filters,minimumDays:0},record);if(areaMatch&&this.filters.minimumDays&&snowDecision(record,this.filters.minimumDays)===null)pending++
   if(!filterProperty(f.properties,this.filters,record))continue
   const point=fromLonLat(f.geometry.coordinates,projection);if(!point.every(Number.isFinite))continue
   const feature=new Feature({geometry:new Point(point),listingId:f.id,locationEstimated:Boolean(f.properties.locationEstimated),unknown:snowDecision(record,this.filters.minimumDays)===null});display.push(feature);matched++
  }
  this.source.clear();this.source.addFeatures(display)
  const sourceMeta=this.metadata?.sources??[],unlocated=sourceMeta.reduce((n,s)=>n+(s.unlocated??0),0),estimatedCount=sourceMeta.reduce((n,s)=>n+(s.estimatedLocations??0),0),enriched=sourceMeta.reduce((n,s)=>n+(s.enriched??0),0),updated=this.metadata?.generatedAt
  this.status.textContent=`${matched.toLocaleString()} / ${this.features.length.toLocaleString()} listings${estimatedCount?` · ${estimatedCount} estimated locations`:''}${unlocated?` · ${unlocated} without location omitted`:''}${pending?` · ${pending.toLocaleString()} snow estimates pending/unavailable`:''}${updated?` · updated ${new Date(updated).toLocaleString()}`:''}${enriched<this.features.length?` · ${enriched.toLocaleString()} detailed listings enriched`:''}`
  if(this.selected&&!this.panel.root.hidden)this.panel.updateSnow(this.snowLayer.sampleSeasonLength(this.selected.geometry.coordinates),this.depth)
 }

 select(id){
  this.selected=this.byId.get(id);if(!this.selected)return
  const choices=(this.hitIds??[id]).map(id=>this.byId.get(id)).filter(Boolean);this.panel.show(this.selected,choices,id=>this.select(id),this.snowLayer.sampleSeasonLength(this.selected.geometry.coordinates),this.depth)
 }
 // The filter needs snow data, not the snow layer on screen.
 useSnowData(){this.snowLayer.useData?.(this,this.toggle.checked&&this.filters.minimumDays>0)}
 showSnowLayer(){
  if(!this.snowLayer.toggle.checked){this.snowLayer.toggle.checked=true;this.snowLayer.enable()}
 }

 style(feature){
  const members=feature.get('features'),count=members.length,unknown=members.every(f=>f.get('unknown')),estimated=members.some(f=>f.get('locationEstimated')),key=`${count}/${unknown}/${estimated}`
  if(!this.styles.has(key))this.styles.set(key,new Style({image:new Circle({radius:count>1?13:7,fill:new Fill({color:unknown?'#777':estimated?'#d49443':'#b45718'}),stroke:new Stroke({color:'white',width:2,lineDash:estimated?[2,2]:undefined})}),text:count>1?new Text({text:String(count),fill:new Fill({color:'white'}),font:'bold 11px system-ui'}):undefined}))
  return this.styles.get(key)
 }
}
function mapFit(map,extent){if(extent.every(Number.isFinite))map.getView().fit(extent,{size:map.getSize(),padding:[55,60,55,25],maxZoom:14,duration:250})}
export function addPropertyListings(map,options){return new PropertyListingsLayer(map,options)}
