// Download policies per tile host, from each provider's published terms and
// load measurements (see "Offline maps" in the README):
// - rate/burst: token bucket for offline downloads (requests per second);
// - maxTiles: largest single download of one layer for one view;
// - maxZoom: highest zoom that may be stored offline, where terms restrict it.
// Hosts without a policy offer no offline download.
const PROVIDERS=[
 // Volunteer-run; welcomes app use but not mass downloads.
 {match:host=>host==='tile.opentopomap.org',name:'OpenTopoMap',rate:2,burst:4,maxTiles:3000},
 // CC BY 4.0, but tiles from zoom 12 contain Geovekst data that may not be
 // copied without the rights holders' permission.
 {match:host=>host==='cache.kartverket.no',name:'Kartverket',rate:5,burst:10,maxTiles:10000,maxZoom:11},
 // Etalab 2.0; the Géoplateforme WMTS has no published request limit.
 {match:host=>host==='data.geopf.fr',name:'IGN',rate:10,burst:20,maxTiles:20000},
 // Free geodata; fair use 1,200 WMTS requests per minute; local caches are
 // anticipated by the WMTS documentation.
 {match:host=>host==='geo.admin.ch'||host.endsWith('.geo.admin.ch'),name:'swisstopo',rate:10,burst:20,maxTiles:20000},
 // Open data on AWS (Mapzen terrain tiles).
 {match:host=>host==='s3.amazonaws.com',name:'AWS Terrain Tiles',rate:20,burst:40,maxTiles:20000},
 // BAS basemap (OGL 3.0) on ArcGIS Online.
 {match:host=>host==='tiles.arcgis.com',name:'BAS / ArcGIS Online',rate:5,burst:10,maxTiles:5000}
]
export function tileProvider(url){
 let host;try{host=new URL(url).host}catch{return null}
 return PROVIDERS.find(provider=>provider.match(host))??null
}
