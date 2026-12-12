import {tileProvider,supportsTileCompression} from './tile-providers.js?v=offline-avif-v1'

// What a map layer offers offline: its tile grid and projection, the URL of
// each tile, the provider policy for its host, and what restricts its tiles:
// the layer's border coverage (national layers; see layers/coverage.js) and
// a margin of neighbour tiles (steepness needs the elevation tiles around
// each slope tile). Layer properties:
// - `tileCoverage`: coverage index with `classify([z,x,y])`;
// - `offlineTiles`: {url(z,x,y), margin} when stored tiles differ from the
//   layer's own (steepness: AWS elevation tiles);
// - `offlineExtraUrls`: files needed at startup (WMTS capabilities).
// Returns null for layers without downloadable tiles.
export function layerTiles(layer){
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
  avif:supportsTileCompression(provider,template),
  coverage:layer.get('tileCoverage')??null,margin:custom?.margin??0,
  extraUrls:layer.get('offlineExtraUrls')??[]
 }
}
