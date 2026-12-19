// Startup report (map/debug/startup-report.js): this runs once every static import has loaded.
if(globalThis.__startup)globalThis.__startup.graph=performance.now()
import {enableCanvasMemoryDiagnostic} from './map/debug/canvas-memory.js?v=canvas-debug-v4'
import {recordStartup,attachStartupReadout} from './map/debug/startup-report.js?v=offline-idb-v1'
import {enablePoolUsageReadout} from './map/debug/pool-usage.js?v=hot-swap-v1'
import {debugFlag,debugActive} from './map/debug/debug-flags.js?v=debug-menu-v8'
import {attachDebugMenu} from './map/controls/debug-menu.js?v=debug-menu-v8'
import {enableOfflineStart} from './offline/register.js?v=band-worker-v1'
enableOfflineStart()
// A newer deployed version's pool jobs replace the running ones; the page itself changes at its next start.
import {workerPool} from './workers/pool.js?v=hot-swap-v1'
import {enableJobHotSwap} from './workers/hot-swap.js?v=hot-swap-v1'
enableJobHotSwap(workerPool())
import {attachNavigation} from './map/controls/navigation.js?v=sw-log-v1'
import './map/projections/index.js?v=arctic-imagery-v1'
import Map from 'ol/Map.js'
import TileLayer from 'ol/layer/Tile.js'
import {defaults as defaultInteractions} from 'ol/interaction/defaults.js'
import {createMapView} from './map/projections/view.js?v=viewport-model'
import {ProjectionViewport,ProjectionUnavailableError} from './map/projections/viewport.js?v=projection-menu-v1'
import {CanonicalZoom} from './map/projections/canonical-zoom.js'
import {attachMapLayerCards} from './map/controls/map-layer-cards.js?v=polar-cards-v2'
import {attachArcticImagery} from './map/layers/arctic-imagery.js?v=footprint-v1'
import {createWorldImagery,WORLD_IMAGERY} from './map/layers/aerial-base.js?v=aerial-overzoom-v1'
import {createOpenTopoMap,createZoomTiles,setDebugTiles} from './map/layers/topographic-base.js?v=debug-menu-v8'
import {BandReprojection} from './map/reprojection/band-reprojection.js?v=tile-meta-v1'
import {enableTileLoadingWhileInteracting} from './map/interactive-tile-loading.js?v=gesture-loads-v1'
import {handleCancelledTouches} from './map/touch-cancellation.js?v=touch-cancel-v1'
import {trackReprojectedTiles} from './map/reprojection/reprojected-tiles.js?v=warp-queue-v4'
import {OccludableTileLayer,tileOcclusion} from './map/layers/occlusion.js?v=occlusion-v3'
// Tiles hidden under opaque national layers are skipped; ?occlusion=0 draws everything.
tileOcclusion.enabled=new URL(location.href).searchParams.get('occlusion')!=='0'
const baseSource=createOpenTopoMap()
const aerialSource=createWorldImagery()
const topo=new OccludableTileLayer({properties:{storageLabel:'OpenTopoMap'},preload:1,cacheSize:16384,source:baseSource})
const aerial=new OccludableTileLayer({visible:false,preload:1,source:aerialSource})
const map = new Map({target:'map',interactions:defaultInteractions({onFocusOnly:false}),layers:[topo,aerial],view:createMapView('EPSG:3857',[10,50],4)})
handleCancelledTouches(map)
const navigation = attachNavigation(map)
enableTileLoadingWhileInteracting(map)
trackReprojectedTiles(map)
const contourReprojection=new BandReprojection(map,{steps:4})
baseSource.configureZoomBands(contourReprojection)
aerialSource.configureZoomBands(contourReprojection)
// The debug tools (debug-flags.js) follow their switches live: `applyDebug` runs at start and on every change of the
// menu or of debug mode, and sets each tool to what debugFlag says.
// One overlay canvas serves both of its parts (triangles, tile outlines) and goes when neither is on.
let debugOverlay=null;const overlayParts=new Set()
function useOverlay(part){
 overlayParts.add(part)
 debugOverlay??=import('./map/reprojection/debug-overlay.js?v=debug-live-v7').then(({SplineDebugOverlay})=>new SplineDebugOverlay(map,contourReprojection))
 debugOverlay.then(overlay=>{
  overlay.set(part,true)
  // tiles are labelled as they are made: the sources make theirs again so that the ones on screen are
  if(part==='tiles'){baseSource.refresh();aerialSource.refresh()}
 })
 return part
}
function releaseOverlay(part){
 overlayParts.delete(part);const overlay=debugOverlay
 if(overlayParts.size)overlay.then(o=>o.set(part,false))
 else{debugOverlay=null;overlay.then(o=>o.dispose())}
}
const debugTools={
 debugZoom:{start:()=>{
  const source=createZoomTiles();source.configureZoomBands(contourReprojection)
  const layer=new TileLayer({opacity:.3,zIndex:1000,source});map.addLayer(layer);return layer
 },stop:layer=>map.removeLayer(layer)},
 debugBands:{start:()=>useOverlay('triangles'),stop:part=>releaseOverlay(part)},
 debugTargets:{start:()=>useOverlay('tiles'),stop:part=>releaseOverlay(part)},
 debugTiles:{start:()=>setDebugTiles(baseSource,true),stop:()=>setDebugTiles(baseSource,false)}
}
// The canvas memory and worker pool numbers need no switch: they run, in the menu's readouts, while debug mode is on.
const canvasReadout=Object.assign(document.createElement('pre'),{id:'debug-canvas',className:'debug-readout'});document.querySelector('#layers-debug')?.after(canvasReadout)
const poolReadout=Object.assign(document.createElement('pre'),{id:'debug-pool',className:'debug-readout'});canvasReadout.after(poolReadout)
let canvasMemoryOff=null,poolUsageOff=null,startupOff=null
const debugRunning={} // (Map is OpenLayers' here)
function applyDebug(){
 if(debugActive()&&!canvasMemoryOff)canvasMemoryOff=enableCanvasMemoryDiagnostic(canvasReadout)
 else if(!debugActive()&&canvasMemoryOff){canvasMemoryOff();canvasMemoryOff=null}
 if(debugActive()&&!poolUsageOff)poolUsageOff=enablePoolUsageReadout(workerPool(),poolReadout)
 else if(!debugActive()&&poolUsageOff){poolUsageOff();poolUsageOff=null}
 if(debugActive()&&!startupOff)startupOff=attachStartupReadout(poolReadout)
 else if(!debugActive()&&startupOff){startupOff();startupOff=null}
 for(const [name,tool] of Object.entries(debugTools)){
  const on=debugFlag(name)
  if(on&&!(name in debugRunning))debugRunning[name]={handle:tool.start()}
  else if(!on&&name in debugRunning){tool.stop(debugRunning[name].handle);delete debugRunning[name]}
 }
}
applyDebug()
import {readState,syncUrl} from './map/state/url.js?v=app-state-v1'
function applyState(s){const code=[...document.querySelectorAll('#projection option')].map(option=>option.value).includes(s.projection)?s.projection:'EPSG:3857';map.setView(CanonicalZoom.createView(code,s.center,s.zoom,s.rotation,map.getSize()));document.querySelector('#projection').value=code}
const initial=readState(); if(initial) applyState(initial)
syncUrl(map,applyState)
import {attachScale} from './map/controls/scale.js?v=scale-bar-v4'
attachScale(map)
attachDebugMenu(applyDebug)
const cards=attachMapLayerCards({
 topoPreview:'https://tile.opentopomap.org/12/2136/1456.png',
 aerialPreview:`${WORLD_IMAGERY}/tile/12/1456/2136`,
 onModeChange(mode){topo.setVisible(mode==='topo');aerial.setVisible(mode==='aerial')}
})
import {nationalLayer,swiss,france,norway,belgium,SWISS_CAPABILITIES} from './map/layers/national.js?v=warp-queue-v4'
nationalLayer(map,{name:'Switzerland',border:'ch',source:swiss,cards,contourReprojection,offlineExtraUrls:[SWISS_CAPABILITIES],
 preview:'https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.pixelkarte-farbe/default/current/3857/12/2136/1456.jpeg'})
