import TileState from 'ol/TileState.js'
import XYZ from 'ol/source/XYZ.js'
import {ZoomBandSource} from '../reprojection/zoom-band-source.js?v=canvas-memory-v1'

const PRIMARY='https://tile.opentopomap.org'
const BACKUP='https://backup.opentopomap.org'
const TILE_TIMEOUT=8000

function loadImage(url){
 return new Promise((resolve,reject)=>{
  const image=new Image()
  image.crossOrigin='anonymous'
  const finish=(ok)=>{
   clearTimeout(timer);image.onload=null;image.onerror=null
   if(ok)resolve(image)
   else{image.removeAttribute('src');reject(new Error('OpenTopoMap tile unavailable'))}
  }
  const timer=setTimeout(()=>finish(false),TILE_TIMEOUT)
  image.onload=()=>finish(image.naturalWidth>0)
  image.onerror=()=>finish(false)
  image.src=url
 })
}

export function createOpenTopoMap(){
 return new (ZoomBandSource(XYZ))({
  url:`${PRIMARY}/{z}/{x}/{y}.png`,
  crossOrigin:'anonymous',
  maxZoom:17,
  attributions:'Map data © OpenStreetMap contributors, SRTM | Map style © OpenTopoMap (CC-BY-SA)',
  tileLoadFunction(tile,url){
   loadImage(url).catch(error=>{
    if(tile.disposed)throw error
    return loadImage(url.replace(PRIMARY,BACKUP))
   }).then(image=>{if(!tile.disposed)tile.setImage(image)},()=>{if(!tile.disposed)tile.setState(TileState.ERROR)})
  }
 })
}
