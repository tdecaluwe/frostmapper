import TileLayer from 'ol/layer/Tile.js'
import XYZ from 'ol/source/XYZ.js'
import TileState from 'ol/TileState.js'
import {transform} from 'ol/proj.js'
import {calculateSourceResolution} from 'ol/reproj.js'
import {registerMapInspection} from '../controls/map-inspection.js?v=seasonal-inspect-v1'
import {layerMenu} from '../controls/layer-menus.js?v=layer-menus-v1'
import {ZoomBandSource} from '../reprojection/zoom-band-source.js?v=computed-tiles-v1'
import {persistToggle} from '../state/persisted.js?v=app-state-v1'
import {TerrainTiles} from '../terrain/tile-loader.js?v=computed-tiles-v1'
import {computedTiles} from '../terrain/computed-tiles.js?v=computed-tiles-v1'
import {elevationTiles} from '../terrain/elevation-level.js?v=computed-tiles-v1'
import {ELEVATION_ATTRIBUTION} from '../terrain/elevation.js?v=mapterhorn-v2'
import {workerPool} from '../../workers/pool.js?v=responsive-v7'

const WINTER_SUN_JOB=new URL('../terrain/winter-sun-job.js?v=mapterhorn-v2',import.meta.url).href
import {SUN_BANDS} from '../terrain/winter-sun.js?v=seasonal-sun-v1'
import {MAX_SEASONAL_OPACITY,paintSeasonalLoss} from '../terrain/seasonal-sun.js?v=seasonal-detail-v1'
import {createSeasonalGpu,SEASONAL_TILE_SIZE,WebGpuUnavailable} from '../terrain/seasonal-sun-gpu.js?v=computed-tiles-v1'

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
 // Computed tiles the memory cache drops are kept in IndexedDB (computed-tiles.js).
 const stored=requiresGpu?null:computedTiles()
 const tiles=requiresGpu?seasonalTiles(unavailable,errorStatus):
  // Few at once: each job holds its tile's ray plan until its terrain arrives.
  new TerrainTiles({job:WINTER_SUN_JOB,owner:name,stored,kind:id,affinity:(z,x,y)=>`winter-sun/${z}/${x>>2}/${y>>2}`,concurrency:4,onError:errorStatus})
 const source=new (ZoomBandSource(XYZ))({
  projection:'EPSG:3857',url:`${id}://{z}/{x}/{y}`,maxZoom:14,wrapX:true,transition:0,interpolate:requiresGpu,
  tileLoadFunction:tile=>tiles.load(tile),
  attributions:ELEVATION_ATTRIBUTION
 })
 source.configureZoomBands(contourReprojection)
 const elevationLevel=elevationTiles(workerPool())
 elevationLevel.setPolicy(name,{maximum:600})
 const layer=new TileLayer({properties:{storageLabel:name,storageLevels:stored?[elevationLevel,stored]:[elevationLevel]},source,visible:false,opacity:requiresGpu?1:.65,zIndex:9,preload:0,cacheSize:256})
 map.addLayer(layer)
 toggle.addEventListener('change',()=>{
  if(toggle.disabled)return
  if(toggle.checked)status.textContent=''
  layer.setVisible(toggle.checked);legend.hidden=!toggle.checked
 })
 persistToggle(`layer:${id}`,toggle,{layer})
 if(requiresGpu){
  inspectSeasonalLoss(map,layer,source,tiles)
  if(!navigator.gpu)unavailable(new WebGpuUnavailable('WebGPU is required for this layer.'))
 }
 return layer
}