nationalLayer(map,{name:'France',border:'fr',source:france,cards,contourReprojection,
 preview:'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&FORMAT=image/png&TILEMATRIXSET=PM&TILEMATRIX=12&TILEROW=1458&TILECOL=2126'})
nationalLayer(map,{name:'Norway',border:'no',source:norway,cards,contourReprojection,
 preview:'https://cache.kartverket.no/v1/wmts/1.0.0/topo/default/webmercator/12/1152/2143.png'})
nationalLayer(map,{name:'Belgium',border:'be',source:belgium,cards,contourReprojection,
 preview:'https://cartoweb.wmts.ngi.be/1.0.0/topo/default/3857/12/1387/2106.png'})

// Projections that cannot show the current location are greyed out.
function updateProjectionOptions(){
 const viewport=ProjectionViewport.fromMap(map)
 for(const option of document.querySelector('#projection').options){const available=viewport.canSwitchTo(option.value);option.disabled=!available;option.title=available?'':'Not available at this location'}
}
map.on('moveend',updateProjectionOptions);map.on('change:view',updateProjectionOptions);updateProjectionOptions()
document.querySelector('#projection').addEventListener('change',event=>{
 const selector=event.target,previous=map.getView().getProjection().getCode()
 try{
  contourReprojection.zoomSupervisor.anticipateProjectionTranslation(selector.value,'EPSG:3857').catch(()=>{})
  map.setView(ProjectionViewport.fromMap(map).switchTo(selector.value).view)
 }catch(error){
  // Unavailable options are disabled; keep the current projection otherwise.
  if(!(error instanceof ProjectionUnavailableError))throw error
  selector.value=previous;updateProjectionOptions()
 }
})

