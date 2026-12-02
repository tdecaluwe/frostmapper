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
// With `map`, `occluderLayers` are the layers above that may hide this one
// (Occludable layers, see map/layers/occlusion.js), each with its offline
// store from `storeOf(layer)`; `prepareOccluders` turns them into
// `occluders` (Occluder#offline, map/layers/occluder.js) once their stores are loaded: a layer
// hides this one's tiles only where its own tiles are stored, since where its
// download failed or never ran the map falls back to this layer.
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
  occluderLayers:map?occludersAbove(map,layer,storeOf):[],occluders:[]
 }
}

/** Layers drawn above `layer` that can hide it offline, with their stores. */
export function occludersAbove(map,layer,storeOf=null){
 // Render order: layer order, stably sorted by z-index (as OpenLayers).
 const layers=map.getAllLayers().map((l,i)=>({l,i})).sort((a,b)=>(a.l.getZIndex()??0)-(b.l.getZIndex()??0)||a.i-b.i).map(({l})=>l)
 const index=layers.indexOf(layer)
 if(index<0)return []
 return layers.slice(index+1).filter(upper=>typeof upper.offlineOccluder==='function').map(upper=>({layer:upper,store:storeOf?.(upper)??null}))
}

/** Loads the stores of `tiles.occluderLayers` and sets `tiles.occluders`:
 * those that hide anything now (visible, opaque, bordered). A layer without
 * a store is left out: nothing of it is known to be stored. */
export async function prepareOccluders(tiles){
 const occluders=await Promise.all(tiles.occluderLayers.map(async({layer,store})=>{
  if(!store)return null
  await store.load()
  return layer.offlineOccluder(tiles,store.index)
 }))
 tiles.occluders=occluders.filter(Boolean)
 return tiles
}
