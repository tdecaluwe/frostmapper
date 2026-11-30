import TileLayer from 'ol/layer/Tile.js'
import XYZ from 'ol/source/XYZ.js'
import TileState from 'ol/TileState.js'
import {layerMenu} from '../controls/layer-menus.js?v=layer-menus-v1'
import {ZoomBandSource} from '../reprojection/zoom-band-source.js?v=band-default-v1'
import {persistToggle} from '../state/persisted.js?v=app-state-v1'
import {TerrainTiles} from '../terrain/tile-loader.js?v=winter-sun-v1'
import {SUN_BANDS} from '../terrain/winter-sun.js?v=seasonal-sun-v1'
import {MAX_SEASONAL_OPACITY,paintSeasonalLoss} from '../terrain/seasonal-sun.js?v=seasonal-detail-v1'
import {createSeasonalGpu,SEASONAL_TILE_SIZE,WebGpuUnavailable} from '../terrain/seasonal-sun-gpu.js?v=seasonal-detail-v1'

export function addWinterSunLayer(map,contourReprojection){
 return addSunLayer(map,contourReprojection,{
  id:'winter-sun',name:'Winter solstice sunshine',bands:SUN_BANDS,
  note:'Potential direct sun on the shortest day, accounting for terrain shade.'
 })
}

export function addSeasonalSunLayer(map,contourReprojection){
 return addSunLayer(map,contourReprojection,{
  id:'seasonal-sun',name:'Dark-season sun loss',requiresGpu:true,
  bands:[0,.25,.5,.75,1].map(loss=>({label:loss*100+'%',color:[0,0,0],opacity:Math.min(loss,MAX_SEASONAL_OPACITY)})),
  note:'Share of potential sunshine blocked by terrain from autumn to spring equinox. Opacity is capped at 80%.'
 })
}

function addSunLayer(map,contourReprojection,{id,name,bands,note,requiresGpu=false}){

 const container=document.createElement('div'),label=document.createElement('label'),toggle=document.createElement('input')
 toggle.type='checkbox';label.append(toggle,` ${name}`);container.append(label)
 const legend=document.createElement('div');legend.className='slope-legend';legend.hidden=true
 for(const band of bands){
  const item=document.createElement('span'),swatch=document.createElement('i')
  swatch.style.backgroundColor='rgba('+band.color.join(',')+','+(band.opacity??1)+')'
  if(requiresGpu)swatch.style.outline='1px solid #888'
  item.append(swatch,band.label);legend.append(item)
 }
 const description=document.createElement('small');description.textContent=note
 const status=document.createElement('small');status.className='slope-status';status.setAttribute('role','status')
 legend.append(description);container.append(legend,status);layerMenu('data').append(container)

 function unavailable(error){
  if(toggle.checked){
   toggle.checked=false
   toggle.dispatchEvent(new Event('change'))
  }
  toggle.disabled=true
  status.textContent=error.message
 }
 const errorStatus=error=>{status.textContent='Terrain unavailable: '+error}
 const tiles=requiresGpu?seasonalTiles(unavailable,errorStatus):
  new TerrainTiles(new URL('../terrain/winter-sun-worker.js?v=seasonal-gpu-v1',import.meta.url),errorStatus)
 const source=new (ZoomBandSource(XYZ))({
  projection:'EPSG:3857',url:`${id}://{z}/{x}/{y}`,maxZoom:14,wrapX:true,transition:0,interpolate:false,
  tileLoadFunction:tile=>tiles.load(tile),
  attributions:'Elevation: <a href="https://registry.opendata.aws/terrain-tiles/">Mapzen / AWS Terrain Tiles</a> · Norway: © Kartverket'
 })
 source.configureZoomBands(contourReprojection)
 const layer=new TileLayer({source,visible:false,opacity:requiresGpu?1:.65,zIndex:9,preload:0,cacheSize:256})
 map.addLayer(layer)
 toggle.addEventListener('change',()=>{
  if(toggle.disabled)return
  if(toggle.checked)status.textContent=''
  layer.setVisible(toggle.checked);legend.hidden=!toggle.checked
 })
 persistToggle(`layer:${id}`,toggle,{layer})
 if(requiresGpu&&!navigator.gpu)unavailable(new WebGpuUnavailable('WebGPU is required for this layer.'))
 return layer
}

function seasonalTiles(onUnavailable,onTerrainError){
 let queue=Promise.resolve(), renderer, failed=false
 function disable(error){
  if(failed)return
  failed=true
  onUnavailable(error)
 }
 return {load(tile){
  queue=queue.then(async()=>{
   if(failed){tile.setState(TileState.ERROR);return}
   try{
    renderer??=await createSeasonalGpu(disable)
    const samples=await renderer(...tile.getTileCoord())
    const preview=new OffscreenCanvas(SEASONAL_TILE_SIZE,SEASONAL_TILE_SIZE)
    preview.getContext('2d').putImageData(new ImageData(paintSeasonalLoss(samples),SEASONAL_TILE_SIZE,SEASONAL_TILE_SIZE),0,0)
    const output=new OffscreenCanvas(256,256),ctx=output.getContext('2d')
    ctx.imageSmoothingEnabled=false
    ctx.drawImage(preview,0,0,256,256)
    const image=tile.getImage(),url=URL.createObjectURL(await output.convertToBlob({type:'image/png'}))
    const clean=()=>{
     URL.revokeObjectURL(url)
     image.removeEventListener('load',clean)
     image.removeEventListener('error',clean)
    }
    image.addEventListener('load',clean)
    image.addEventListener('error',clean)
    image.src=url
   }catch(error){
    tile.setState(TileState.ERROR)
    if(error instanceof WebGpuUnavailable)disable(error)
    else onTerrainError(error.message)
   }
  })
 }}
}