import {RoutePlanner} from './map/planner/editor.js?v=hot-swap-v1'
const planner=new RoutePlanner(map, navigation)

import {addSteepnessLayer} from './map/layers/steepness.js?v=sw-log-v1'
addSteepnessLayer(map,contourReprojection)
import {addWinterSunLayer,addSeasonalSunLayer} from './map/layers/winter-sun.js?v=hot-swap-v1'
addWinterSunLayer(map,contourReprojection)
addSeasonalSunLayer(map,contourReprojection)

import {addDistortionLayer} from './map/layers/distortion-layer.js?v=debug-menu-v8'
addDistortionLayer(map)

import {addAntarcticaLayer} from './map/layers/antarctica.js?v=footprint-v1'
addAntarcticaLayer(map,cards)
attachArcticImagery(map,aerial,cards)

import {addSnowSeasonLayer} from './map/layers/snow-season.js?v=hot-swap-v1'
const snowSeasons=addSnowSeasonLayer(map)

import {addCadastreLayer} from './map/layers/cadastre.js?v=footprint-v1'
const cadastre=addCadastreLayer(map)

import {addPropertyListings} from './map/layers/properties.js?v=seasonal-inspect-v1'
addPropertyListings(map,{snowLayer:snowSeasons,cadastre})

if(globalThis.__startup)globalThis.__startup.setup=performance.now()
recordStartup(map)

// Offline tiles of earlier versions, in Cache Storage, are copied to IndexedDB
// in the background once the app is running (src/offline/tile-store.js); the
// startup report shows the progress ('frostmapper.tileMigration').
import {migrateLegacyTiles} from './offline/tile-store.js?v=offline-idb-v1'
import {storageLayers} from './map/storage/layers.js?v=spline-v2'
setTimeout(()=>{
 const progress=JSON.parse(localStorage.getItem('frostmapper.tileMigration')||'{}'),save=()=>localStorage.setItem('frostmapper.tileMigration',JSON.stringify(progress))
 progress.started=new Date().toISOString();save()
 migrateLegacyTiles({skip:id=>!!storageLayers(map).get(id)?.get('offlineStore'),onLayer:(layerId,copied)=>{progress[layerId]={copied,at:new Date().toISOString()};save()}})
  .then(()=>{progress.finished=new Date().toISOString();save()},error=>{progress.error=String(error?.message??error);save()})
},20000)
