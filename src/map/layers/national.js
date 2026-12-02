import {persistToggle,savedState} from '../state/persisted.js?v=app-state-v1'
import {layerMenu} from '../controls/layer-menus.js?v=layer-menus-v1'
import {OccludableTileLayer} from './occlusion.js?v=occlusion-v3'
import XYZ from 'ol/source/XYZ.js'
import WMTS,{optionsFromCapabilities} from 'ol/source/WMTS.js'
import WMTSCapabilities from 'ol/format/WMTSCapabilities.js'
import WMTSTileGrid from 'ol/tilegrid/WMTS.js'
import {ZoomBandSource} from '../reprojection/zoom-band-source.js?v=computed-tiles-v1'
import {clipLayer,restrictTileRequests} from './clip.js?v=offline-v4'
// `coverageLoading` (until the border and source are ready, when the layer
// will be shown): the layers below wait briefly instead of requesting tiles
// it may hide (see occlusion.js).
export function nationalLayer(map,{name,border,source,contourReprojection,offlineExtraUrls=[]}){const layer=new OccludableTileLayer({properties:{storageLabel:name,offlineExtraUrls},visible:false,preload:2,cacheSize:16384});map.addLayer(layer);if(savedState(`layer:${name}`)?.visible!==false)layer.set('coverageLoading',true);const loaded=()=>{layer.unset('coverageLoading');map.render()};const label=document.createElement('label'),input=document.createElement('input');input.type='checkbox';label.append(input,` ${name}`);layerMenu('map').append(label);input.disabled=true;Promise.all([clipLayer(map,layer,new URL(`../../../data/${border}.geojson`,import.meta.url)),source()]).then(([data,s])=>{layer.set('tileCoverage',restrictTileRequests(s,data));if(contourReprojection)s.configureZoomBands(contourReprojection);layer.setSource(s);input.disabled=false;input.checked=true;layer.setVisible(true);persistToggle(`layer:${name}`,input,{layer});loaded()}).catch(e=>{loaded();label.title=`Layer unavailable: ${e.message}`;console.error(name,e)});input.addEventListener('change',()=>layer.setVisible(input.checked))}
export const SWISS_CAPABILITIES='https://wmts.geo.admin.ch/EPSG/3857/1.0.0/WMTSCapabilities.xml'
export const swiss=async()=>{const r=await fetch(SWISS_CAPABILITIES);if(!r.ok)throw Error('Capabilities unavailable');const opts=optionsFromCapabilities(new WMTSCapabilities().read(await r.text()),{layer:'ch.swisstopo.pixelkarte-farbe',matrixSet:'3857_19'});if(!opts)throw Error('Layer unavailable');return new (ZoomBandSource(WMTS))({...opts,crossOrigin:'anonymous',attributions:'© swisstopo',wrapX:true})}
export const france=async()=>new (ZoomBandSource(WMTS))({url:'https://data.geopf.fr/wmts',layer:'GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2',matrixSet:'PM',format:'image/png',projection:'EPSG:3857',tileGrid:new WMTSTileGrid({origin:[-20037508.342789244,20037508.342789244],resolutions:Array.from({length:20},(_,i)=>156543.03392804097/2**i),matrixIds:Array.from({length:20},(_,i)=>String(i))}),style:'normal',attributions:'© IGN',crossOrigin:'anonymous',wrapX:true})
export const norway=async()=>new (ZoomBandSource(XYZ))({url:'https://cache.kartverket.no/v1/wmts/1.0.0/topo/default/webmercator/{z}/{y}/{x}.png',attributions:'© Kartverket',crossOrigin:'anonymous',maxZoom:18})
// NGI CartoWeb topographic map; its EPSG:3857 matrix set has zooms 7 to 17.
export const belgium=async()=>new (ZoomBandSource(XYZ))({url:'https://cartoweb.wmts.ngi.be/1.0.0/topo/default/3857/{z}/{y}/{x}.png',attributions:'© NGI-IGN',crossOrigin:'anonymous',minZoom:7,maxZoom:17})
