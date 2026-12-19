import {StoredTileIndex} from './tile-index.js?v=offline-v4'
import {tileCacheName} from './tile-store.js?v=offline-idb-v1'

// Offline tiles of a layer kept in a tile level (src/tiles/graph.js), with
// the interface of TileStore (tile-store.js) for downloads (tile-jobs.js)
// and the overview. The layer's offline download is an owner of the level's
// tiles ('offline:<layer>') that keeps everything it downloaded: tiles are
// stored once, whoever else uses them, and removing a region only releases
// this owner's claim (a tile goes when no owner is left). The level serves
// its stored tiles to the app itself, offline included.
//
// For layers whose offline tiles are elevation (steepness): the level is
// the shared elevation level. A level may key its tiles differently from the
// layer's grid: `level.keyOfUrl(url)` gives a tile's key and
// `level.coordsOf(key)` the grid tiles it serves (elevation: one source tile
// serves four). Tiles downloaded into Cache Storage by earlier versions were
// Terrarium elevation, no longer used: that cache is deleted.
const keyOfPath=url=>{const match=/(\d+)\/(\d+)\/(\d+)\.(?:png|webp)(?:$|\?)/.exec(url);return match?`${match[1]}/${match[2]}/${match[3]}`:null}

export class LevelTileStore extends EventTarget{
 static stores=new Map()
 /** The store of a layer's offline tiles in `level` (one per page). */
 static of(layerId,level){if(!this.stores.has(layerId))this.stores.set(layerId,new LevelTileStore(layerId,level));return this.stores.get(layerId)}
 constructor(layerId,level){
  super();Object.assign(this,{layerId,level});this.keyOf=url=>level.keyOfUrl?.(url)??keyOfPath(url);this.coordsOf=key=>level.coordsOf?.(key)??[key.split('/').map(Number)]
 this.owner=`offline:${layerId}`;this.index=null;this.loading=null;this.pending=false
  level.setPolicy(this.owner,{maximum:Infinity})
 }
 get supported(){return true}
 get count(){return this.index?.count??0}
 /** Bytes are counted with the layer's levels in the overview. */
 get bytes(){return 0}
 /** Loads the index of this owner's tiles once; resolves to the store. */
 load(){
  this.loading??=(async()=>{
   this.index=new StoredTileIndex()
   this.migrate()
   for(const {key} of await this.level.graph.store?.owned?.(this.owner)??[])for(const coord of this.coordsOf(key))this.index.add(...coord)
   this.changed();return this
  })()
  return this.loading
 }
 has(z,x,y){return this.index?.has(z,x,y)??false}
 /** Tiles the server does not have (404) are recorded as such: the level
  * then uses the nearest stored ancestor. */
 get acceptsMissing(){return true}
 /** Only tiles are stored (no extra files). */
 async hasFile(){return true}
 async put(url,blob,contentType,coord){
  const key=this.keyOf(url);if(!key)return
  await this.level.putTile(key,{png:blob?await blob.arrayBuffer():null},undefined,{owner:this.owner})
  // Every grid tile the stored tile serves is now available.
  if(coord)for(const served of this.coordsOf(key))this.index.add(...served)
  this.changed()
 }
 /** Claims a tile the level already stored (seen while browsing). */
 async adopt(url,coord){
  const key=this.keyOf(url);if(!key||!(await this.level.graph.store?.get(key)))return false
  this.level.touchTile(key,this.owner)
  let added=false
  for(const served of this.coordsOf(key))added=this.index.add(...served)||added
  if(added)this.changed()
  return true
 }
 async delete(url,coord){
  const key=this.keyOf(url);if(key)await this.level.releaseTile(key,this.owner)
  // The level's tile is gone for every grid tile it served.
  for(const served of key?this.coordsOf(key):[coord])this.index.remove(...served)
  this.changed()
 }
 async clear(){
  await this.level.clearOwner(this.owner)
  this.index=new StoredTileIndex();this.loading=Promise.resolve(this);this.changed()
 }
 changed(){
  if(this.pending)return
  this.pending=true;queueMicrotask(()=>{this.pending=false;this.dispatchEvent(new Event('change'))})
 }
 /** Writes pending claims. */
 async flush(){await this.level.graph.store?.flush?.()}
 // Tiles of this layer downloaded into Cache Storage by earlier versions:
 // deleted, not waited for (Cache Storage may not answer, see tile-store.js).
 migrate(){
  const name=tileCacheName(this.layerId)
  globalThis.caches?.has(name).then(found=>found&&caches.delete(name)).catch(()=>{})
 }
}
