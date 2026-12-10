import GeoJSON from 'ol/format/GeoJSON.js'
import {BorderClip} from './border-clip.js?v=cached-border-v1'
import {unByKey} from 'ol/Observable.js'
import {createEmpty,extend} from 'ol/extent.js'
import {createCoverageIndex} from './coverage.js?v=polar-cards-v1'
export async function clipLayer(map,layer,url){
 const response=await fetch(url);if(!response.ok)throw new Error(`Border: ${response.status}`)
 const data=await response.json(),format=new GeoJSON(),dataProjection=format.readProjection(data);let projection,borderClip,borderExtent,worldWidth=0
 // Keep a finite extent around the visible world copies so OpenLayers can
 // still skip an overlay when it is outside the view, including near the poles.
 let viewKeys=[],lastExtent
 function updateLayerExtent(){
  let extent=borderExtent
  if(worldWidth && extent){
   const view=map.getView(),center=view.getCenter(),resolution=view.getResolution(),size=map.getSize()
   const radius=size&&Number.isFinite(resolution)?Math.hypot(size[0],size[1])*resolution/2:0
   const x=center?.[0]??0
   // One extra copy on each side makes this conservative during resize/pan.
   const first=Math.floor((x-radius-extent[2])/worldWidth)
   const last=Math.ceil((x+radius-extent[0])/worldWidth)
   extent=[extent[0]+first*worldWidth,extent[1],extent[2]+last*worldWidth,extent[3]]
  }
  if(!extent&&!lastExtent)return
  if(extent&&lastExtent&&extent.every((value,i)=>value===lastExtent[i]))return
  lastExtent=extent
  layer.setExtent(extent)
 }
 function updateProjection(){
  unByKey(viewKeys)
  const view=map.getView(),viewProjection=view.getProjection(),code=viewProjection.getCode()
  if(code!==projection){
   projection=code
   worldWidth=(code==='FROST:TRIPTYCHIAL'||code==='EPSG:3857') && viewProjection.canWrapX()?viewProjection.getExtent()[2]-viewProjection.getExtent()[0]:0
   const geometries=format.readFeatures(data,{dataProjection,featureProjection:code}).map(f=>f.getGeometry())
   const extent=createEmpty()
   for(const geometry of geometries)extend(extent,geometry.getExtent())
   // An invalid transform must not hide the layer.
   borderExtent=extent.every(Number.isFinite)?extent:undefined
   borderClip=new BorderClip(geometries,borderExtent,worldWidth)
  }
  viewKeys=[view.on('change:center',updateLayerExtent),view.on('change:resolution',updateLayerExtent)]
  updateLayerExtent()
 }
 updateProjection()
 map.on('change:view',updateProjection)
 map.on('change:size',updateLayerExtent)
 layer.on('prerender',event=>borderClip.apply(event))
 layer.on('postrender',event=>event.context.restore())
 return data
}

// Filter source tiles before fetching; clipping alone happens after network requests.
export function restrictTileRequests(source,data){
 const sourceProjection=source.getProjection()
 const grid=source.getTileGridForProjection(sourceProjection)
 const intersectsCountry=createCoverageIndex(data,sourceProjection,grid)
 const original=source.getTileUrlFunction()
 source.setTileUrlFunction((tileCoord,pixelRatio,projection)=>{
  if(!tileCoord||!intersectsCountry(tileCoord))return undefined
  return original.call(source,tileCoord,pixelRatio,projection)
 })
 return intersectsCountry
}
