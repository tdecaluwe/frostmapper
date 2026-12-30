import XYZ from 'ol/source/XYZ.js'
import {imageryTileLoad} from './imagery-tile-load.js?v=aerial-overzoom-v1'
import {ZoomBandSource} from '../reprojection/zoom-band-source.js?v=stored-tiles-v1'

export const WORLD_IMAGERY='https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer'
export function createWorldImagery(){
 return new (ZoomBandSource(XYZ))({
  url:`${WORLD_IMAGERY}/tile/{z}/{y}/{x}`,
  crossOrigin:'anonymous',
  maxZoom:19,
  tileLoadFunction:imageryTileLoad(WORLD_IMAGERY),
  attributions:'Imagery © Esri, Vantor, Earthstar Geographics, and the GIS User Community'
 })
}
