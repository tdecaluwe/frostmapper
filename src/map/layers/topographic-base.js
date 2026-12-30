import TileState from 'ol/TileState.js'
import XYZ from 'ol/source/XYZ.js'
import {ZoomBandSource} from '../reprojection/zoom-band-source.js?v=stored-tiles-v1'
import {debugFlag} from '../debug/debug-flags.js?v=debug-menu-v8'
import {loadBitmap} from '../reprojection/worker-tile-load.js?v=warp-worker-v25'

const PRIMARY='https://tile.opentopomap.org'
const BACKUP='https://backup.opentopomap.org'
const TILE_TIMEOUT=8000,BACKUP_FROM_ZOOM=11,RETRIES=4

// Decoded in the worker when there is one (worker-tile-load.js), else by the browser as an image.
// The worker's answer 'tile 502' is the server's: not asked again as an image (a failure to fetch is).
const loadImage=url=>loadBitmap(url,'anonymous',TILE_TIMEOUT).catch(error=>/^tile \d/.test(error?.message)?Promise.reject(error):loadElement(url))
function loadElement(url){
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

// ?debugTiles=1: each tile is a flat colour per zoom labelled z/x/y, drawn
// locally (no requests), to see which source tiles a reprojected view uses.
let DEBUG_TILES=debugFlag('debugTiles')
/** Switches the colour tiles on or off; the source then loads its tiles again. */
export function setDebugTiles(source,on){if(on===DEBUG_TILES)return;DEBUG_TILES=on;source.refresh()}
const ZOOM_COLOURS=['#000','#555','#a00','#080','#00c','#c90','#0aa','#a0a','#f70','#7f7','#77f','#fff','#336','#633','#363','#dd7','#7dd','#d7d']
function debugTile(tile){
 const [z,x,y]=tile.getTileCoord(),canvas=document.createElement('canvas');canvas.width=canvas.height=256
 const ctx=canvas.getContext('2d');ctx.fillStyle=ZOOM_COLOURS[z%ZOOM_COLOURS.length];ctx.fillRect(0,0,256,256)
 ctx.strokeStyle='#fff';ctx.lineWidth=2;ctx.strokeRect(1,1,254,254)
 ctx.font='bold 28px system-ui';ctx.textAlign='center';ctx.textBaseline='middle';ctx.lineWidth=4;ctx.strokeStyle='#000';ctx.fillStyle='#fff'
 const label=`${z}/${x}/${y}`;ctx.strokeText(label,128,128);ctx.fillText(label,128,128)
 const image=new Image();image.onload=()=>{if(!tile.disposed)tile.setImage(image)};image.src=canvas.toDataURL()
}
// ?debugZoom=1 (app.js): the same tiles as an overlay at 30% opacity over the map, whatever the layer, to read each
// pixel's source zoom off any device.
export function createZoomTiles(){
 return new (ZoomBandSource(XYZ))({url:'zoom-tiles/{z}/{x}/{y}',maxZoom:17,tileLoadFunction:debugTile})
}
export function createOpenTopoMap(){
 return new (ZoomBandSource(XYZ))({
  url:`${PRIMARY}/{z}/{x}/{y}.png`,
  crossOrigin:'anonymous',
  maxZoom:17,
  attributions:'Map data © OpenStreetMap contributors, SRTM | Map style © OpenTopoMap (CC-BY-SA)',
  tileLoadFunction(tile,url){
   if(DEBUG_TILES){debugTile(tile);return}
   // The backup server draws the ocean flat light blue at every zoom, the primary shades its bathymetry up to zoom
   // 10 (the two agree from 11): a tile of the backup below 11 would show as a flat patch in the middle of the sea
   // (the lat/lon box of one source tile, a wedge round the pole). Below 11 the primary is asked again instead, a few
   // times with growing pauses (it limits a burst of requests).
   const backup=tile.getTileCoord()[0]>=BACKUP_FROM_ZOOM
   const attempt=n=>loadImage(url).catch(error=>{
    if(tile.disposed)throw error
    if(backup)return loadImage(url.replace(PRIMARY,BACKUP))
    if(n>=RETRIES)throw error
    return new Promise(resolve=>setTimeout(resolve,1000*2**n)).then(()=>tile.disposed?Promise.reject(error):attempt(n+1))
   })
   attempt(0)
   .then(image=>{if(!tile.disposed)tile.setImage(image)},()=>{if(!tile.disposed)tile.setState(TileState.ERROR)})
  }
 })
}
