import {persistToggle} from '../state/persisted.js?v=app-state-v1'
import XYZ from 'ol/source/XYZ.js'
import TileLayer from 'ol/layer/Tile.js'
import TileGrid from 'ol/tilegrid/TileGrid.js'
import {get as getProjection} from 'ol/proj.js'
import {createMapView} from '../projections/view.js?v=viewport-model'
import {guardReprojection} from './reprojection-budget.js?v=responsive-v7'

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
export function addAntarcticaLayer(map,cards){
 const name='Antarctica · BAS'
 const layer=new TileLayer({properties:{storageLabel:name},source:createAntarcticSource(),visible:false,zIndex:1,preload:2,cacheSize:512})
 map.addLayer(layer)
 const show=document.createElement('button')
 show.type='button';show.textContent='↗';show.title='Show Antarctica';show.setAttribute('aria-label',show.title)
 const card=cards.addNational({name,preview:`${ANTARCTIC_SERVICE}/tile/4/7/7`,action:show,onVisibility(available,selected,ready){
  layer.setVisible(available&&selected&&ready)
 }})
 persistToggle('layer:antarctica',card.input,{layer})
 card.setReady()
 show.addEventListener('click',()=>{
  if(!card.input.checked)card.input.click()
  map.setView(createMapView('EPSG:3031',[0,-90],2,0,{exactRotation:true}))
  document.querySelector('#projection').value='EPSG:3031'
  const extent=getProjection('EPSG:3031').getExtent()
  map.getView().fit(extent,{size:map.getSize(),padding:[20,55,20,20]})
 })
 return layer
}
