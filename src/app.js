import {enableCanvasMemoryDiagnostic} from './map/debug/canvas-memory.js?v=canvas-debug-v1'
if(new URL(location.href).searchParams.get('debugCanvas')==='1')enableCanvasMemoryDiagnostic()
import {enableOfflineStart} from './offline/register.js?v=offline-start-v1'
enableOfflineStart()
import {attachNavigation} from './map/controls/navigation.js?v=mapterhorn-v2'
import './map/projections/index.js?v=arctic-imagery-v1'
import Map from 'ol/Map.js'
import {defaults as defaultInteractions} from 'ol/interaction/defaults.js'
import {createMapView} from './map/projections/view.js?v=viewport-model'
import {ProjectionViewport,ProjectionUnavailableError} from './map/projections/viewport.js?v=projection-menu-v1'
import {CanonicalZoom} from './map/projections/canonical-zoom.js'
import {attachMapLayerCards} from './map/controls/map-layer-cards.js?v=map-layer-cards-v1'
import {attachArcticImagery} from './map/layers/arctic-imagery.js?v=arctic-imagery-v1'
import {createWorldImagery,WORLD_IMAGERY} from './map/layers/aerial-base.js?v=map-layer-cards-v1'
import {createOpenTopoMap} from './map/layers/topographic-base.js?v=idle-cache-v3'
import {BandReprojection} from './map/reprojection/band-reprojection.js?v=band-reprojection-v1'
import {enableTileLoadingWhileInteracting} from './map/interactive-tile-loading.js?v=gesture-loads-v1'
import {handleCancelledTouches} from './map/touch-cancellation.js?v=touch-cancel-v1'
import {trackReprojectedTiles} from './map/reprojection/reprojected-tiles.js?v=idle-cache-v3'
import {OccludableTileLayer,tileOcclusion} from './map/layers/occlusion.js?v=occlusion-v3'
// Tiles hidden under opaque national layers are skipped; ?occlusion=0 draws everything.
tileOcclusion.enabled=new URL(location.href).searchParams.get('occlusion')!=='0'
const baseSource=createOpenTopoMap()
const aerialSource=createWorldImagery()
const topo=new OccludableTileLayer({properties:{storageLabel:'OpenTopoMap'},preload:1,cacheSize:16384,source:baseSource})
const aerial=new OccludableTileLayer({visible:false,preload:1,source:aerialSource})
const map = new Map({target:'map',interactions:defaultInteractions({onFocusOnly:false}),layers:[topo,aerial],view:createMapView('EPSG:3857',[10,50],4)})
attachArcticImagery(map,aerial)
handleCancelledTouches(map)
const navigation = attachNavigation(map)
enableTileLoadingWhileInteracting(map)
trackReprojectedTiles(map)
const contourReprojection=new BandReprojection(map,{steps:4})
baseSource.configureZoomBands(contourReprojection)
aerialSource.configureZoomBands(contourReprojection)
if(new URL(location.href).searchParams.get('debugBands')==='1')import('./map/reprojection/debug-overlay.js?v=band-reprojection-v1').then(({SplineDebugOverlay})=>new SplineDebugOverlay(map,contourReprojection))
import {readState,syncUrl} from './map/state/url.js?v=app-state-v1'
function applyState(s){const code=[...document.querySelectorAll('#projection option')].map(option=>option.value).includes(s.projection)?s.projection:'EPSG:3857';map.setView(CanonicalZoom.createView(code,s.center,s.zoom,s.rotation,map.getSize()));document.querySelector('#projection').value=code}
const initial=readState(); if(initial) applyState(initial)
syncUrl(map,applyState)
import {attachScale} from './map/controls/scale.js?v=scale-bar-v2'
attachScale(map)
let antarctica
function updateTopoVisibility(){
 const basCoversView=antarctica?.getVisible()&&map.getView().getProjection().getCode()==='EPSG:3031'
 topo.setVisible(!aerial.getVisible()&&!basCoversView)
}
const cards=attachMapLayerCards({
 topoPreview:'https://tile.opentopomap.org/12/2136/1456.png',
 aerialPreview:`${WORLD_IMAGERY}/tile/12/1456/2136`,
 onModeChange(mode){aerial.setVisible(mode==='aerial');updateTopoVisibility()}
})
import {nationalLayer,swiss,france,norway,belgium,SWISS_CAPABILITIES} from './map/layers/national.js?v=map-layer-cards-v1'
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

import {RoutePlanner} from './map/planner/editor.js?v=terrain-field-v1'
const planner=new RoutePlanner(map, navigation)

import {addSteepnessLayer} from './map/layers/steepness.js?v=terrain-field-v1'
addSteepnessLayer(map,contourReprojection)
import {addWinterSunLayer,addSeasonalSunLayer} from './map/layers/winter-sun.js?v=idle-cache-v3'
addWinterSunLayer(map,contourReprojection)
addSeasonalSunLayer(map,contourReprojection)

import {addDistortionLayer} from './map/layers/distortion-layer.js?v=distortion-v5'
addDistortionLayer(map)

import {addAntarcticaLayer} from './map/layers/antarctica.js?v=map-layer-cards-v1'
antarctica=addAntarcticaLayer(map,cards)
antarctica.on('change:visible',updateTopoVisibility)
map.on('change:view',updateTopoVisibility)
updateTopoVisibility()

import {addSnowSeasonLayer} from './map/layers/snow-season.js?v=idle-cache-v3'
const snowSeasons=addSnowSeasonLayer(map)

import {addCadastreLayer} from './map/layers/cadastre.js?v=responsive-v7'
const cadastre=addCadastreLayer(map)

import {addPropertyListings} from './map/layers/properties.js?v=seasonal-inspect-v1'
addPropertyListings(map,{snowLayer:snowSeasons,cadastre})
