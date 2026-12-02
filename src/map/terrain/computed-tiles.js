import {IndexedDBStore} from '../../tiles/stores.js?v=computed-tiles-v1'

// Computed terrain tiles (steepness, winter sun: PNGs of a few KB) kept in
// IndexedDB as the second tier of the source-tile memory cache
// (reprojection/refreshable-tile-source.js): tiles it drops are written here
// in batches, and TerrainTiles (tile-loader.js) reads a tile from here before
// computing it. Reading and decoding one took about 1 ms on an iPhone, its
// job 13-60 ms (plus its elevation tiles).
//
// One level shared by all computed layers, owned by the cache itself (the
// store's anonymous owner, as the memory tier is shared by all sources): at
// most MAXIMUM records across layers, least recently used out. Owners
// (layers, offline downloads) can still claim records of their own; those
// follow their own policies. Keys are
// <kind>/<z>/<x>/<y>. A record's version is the job module's URL (with its
// version tag), so tiles of an earlier computation are not used. Elevation
// changes upstream are not tracked: these are a cache.
//
// For the storage overview and its erase button it is a tile level
// (tiles/graph.js) without inputs: graph.name, storageUsage, setPolicy,
// clearOwner.
const DATABASE='frostmapper-terrain',MAXIMUM=4096
class ComputedTiles{
 constructor(){
  this.store=new IndexedDBStore({database:DATABASE,prefix:'computed',maximum:MAXIMUM})
  this.graph={name:'computed terrain',inputLevels:[],store:this.store}
 }
 storageUsage(){return this.store.usage()}
 setPolicy(owner,policy){this.store.setPolicy(owner,policy)}
 async clearOwner(owner){return await this.store.clearOwner(owner)??[]}
}
let shared=null
/** The app's level of computed terrain tiles. */
export function computedTiles(){return shared??=new ComputedTiles()}
