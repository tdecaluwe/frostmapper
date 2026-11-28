import TileImageSource from 'ol/source/TileImage.js'
import Tile from 'ol/Tile.js'
import TileState from 'ol/TileState.js'
import TileGrid from 'ol/tilegrid/TileGrid.js'
import {releaseCanvas} from 'ol/dom.js'
import {canvasPool} from 'ol/reproj.js'
import {SNOW_EXTENT} from './grid.js?v=snow-serial-v6'
import {depthIndex} from './depths.js?v=snow-serial-v6'
import {CHUNK_SIZE} from './chunk-codec.js?v=snow-serial-v6'
import {SNOW_RESOLUTIONS,displayTileExtent,CHUNK_METRES} from './chunk-grid.js?v=snow-serial-v6'
/** Canvas-backed native tiles; avoids encoding an image just to decode it again. */
class SnowCanvasTile extends Tile{
 constructor(coord,state,src,crossOrigin,loader,options){super(coord,state,options);this.src=src;this.loader=loader;this.image=null;this.imageRevision=0}
 getImage(){return this.image}
 load(){if(this.state!==TileState.IDLE&&this.state!==TileState.ERROR)return;this.setState(TileState.LOADING);this.loader(this,this.src)}
 setImage(canvas){this.image=canvas;this.imageRevision++;this.setState(TileState.LOADED)}
}
/** 111x111 display tiles at 16/8/4/2/1 km per pixel, derived from cached chunks. */
export class SnowSeasonRasterSource extends TileImageSource{
 constructor(requestTile){
  super({projection:'EPSG:32633',tileGrid:new TileGrid({extent:SNOW_EXTENT,origin:[SNOW_EXTENT[0],SNOW_EXTENT[3]],tileSize:CHUNK_SIZE,resolutions:SNOW_RESOLUTIONS}),tileClass:SnowCanvasTile,wrapX:false,interpolate:false,transition:0,tileUrlFunction:coord=>coord.join('/'),attributions:'Snow season estimates: Frostmapper · <a href="https://www.senorge.no/">NVE seNorge</a> (NLOD)'})
  this.requestTile=requestTile;this.metric='length';this.minimumDepth=0;this.nativeTiles=new Map();this.epoch=0
  this.dirtyTiles=new Set();this.refreshBatch=null;this.refreshTimer=null;this.active=true;this.moving=false;this.preferredZ=SNOW_RESOLUTIONS.length-1
  this.setTileLoadFunction(tile=>this.requestImage(tile));this.setKey(this.imageKey())
 }
 imageKey(){return `snow/${this.metric}/${this.minimumDepth}/${this.epoch}`}
 requestPixels(tile,refresh){
  const [z,x,y]=tile.tileCoord
  return this.requestTile({z,x,y,metric:this.metric,minimumDepth:this.minimumDepth,selection:this.epoch,includeSeasonLengths:true,refresh})
 }
 paint(tile,pixels){
  const size=Math.sqrt(pixels.length/4)
  const canvas=tile.getImage()??document.createElement('canvas')
  if(canvas.width!==size||canvas.height!==size){canvas.width=size;canvas.height=size}
  tile.seasonLengths=pixels.seasonLengths??null
  canvas.getContext('2d').putImageData(new ImageData(pixels,size,size),0,0);tile.setImage(canvas)
 }
 requestImage(tile){
  const epoch=this.epoch
  this.requestPixels(tile,false).then(pixels=>{
   if(epoch!==this.epoch){tile.setState(TileState.EMPTY);return}
   this.paint(tile,pixels);this.dispatchEvent('season-pixels')
  }).catch(()=>tile.setState(TileState.ERROR)).finally(()=>this.scheduleRefresh())
 }

 /** Read the numeric value of an already loaded native display pixel. No
  * fetching, worker RPC, colour inversion or separate tile cache. */
 sampleSeasonLength(coordinate){
  if(!this.nativeTiles.size||!coordinate.every(Number.isFinite))return null
  for(let z=SNOW_RESOLUTIONS.length-1;z>=0;z--){
   const coord=this.getTileGrid().getTileCoordForCoordAndZ(coordinate,z),tile=this.nativeTiles.get(coord.join('/'))
   if(!tile||tile.getState()!==TileState.LOADED||!tile.seasonLengths)continue
   const e=displayTileExtent(...coord),resolution=SNOW_RESOLUTIONS[z],col=Math.floor((coordinate[0]-e[0])/resolution),row=Math.floor((e[3]-coordinate[1])/resolution)
   if(col<0||col>=CHUNK_SIZE||row<0||row>=CHUNK_SIZE)continue
   const days=tile.seasonLengths[row*CHUNK_SIZE+col]
   if(Number.isFinite(days))return {days,resolution,minimumDepth:this.minimumDepth,status:'tile'}
  }
  return null
 }

