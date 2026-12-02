import {persistToggle} from '../state/persisted.js?v=app-state-v1'
import {layerMenu} from '../controls/layer-menus.js?v=layer-menus-v1'
import TileLayer from 'ol/layer/Tile.js'
import XYZ from 'ol/source/XYZ.js'
import {TerrainTiles} from '../terrain/tile-loader.js?v=computed-tiles-v1'
import {computedTiles} from '../terrain/computed-tiles.js?v=computed-tiles-v1'
import {LevelTileStore} from '../../offline/level-tile-store.js?v=mapterhorn-v2'
import {ZoomBandSource} from '../reprojection/zoom-band-source.js?v=computed-tiles-v1'
import {SLOPE_BANDS} from '../terrain/slope.js?v=palette-v2'
import {workerPool} from '../../workers/pool.js?v=responsive-v7'
import {elevationTiles} from '../terrain/elevation-level.js?v=computed-tiles-v1'
import {ELEVATION_ATTRIBUTION,sourceKeyOf,sourceUrl} from '../terrain/elevation.js?v=mapterhorn-v2'

// Steepness tiles are computed by pool jobs from the shared elevation level
// (terrain/tile-loader.js); neighbouring tiles (one 8×8 block) share a
// worker and its decoded elevation. The storage overview counts the
// elevation level under this layer.
const SLOPE_JOB=new URL('../terrain/slope-job.js?v=mapterhorn-v2',import.meta.url).href

export function addSteepnessLayer(map,contourReprojection){
 const container=document.createElement('div'),label=document.createElement('label'),toggle=document.createElement('input')
 toggle.type='checkbox';label.append(toggle,' Steepness');container.append(label)
 const legend=document.createElement('div');legend.className='slope-legend';legend.hidden=true
 for(const band of SLOPE_BANDS){
  const item=document.createElement('span'),swatch=document.createElement('i')
  swatch.style.backgroundColor=`rgb(${band.color.join(',')})`;item.append(swatch,band.label);legend.append(item)
 }
 const note=document.createElement('small');note.textContent='Terrain estimate · below 15° transparent';legend.append(note)
 const status=document.createElement('small');status.className='slope-status';status.setAttribute('role','status');legend.append(status)
 container.append(legend);layerMenu('data').append(container)
 // Computed tiles the memory cache drops are kept in IndexedDB (computed-tiles.js).
 const stored=computedTiles()
 const tiles=new TerrainTiles({job:SLOPE_JOB,owner:'Steepness',stored,kind:'slope',affinity:(z,x,y)=>`slope/${z}/${x>>3}/${y>>3}`,onError:error=>{status.textContent=`Terrain unavailable: ${error}`}})
 const source=new (ZoomBandSource(XYZ))({
  projection:'EPSG:3857',url:'slope://{z}/{x}/{y}',maxZoom:15,wrapX:true,transition:0,interpolate:false,
  tileLoadFunction:tile=>tiles.load(tile),
  attributions:ELEVATION_ATTRIBUTION
 })
 source.configureZoomBands(contourReprojection)
 // Offline: slope tiles are computed from elevation tiles, each needing its
 // four neighbours (see slope-job.js), so downloads fetch the source tiles
 // serving those, with a one-tile border (x wraps and y clamps as in the worker).
 const offlineTiles={margin:1,url:(z,x,y)=>sourceUrl(sourceKeyOf(z,x,y))}
 const elevationLevel=elevationTiles(workerPool())
 elevationLevel.setPolicy('Steepness',{maximum:1000})
 // Offline downloads keep their elevation tiles in the same level.
 const offlineStore=()=>LevelTileStore.of('Steepness',elevationLevel)
 const layer=new TileLayer({properties:{storageLabel:'Steepness',storageLevels:[elevationLevel,stored],offlineTiles,offlineStore},source,visible:false,opacity:.65,zIndex:10,preload:0,cacheSize:256})
 map.addLayer(layer)
 toggle.addEventListener('change',()=>{layer.setVisible(toggle.checked);legend.hidden=!toggle.checked})
 persistToggle('layer:steepness',toggle,{layer})
 return layer
}
