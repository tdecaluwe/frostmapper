import {persistToggle} from '../state/persisted.js?v=app-state-v1'
import TileLayer from 'ol/layer/Tile.js'
import XYZ from 'ol/source/XYZ.js'
import TileGrid from 'ol/tilegrid/TileGrid.js'
import {TRIPTYCHIAL_CODE} from '../projections/proj-strings.js?v=antarctica-v1'
import {clipLayer,restrictTileRequests} from './clip.js?v=offline-v4'
import {guardReprojection} from './reprojection-budget.js?v=responsive-v7'

const SERVICE='https://server.arcgisonline.com/arcgis/rest/services/Polar/Arctic_Imagery/MapServer'
// A square enclosing the 80° N parallel in EPSG:5936. The mask further clips
// it to the polar cap and removes the national maritime areas.
const EXTENT=[880000,880000,3120000,3120000]

export function createArcticImagery(){
 const source=new XYZ({
  projection:'EPSG:5936',url:`${SERVICE}/tile/{z}/{y}/{x}`,
  crossOrigin:'anonymous',wrapX:false,
  tileGrid:new TileGrid({
   extent:EXTENT,origin:[-28567784.109255,32567784.109255],tileSize:256,
   // Cache metadata reaches zoom 23; zoom 14 already matches the 15 m imagery.
   resolutions:Array.from({length:15},(_,z)=>238810.813354/2**z)
  }),
  attributions:'Arctic imagery © Esri and Earthstar Geographics'
 })
 guardReprojection(source)
 return source
}

export function attachArcticImagery(map,aerial,cards){
 const layer=new TileLayer({visible:false})
 // World Imagery is drawn above the polar fill wherever it has imagery.
 map.getLayers().insertAt(map.getLayers().getArray().indexOf(aerial),layer)
 let loading=false, selected=false
 const card=cards.addPolar({name:'North Pole',preview:`${SERVICE}/tile/5/15/15`,modes:['aerial'],
  onVisibility(available,checked,ready){selected=available&&checked&&ready;update()}
 })
 persistToggle('layer:arctic-imagery',card.input)
 card.setReady()

 async function update(){
  const enabled=selected&&map.getView().getProjection().getCode()===TRIPTYCHIAL_CODE
  layer.setVisible(enabled&&!!layer.getSource())
  if(!enabled||loading||layer.getSource())return
  loading=true
  try{
   const mask=await clipLayer(map,layer,new URL('../../../data/arctic/mask.geojson',import.meta.url))
   const source=createArcticImagery()
   restrictTileRequests(source,mask)
   layer.setSource(source)
   update()
  }catch(error){
   console.warn('Arctic imagery unavailable',error)
  }finally{
   loading=false
  }
 }
 map.on('change:view',update)
 return layer
}