 getTile(z,x,y,pixelRatio,projection){
  const tile=super.getTile(z,x,y,pixelRatio,projection),sources=tile.sourceTiles_?.slice()
  if(!sources?.length)return tile
  // OpenLayers 10.6.1 drops the dependency list after reprojection. Retain it
  // locally so a visible tile can refresh in place without invalidating the cache.
  const reproject=tile.reproject_.bind(tile),getImage=tile.getImage.bind(tile)
  let revisions=[]
  tile.reproject_=()=>{
   tile.sourceTiles_=sources.slice()
   const previous=getImage()
   revisions=sources.map(({tile:source})=>source.imageRevision)
   reproject()
   if(previous&&previous!==getImage()){
    releaseCanvas(previous.getContext('2d'));canvasPool.push(previous)
   }
  }
  tile.getImage=()=>{
   const current=getImage()
   if(current&&!this.moving&&sources.some(({tile:source},i)=>source.imageRevision!==revisions[i]))tile.reproject_()
   return getImage()
  }
  return tile
 }

 getTileInternal(z,x,y,pixelRatio,projection){
  const key=`${z}/${x}/${y}`
  if(this.nativeTiles.has(key)){const tile=this.nativeTiles.get(key);this.nativeTiles.delete(key);this.nativeTiles.set(key,tile);return tile}
  const tile=super.getTileInternal(z,x,y,pixelRatio,projection);this.nativeTiles.set(key,tile)
  if(this.nativeTiles.size>256)this.nativeTiles.delete(this.nativeTiles.keys().next().value)
  return tile
 }
 invalidate(){
  clearTimeout(this.refreshTimer);this.refreshTimer=null
  this.epoch++;this.nativeTiles.clear();this.dirtyTiles.clear();this.refreshBatch=null;this.setKey(this.imageKey())
 }
 chunksChanged(keys){
  for(const [key,tile] of this.nativeTiles){
   if(![TileState.LOADING,TileState.LOADED].includes(tile.getState()))continue
   const e=displayTileExtent(...tile.tileCoord)
   if(keys.some(key=>{const [cx,cy]=key.split('/').map(Number),left=SNOW_EXTENT[0]+cx*CHUNK_METRES,top=SNOW_EXTENT[3]-cy*CHUNK_METRES;return e[0]<left+CHUNK_METRES&&e[2]>left&&e[1]<top&&e[3]>top-CHUNK_METRES}))this.dirtyTiles.add(key)
  }
  this.scheduleRefresh()
 }
 scheduleRefresh(){
  if(!this.active||this.moving||this.refreshTimer||this.refreshBatch||!this.dirtyTiles.size)return
  if(![...this.dirtyTiles].some(key=>this.isVisibleAndLoaded(this.nativeTiles.get(key))))return
  this.refreshTimer=setTimeout(()=>{this.refreshTimer=null;this.refreshDirty()},250)
 }
 isVisibleAndLoaded(tile){return tile?.getState()===TileState.LOADED&&this.inViewport(tile)}
 refreshDirty(){
  if(!this.active||this.moving||this.refreshBatch)return
  const keys=[...this.dirtyTiles].sort((a,b)=>Math.abs(Number(a.split('/')[0])-this.preferredZ)-Math.abs(Number(b.split('/')[0])-this.preferredZ))
  const requests=[]
  for(const key of keys){
   const tile=this.nativeTiles.get(key)
   if(!tile){this.dirtyTiles.delete(key);continue}
   if(!this.isVisibleAndLoaded(tile))continue
   this.dirtyTiles.delete(key)
   requests.push(this.requestPixels(tile,true).then(pixels=>({key,tile,pixels}),()=>null))
  }
  if(!requests.length)return
  const batch={results:null};this.refreshBatch=batch
  Promise.all(requests).then(results=>{
   if(this.refreshBatch!==batch)return
   batch.results=results;this.publishRefresh()
  })
 }
 publishRefresh(){
  const batch=this.refreshBatch
  if(!this.active||this.moving||!batch?.results)return
  this.refreshBatch=null
  let changed=false
  for(const result of batch.results){
   if(!result||this.nativeTiles.get(result.key)!==result.tile)continue
   this.paint(result.tile,result.pixels);changed=true
  }
  if(changed)this.dispatchEvent('season-pixels')
  this.scheduleRefresh()
 }
 inViewport(tile){
  if(this.viewport===undefined)return true
  if(!this.viewport)return false
  const e=displayTileExtent(...tile.tileCoord),v=this.viewport
  return e[0]<v[2]&&e[2]>v[0]&&e[1]<v[3]&&e[3]>v[1]
 }
 setViewport(extent,resolution){this.viewport=extent;if(Number.isFinite(resolution)&&resolution>0)this.preferredZ=this.getTileGrid().getZForResolution(resolution);this.scheduleRefresh()}
 setMoving(moving){
  this.moving=moving
  if(moving){clearTimeout(this.refreshTimer);this.refreshTimer=null}
  else{this.publishRefresh();this.scheduleRefresh()}
 }
 setActive(active){this.active=active;if(active){this.publishRefresh();this.scheduleRefresh()}else{clearTimeout(this.refreshTimer);this.refreshTimer=null}}
 setMetric(metric){if(this.metric!==metric){this.metric=metric;this.invalidate()}}
 setDepth(cm){depthIndex(cm);if(this.minimumDepth!==cm){this.minimumDepth=cm;this.invalidate()}}
 disposeInternal(){clearTimeout(this.refreshTimer);this.nativeTiles.clear();this.dirtyTiles.clear();this.refreshBatch=null;super.disposeInternal()}
}