function inspectSeasonalLoss(map,layer,source,tiles){
 const root=document.createElement('section'),title=document.createElement('h3'),readout=document.createElement('p')
 root.className='seasonal-sun-details'
 root.hidden=true
 title.textContent='Dark-season sun loss'
 readout.setAttribute('role','status')
 root.append(title,readout)
 const percent=new Intl.NumberFormat(undefined,{style:'percent',maximumFractionDigits:1})
 let generation=0
 const close=()=>{generation++;root.hidden=true}
 layer.on('change:visible',()=>{if(!layer.getVisible())close()})
 map.on('change:view',close)
 registerMapInspection(map,{root,close,inspect:event=>{
  if(!layer.getVisible())return false
  root.hidden=false
  readout.textContent='Reading seasonal sun loss…'
  const id=++generation
  sampleSeasonalLoss(map,source,tiles,event.coordinate).then(value=>{
   if(id!==generation)return
   if(Number.isFinite(value)&&value>=0){
    readout.textContent=percent.format(value)+' of potential direct sunlight blocked by terrain. '+
     percent.format(1-value)+' remains from autumn to spring equinox.'
   }else readout.textContent='Seasonal sun loss is unavailable at this location.'
  }).catch(()=>{
   if(id===generation)readout.textContent='Seasonal sun loss is unavailable at this location.'
  })
  return true
 }})
}

async function sampleSeasonalLoss(map,source,tiles,coordinate){
 const view=map.getView(),projection=source.getProjection(),grid=source.getTileGrid()
 const point=transform(coordinate.slice(),view.getProjection(),projection)
 const [west,south,east,north]=grid.getExtent(),width=east-west
 if(!point.every(Number.isFinite)||point[1]<=south||point[1]>north)return NaN
 point[0]=west+((point[0]-west)%width+width)%width
 const resolution=calculateSourceResolution(projection,view.getProjection(),coordinate,view.getResolution())
 if(!Number.isFinite(resolution)||resolution<=0)return NaN
 const tileCoord=grid.getTileCoordForCoordAndZ(point,grid.getZForResolution(resolution,source.zDirection))
 const [x0,y0,x1,y1]=grid.getTileCoordExtent(tileCoord),size=SEASONAL_TILE_SIZE
 const column=Math.max(0,Math.min(size-1,Math.floor((point[0]-x0)/(x1-x0)*size)))
 const row=Math.max(0,Math.min(size-1,Math.floor((y1-point[1])/(y1-y0)*size)))
 const samples=await tiles.samples(...tileCoord)
 return samples[row*size+column]
}

function seasonalTiles(onUnavailable,onTerrainError){
 let queue=Promise.resolve(), renderer, failed=false
 const cache=new Map(),pending=new Map()
 function disable(error){
  if(failed)return
  failed=true
  onUnavailable(error)
 }

 function samples(z,x,y){
  const n=2**z
  x=((x%n)+n)%n
  const key=[z,x,y].join('/')
  if(cache.has(key)){
   const values=cache.get(key)
   cache.delete(key);cache.set(key,values)
   return Promise.resolve(values)
  }
  if(pending.has(key))return pending.get(key)
  const next=queue.then(async()=>{
   if(failed)throw new WebGpuUnavailable('WebGPU is unavailable.')
   try{
    renderer??=await createSeasonalGpu(disable)
    const values=await renderer(z,x,y)
    cache.set(key,values)
    if(cache.size>128)cache.delete(cache.keys().next().value)
    return values
   }catch(error){
    if(error instanceof WebGpuUnavailable)disable(error)
    throw error
   }
  }).finally(()=>pending.delete(key))
  pending.set(key,next)
  queue=next.catch(()=>{})
  return next
 }

 return {samples,async load(tile){
  try{
   const values=await samples(...tile.getTileCoord())
   const preview=new OffscreenCanvas(SEASONAL_TILE_SIZE,SEASONAL_TILE_SIZE)
   preview.getContext('2d').putImageData(new ImageData(paintSeasonalLoss(values),SEASONAL_TILE_SIZE,SEASONAL_TILE_SIZE),0,0)
   const output=new OffscreenCanvas(256,256),ctx=output.getContext('2d')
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
   if(!(error instanceof WebGpuUnavailable))onTerrainError(error.message)
  }
 }}
}
