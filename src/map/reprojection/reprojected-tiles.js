import {equivalent} from 'ol/proj.js'
import {reprojectionView} from './refreshable-tile-source.js?v=computed-tiles-v1'
import {setDemandView} from './tile-demand.js?v=responsive-v7'

// Reprojected tiles hold canvases at screen density (refreshable-tile-source.js),
// several MB each, unlike source images. While tile layers are reprojected
// their tile caches share one memory bound (iOS Safari refuses canvases past
// its total canvas memory, a few hundred MB); OpenLayers raises a layer's
// bound to what a frame needs (twice the wanted tiles, preload included), and
// each settled view resets it. At pixel ratio 3 a tile canvas is 768² (2.25 MiB).
const CANVAS_BUDGET=128*1024*1024

export function trackReprojectedTiles(map){
 const update=()=>{
  const view=map.getView(),projection=view.getProjection()
  reprojectionView.resolution=view.getResolution()
  const pixelRatio=map.getPixelRatio?.()??globalThis.devicePixelRatio??1,reprojectedLayers=[]
  for(const layer of map.getAllLayers()){
   const source=layer.getSource?.(),renderer=layer.getRenderer?.(),cache=renderer?.getTileCache?.()
   if(!source?.getProjection||!cache)continue
   if(layer.get('baseCacheSize')===undefined)layer.set('baseCacheSize',cache.highWaterMark,true)
   const reprojected=source.getProjection()&&!equivalent(source.getProjection(),projection)
   if(!reprojected){cache.highWaterMark=layer.get('baseCacheSize');continue}
   reprojectedLayers.push({layer,source,cache})
  }
  // Hidden layers keep nothing; the visible ones share the budget.
  const visible=reprojectedLayers.filter(({layer})=>layer.getVisible()).length||1
  for(const {layer,source,cache} of reprojectedLayers){
   const size=source.getTileGridForProjection?.(projection)?.getTileSize(0)??256,side=(typeof size==='number'?size:size[0])*pixelRatio*Math.SQRT2
   cache.highWaterMark=layer.getVisible()?Math.max(4,Math.floor(CANVAS_BUDGET/visible/(side*side*4))):0
  }
 }
 map.getView().on('change:resolution',()=>{reprojectionView.resolution=map.getView().getResolution()})
 map.on('change:view',()=>{update();map.getView().on('change:resolution',()=>{reprojectionView.resolution=map.getView().getResolution()})})
 map.on('moveend',update);update()
 // The view that orders background work for tiles (tile-demand.js).
 map.on('postrender',event=>{const projection=event.frameState?.viewState.projection;setDemandView(event.frameState,projection?.canWrapX()?projection.getExtent()[2]-projection.getExtent()[0]:0)})
}
