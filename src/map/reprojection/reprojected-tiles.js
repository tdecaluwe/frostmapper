import {equivalent} from 'ol/proj.js'
import {reprojectionView} from './refreshable-tile-source.js?v=canvas-memory-v1'

// Reprojected tiles hold canvases at screen density (refreshable-tile-source.js),
// several MB each, unlike source images. While a tile layer is reprojected its
// tile cache is bounded by memory; OpenLayers raises the bound to what a frame
// needs (twice the wanted tiles), and each settled view resets it.
const CANVAS_BUDGET=64*1024*1024

export function trackReprojectedTiles(map){
 const update=()=>{
  const view=map.getView(),projection=view.getProjection()
  reprojectionView.resolution=view.getResolution()
  const pixelRatio=map.getPixelRatio?.()??globalThis.devicePixelRatio??1
  for(const layer of map.getAllLayers()){
   const source=layer.getSource?.(),renderer=layer.getRenderer?.(),cache=renderer?.getTileCache?.()
   if(!source?.getProjection||!cache)continue
   if(layer.get('baseCacheSize')===undefined)layer.set('baseCacheSize',cache.highWaterMark,true)
   const reprojected=source.getProjection()&&!equivalent(source.getProjection(),projection)
   if(!reprojected){cache.highWaterMark=layer.get('baseCacheSize');continue}
   const size=source.getTileGridForProjection?.(projection)?.getTileSize(0)??256,side=(typeof size==='number'?size:size[0])*pixelRatio*Math.SQRT2
   cache.highWaterMark=Math.max(32,Math.floor(CANVAS_BUDGET/(side*side*4)))
  }
 }
 map.getView().on('change:resolution',()=>{reprojectionView.resolution=map.getView().getResolution()})
 map.on('change:view',()=>{update();map.getView().on('change:resolution',()=>{reprojectionView.resolution=map.getView().getResolution()})})
 map.on('moveend',update);update()
}
