import {clipLayer,restrictTileRequests} from './clip.js?v=polar-cards-v1'
import {persistToggle} from '../state/persisted.js?v=app-state-v1'
import XYZ from 'ol/source/XYZ.js'
import TileLayer from 'ol/layer/Tile.js'
import TileGrid from 'ol/tilegrid/TileGrid.js'
import {guardReprojection} from './reprojection-budget.js?v=stored-tiles-v1'

// BAS public raster service (OGL 3.0). Its cache uses Antarctic stereographic
// metres, not Web Mercator XYZ resolutions. Native 3031 also covers the pole.
export const ANTARCTIC_SERVICE='https://tiles.arcgis.com/tiles/tPxy1hrFDhJfZ0Mf/arcgis/rest/services/Antarctica_and_the_Southern_Ocean/MapServer'
export const ANTARCTIC_EXTENT=[-4898635.244666592,-4898635.24466659,4898635.24466659,4898635.244666592]
export function createAntarcticSource(){
 const source=new XYZ({projection:'EPSG:3031',crossOrigin:'anonymous',wrapX:true,transition:0,maxZoom:13,
  tileGrid:new TileGrid({extent:ANTARCTIC_EXTENT,origin:[-30635955.4472718,30635955.4472718],resolutions:Array.from({length:14},(_,z)=>239343.40193181095/2**z),tileSize:256}),
  url:`${ANTARCTIC_SERVICE}/tile/{z}/{y}/{x}`,
  attributions:'<a href="https://data.bas.ac.uk/maps/5001">Antarctica and the Southern Ocean basemap, British Antarctic Survey</a> (OGL 3.0)'
 })
 guardReprojection(source);return source
}
const IMAGERY='https://server.arcgisonline.com/arcgis/rest/services/Polar/Antarctic_Imagery/MapServer'
function createAntarcticImagery(){
 const source=new XYZ({
  projection:'EPSG:3031',url:`${IMAGERY}/tile/{z}/{y}/{x}`,crossOrigin:'anonymous',wrapX:false,
  tileGrid:new TileGrid({
   extent:ANTARCTIC_EXTENT,origin:[-33699550.99203,33699551.01703],
   resolutions:Array.from({length:15},(_,z)=>238810.813354/2**z),tileSize:256
  }),
  attributions:'Antarctic imagery © Esri and Earthstar Geographics'
 })
 guardReprojection(source)
 return source
}

export function addAntarcticaLayer(map,cards){
 const name='Antarctica · BAS'
 const layer=new TileLayer({properties:{storageLabel:name},visible:false,zIndex:1,preload:2,cacheSize:512})
 const imagery=new TileLayer({visible:false,zIndex:1})
 map.addLayer(layer)
 map.addLayer(imagery)
 const sources=new Map([[layer,createAntarcticSource],[imagery,createAntarcticImagery]])
 const loading=new Set()
 const maskUrl=new URL('../../../data/antarctica/mask.geojson',import.meta.url)
 let activeLayer
 async function updateLayer(target,createSource){
  const selected=target===activeLayer
  target.setVisible(selected&&!!target.getSource())
  if(!selected||target.getSource()||loading.has(target))return
  loading.add(target)
  try{
   const source=createSource()
   const mask=await clipLayer(map,target,maskUrl)
   target.set('tileCoverage',restrictTileRequests(source,mask))
   target.setSource(source)
   target.setVisible(target===activeLayer)
  }catch(error){
   console.warn('Antarctica layer unavailable',error)
  }finally{
   loading.delete(target)
  }
 }
 const card=cards.addPolar({name:'Antarctica',preview:`${ANTARCTIC_SERVICE}/tile/4/7/7`,
  aerialPreview:`${IMAGERY}/tile/5/17/17`,modes:['topo','aerial'],
  onVisibility(available,selected,ready,mode){
   activeLayer=available&&selected&&ready?(mode==='topo'?layer:imagery):null
   for(const [target,createSource] of sources)updateLayer(target,createSource)
 }})
 persistToggle('layer:antarctica',card.input,{layer})
 card.setReady()

 return layer
}
