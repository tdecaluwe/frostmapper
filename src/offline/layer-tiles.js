import {equivalent} from 'ol/proj.js'
import {tileProvider} from './tile-providers.js?v=offline-v4'

// What a map layer offers offline: its tile grid and projection, the URL of
// each tile, the provider policy for its host, and what restricts its tiles:
// the layer's border coverage (national layers; see layers/coverage.js) and
// a margin of neighbour tiles (steepness needs the elevation tiles around
// each slope tile). Layer properties:
// - `tileCoverage`: coverage index with `classify([z,x,y])`;
// - `offlineTiles`: {url(z,x,y), margin} when stored tiles differ from the
//   layer's own (steepness: AWS elevation tiles);
// - `offlineExtraUrls`: files needed at startup (WMTS capabilities).
// With `map`, `occluders` are the layers above that hide this one where
// they are drawn (as the map skips those tiles, see layers/occlusion.js):
// visible, fully opaque, with a border coverage, in the same tile grid.
// `storeOf(layer)` gives an occluder's offline tile store: its tiles hide
// this layer's only where they are stored, since where its download failed
// or never ran the map falls back to this layer (see tile-region.js).
// Returns null for layers without downloadable tiles.
export function layerTiles(layer,map=null,{storeOf=null}={}){
 const source=layer?.getSource?.(),grid=source?.getTileGrid?.(),projection=source?.getProjection?.()
 if(!grid||!projection)return null
 const custom=layer.get('offlineTiles'),urlFunction=source.getTileUrlFunction?.()
 const url=custom?.url??((z,x,y)=>urlFunction?.([z,x,y],1,projection))
 const template=custom?custom.url(0,0,0):source.getUrls?.()?.[0]
 const provider=template&&tileProvider(template)
 if(!provider)return null
 return {
  id:layer.get('storageId')??layer.get('storageLabel'),grid,projection,url,provider,
  minZoom:grid.getMinZoom(),maxZoom:grid.getMaxZoom(),
  coverage:layer.get('tileCoverage')??null,margin:custom?.margin??0,
  extraUrls:layer.get('offlineExtraUrls')??[],
  occluders:map?occludersAbove(map,layer,grid,projection,storeOf):[]
 }
}

/** Opaque bordered layers drawn above `layer`, as offline occluders:
 * {classifyExtent, extent, minZoom, maxZoom (zooms it draws), store,
 * storedMaxZoom}; `stored` (its tile index) is set once the store loaded. */
export function occludersAbove(map,layer,grid,projection,storeOf=null){
 // Render order: layer order, stably sorted by z-index (as OpenLayers).
 const layers=map.getAllLayers().map((l,i)=>({l,i})).sort((a,b)=>(a.l.getZIndex()??0)-(b.l.getZIndex()??0)||a.i-b.i).map(({l})=>l)
 const index=layers.indexOf(layer);if(index<0)return []
 const occluders=[]
 for(const upper of layers.slice(index+1)){
  const coverage=upper.get('tileCoverage'),source=upper.getSource?.()
  if(!coverage?.classifyExtent||!upper.getVisible()||upper.getOpacity()<1||!source||source.getState?.()!=='ready')continue
  const sourceProjection=source.getProjection?.(),upperGrid=source.getTileGrid?.()
  if(!sourceProjection||!equivalent(sourceProjection,projection)||!upperGrid||!sameGrid(grid,upperGrid))continue
  const minLayer=upper.getMinZoom(),maxLayer=upper.getMaxZoom()
  occluders.push({
   classifyExtent:coverage.classifyExtent,extent:coverage.extent,
   // OpenLayers draws a layer at view zooms in (minZoom, maxZoom], from its
   // grid's coarsest zoom, and scales up its deepest tiles beyond that.
   minZoom:Math.max(upperGrid.getMinZoom(),Number.isFinite(minLayer)?Math.floor(minLayer)+1:-Infinity),
   maxZoom:Number.isFinite(maxLayer)?Math.floor(maxLayer):Infinity,
   storedMaxZoom:upperGrid.getMaxZoom(),
   store:storeOf?.(upper)??null
  })
 }
 return occluders
}
// Same tiles at every zoom both have (quadtree grids: origin, resolutions, tile size).
function sameGrid(a,b){
 const zs=Math.min(a.getMaxZoom(),b.getMaxZoom())
 for(let z=Math.max(a.getMinZoom(),b.getMinZoom());z<=zs;z++){
  const ea=a.getTileCoordExtent([z,0,0]),eb=b.getTileCoordExtent([z,0,0])
  if(ea.some((v,i)=>Math.abs(v-eb[i])>1e-6*Math.abs(ea[2]-ea[0])))return false
 }
 return true
}
