// Download policies per tile host, from each provider's published terms and
// load measurements (see "Offline maps" in the README):
// - rate/burst: token bucket for offline downloads (requests per second);
// - averageBytes: typical tile size, used to estimate download size until
//   enough tiles of a layer are stored to measure it;
// - decibels: the PSNR that AVIF encoding aims for;
// - httpCache: the host sends cache lifetimes (Cache-Control max-age), so
//   tiles the map loaded this session can be taken from the browser's HTTP
//   cache without a request (and without a token).
// Hosts without a policy offer no offline download.
const PROVIDERS=[
 // Volunteer-run; welcomes app use but not mass downloads. ~32 KB measured.
 {match:host=>host==='tile.opentopomap.org',name:'OpenTopoMap',httpCache:true,rate:3,burst:6,averageBytes:32e3},
 // CC BY 4.0. Tiles from zoom 12 contain Geovekst data that the terms say
 // may not be copied without the rights holders' permission.
 {match:host=>host==='cache.kartverket.no',name:'Kartverket',httpCache:true,rate:10,burst:20,averageBytes:30e3, avifBytes:5.6e3,decibels:36,
  avif:path=>/^\/v1\/wmts\/1\.0\.0\/topo\/default\/webmercator\//.test(path)},
 // Etalab 2.0; the Géoplateforme WMTS has no published request limit.
 {match:host=>host==='data.geopf.fr',name:'IGN',rate:20,burst:40,averageBytes:40e3},
 // Free geodata; fair use 1,200 WMTS requests per minute; local caches are
 // anticipated by the WMTS documentation.
 {match:host=>host==='geo.admin.ch'||host.endsWith('.geo.admin.ch'),name:'swisstopo',httpCache:true,rate:15,burst:30,averageBytes:30e3},
 // Mapterhorn elevation (lossless Terrarium WebP, 512 px), served through
 // Cloudflare with a one-week max-age; no published request limit, so a
 // modest rate for a community-funded project. ~50 KB measured.
 {match:host=>host==='tiles.mapterhorn.com',name:'Mapterhorn',httpCache:true,rate:20,burst:40,averageBytes:50e3},
 // BAS basemap (OGL 3.0) on ArcGIS Online.
 {match:host=>host==='tiles.arcgis.com',name:'BAS / ArcGIS Online',rate:10,burst:20,averageBytes:25e3, avifBytes:4.1e3,decibels:38,
  avif:path=>path.startsWith('/tiles/tPxy1hrFDhJfZ0Mf/arcgis/rest/services/Antarctica_and_the_Southern_Ocean/MapServer/tile/')}
]
export function tileProvider(url){
 let host;try{host=new URL(url).host}catch{return null}
 return PROVIDERS.find(provider=>provider.match(host))??null
}

/** Restrict AVIF to raster products tested for offline storage. */
export function supportsTileCompression(provider,url){
 return !!provider.avif?.(new URL(url).pathname)
}
