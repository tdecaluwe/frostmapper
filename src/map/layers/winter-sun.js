import TileLayer from 'ol/layer/Tile.js'
import XYZ from 'ol/source/XYZ.js'
import {layerMenu} from '../controls/layer-menus.js?v=layer-menus-v1'
import {ZoomBandSource} from '../reprojection/zoom-band-source.js?v=band-default-v1'
import {persistToggle} from '../state/persisted.js?v=app-state-v1'
import {TerrainTiles} from '../terrain/tile-loader.js?v=winter-sun-v1'
import {SUN_BANDS} from '../terrain/winter-sun.js?v=winter-sun-v2'

export function addWinterSunLayer(map,contourReprojection){
 const container=document.createElement('div'),label=document.createElement('label'),toggle=document.createElement('input')
 toggle.type='checkbox';label.append(toggle,' Winter solstice sunshine');container.append(label)
 const legend=document.createElement('div');legend.className='slope-legend';legend.hidden=true
 for(const band of SUN_BANDS){
  const item=document.createElement('span'),swatch=document.createElement('i')
  swatch.style.backgroundColor=`rgb(${band.color.join(',')})`;item.append(swatch,band.label);legend.append(item)
 }
 const note=document.createElement('small');note.textContent='Potential direct sun on the shortest day, accounting for terrain shade.'
 const status=document.createElement('small');status.className='slope-status';status.setAttribute('role','status')
 legend.append(note,status);container.append(legend);layerMenu('data').append(container)

 const tiles=new TerrainTiles(new URL('../terrain/winter-sun-worker.js?v=winter-sun-v2',import.meta.url),
  error=>{status.textContent=`Terrain unavailable: ${error}`})
 const source=new (ZoomBandSource(XYZ))({
  projection:'EPSG:3857',url:'winter-sun://{z}/{x}/{y}',maxZoom:14,wrapX:true,transition:0,interpolate:false,
  tileLoadFunction:tile=>tiles.load(tile),
  attributions:'Elevation: <a href="https://registry.opendata.aws/terrain-tiles/">Mapzen / AWS Terrain Tiles</a> · Norway: © Kartverket'
 })
 source.configureZoomBands(contourReprojection)
 const layer=new TileLayer({source,visible:false,opacity:.65,zIndex:9,preload:0,cacheSize:256})
 map.addLayer(layer)
 toggle.addEventListener('change',()=>{
  if(toggle.checked)status.textContent=''
  layer.setVisible(toggle.checked);legend.hidden=!toggle.checked
 })
 persistToggle('layer:winter-sun',toggle,{layer})
 return layer
}
