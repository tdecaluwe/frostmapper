// Download policies per tile host, from each provider's published terms and
// load measurements (see "Offline maps" in the README):
// - rate/burst: token bucket for offline downloads (requests per second);
// - averageBytes: typical tile size, used to estimate download size until
//   enough tiles of a layer are stored to measure it;
// - httpCache: the host sends cache lifetimes (Cache-Control max-age), so
//   tiles the map loaded this session can be taken from the browser's HTTP
//   cache without a request (and without a token).
// Hosts without a policy offer no offline download.
const PROVIDERS=[
 // Volunteer-run; welcomes app use but not mass downloads. ~32 KB measured.
 {match:host=>host==='tile.opentopomap.org',name:'OpenTopoMap',httpCache:true,rate:2,burst:4,averageBytes:32e3},
 // CC BY 4.0. Tiles from zoom 12 contain Geovekst data that the terms say
 // may not be copied without the rights holders' permission.
 {match:host=>host==='cache.kartverket.no',name:'Kartverket',httpCache:true,rate:5,burst:10,averageBytes:30e3},
 // Etalab 2.0; the Géoplateforme WMTS has no published request limit.
 {match:host=>host==='data.geopf.fr',name:'IGN',rate:10,burst:20,averageBytes:40e3},
 // Free geodata; fair use 1,200 WMTS requests per minute; local caches are
 // anticipated by the WMTS documentation.
 {match:host=>host==='geo.admin.ch'||host.endsWith('.geo.admin.ch'),name:'swisstopo',httpCache:true,rate:10,burst:20,averageBytes:30e3},
 // Open data on AWS (Mapzen terrain tiles, lossless elevation PNGs).
 {match:host=>host==='s3.amazonaws.com',name:'AWS Terrain Tiles',rate:20,burst:40,averageBytes:100e3},
 // BAS basemap (OGL 3.0) on ArcGIS Online.
 {match:host=>host==='tiles.arcgis.com',name:'BAS / ArcGIS Online',rate:5,burst:10,averageBytes:25e3}
]
export function tileProvider(url){
 let host;try{host=new URL(url).host}catch{return null}
 return PROVIDERS.find(provider=>provider.match(host))??null
}
