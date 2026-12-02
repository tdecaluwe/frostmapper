import {enableCanvasMemoryDiagnostic} from './map/debug/canvas-memory.js?v=canvas-debug-v1'
if(new URL(location.href).searchParams.get('debugCanvas')==='1')enableCanvasMemoryDiagnostic()
import {enableOfflineStart} from './offline/register.js?v=offline-start-v1'
enableOfflineStart()
import {attachNavigation} from './map/controls/navigation.js?v=tile-owners-v1'
import './map/projections/index.js?v=antarctica-v1'
import Map from 'ol/Map.js'
import {defaults as defaultInteractions} from 'ol/interaction/defaults.js'
import {createMapView} from './map/projections/view.js?v=viewport-model'
import {ProjectionViewport,ProjectionUnavailableError} from './map/projections/viewport.js?v=projection-menu-v1'
import {CanonicalZoom} from './map/projections/canonical-zoom.js'
import {createOpenTopoMap} from './map/layers/topographic-base.js?v=band-default-v1'
import {ContourReprojection} from './map/reprojection/contour-reprojection.js?v=tile-owners-v1'
import {enableTileLoadingWhileInteracting} from './map/interactive-tile-loading.js'
import {handleCancelledTouches} from './map/touch-cancellation.js?v=touch-cancel-v1'
import {trackReprojectedTiles} from './map/reprojection/reprojected-tiles.js?v=band-atlas-v1'
import {OccludableTileLayer,tileOcclusion} from './map/layers/occlusion.js?v=occlusion-v3'
// Tiles hidden under opaque national layers are skipped; ?occlusion=0 draws everything.
tileOcclusion.enabled=new URL(location.href).searchParams.get('occlusion')!=='0'
const baseSource=createOpenTopoMap()
const map = new Map({target:'map',interactions:defaultInteractions({onFocusOnly:false}),layers:[new OccludableTileLayer({properties:{storageLabel:'OpenTopoMap'},preload:1,cacheSize:16384,source:baseSource})],view:createMapView('EPSG:3857',[10,50],4)})
handleCancelledTouches(map)
const navigation = attachNavigation(map)
enableTileLoadingWhileInteracting(map)
trackReprojectedTiles(map)
const contourReprojection=new ContourReprojection(map,{steps:4})
baseSource.configureZoomBands(contourReprojection)
if(new URL(location.href).searchParams.get('debugBands')==='1')import('./map/reprojection/debug-overlay.js?v=band-default-v1').then(({ContourDebugOverlay})=>new ContourDebugOverlay(map,contourReprojection))
import {readState,syncUrl} from './map/state/url.js?v=app-state-v1'
function applyState(s){const code=[...document.querySelectorAll('#projection option')].map(option=>option.value).includes(s.projection)?s.projection:'EPSG:3857';map.setView(CanonicalZoom.createView(code,s.center,s.zoom,s.rotation,map.getSize()));document.querySelector('#projection').value=code}
const initial=readState(); if(initial) applyState(initial)
syncUrl(map,applyState)
import {attachScale} from './map/controls/scale.js?v=scale-bar-v2'
attachScale(map)
import {nationalLayer,swiss,SWISS_CAPABILITIES} from './map/layers/national.js?v=belgium-v1'
nationalLayer(map,{name:'Switzerland',border:'ch',source:swiss,contourReprojection,offlineExtraUrls:[SWISS_CAPABILITIES]})
import {france} from './map/layers/national.js?v=belgium-v1'
nationalLayer(map,{name:'France',border:'fr',source:france,contourReprojection})
import {norway} from './map/layers/national.js?v=belgium-v1'
nationalLayer(map,{name:'Norway',border:'no',source:norway,contourReprojection})
import {belgium} from './map/layers/national.js?v=belgium-v1'
nationalLayer(map,{name:'Belgium',border:'be',source:belgium,contourReprojection})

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

import {RoutePlanner} from './map/planner/editor.js?v=tile-owners-v1'
new RoutePlanner(map, navigation)

import {addSteepnessLayer} from './map/layers/steepness.js?v=tile-owners-v1'
addSteepnessLayer(map,contourReprojection)
import {addWinterSunLayer,addSeasonalSunLayer} from './map/layers/winter-sun.js?v=tile-owners-v1'
addWinterSunLayer(map,contourReprojection)
addSeasonalSunLayer(map,contourReprojection)

import {addDistortionLayer} from './map/layers/distortion-layer.js?v=distortion-v5'
addDistortionLayer(map)

import {addSkiTrek} from './map/layers/ski-trek.js?v=seasonal-inspect-v1'
addSkiTrek(map)

import {addAntarcticaLayer} from './map/layers/antarctica.js?v=band-default-v1'
addAntarcticaLayer(map)

import {addSnowSeasonLayer} from './map/layers/snow-season.js?v=chunk-grid-v1'
const snowSeasons=addSnowSeasonLayer(map)

import {addCadastreLayer} from './map/layers/cadastre.js?v=seasonal-inspect-v1'
const cadastre=addCadastreLayer(map)

import {addPropertyListings} from './map/layers/properties.js?v=seasonal-inspect-v1'
addPropertyListings(map,{snowLayer:snowSeasons,cadastre})
