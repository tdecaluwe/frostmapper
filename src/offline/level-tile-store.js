import {StoredTileIndex} from './tile-index.js?v=offline-v4'
import {tileCacheName} from './tile-store.js?v=offline-v4'

// Offline tiles of a layer kept in a tile level (src/tiles/graph.js), with
// the interface of TileStore (tile-store.js) for downloads (tile-jobs.js)
// and the overview. The layer's offline download is an owner of the level's
// tiles ('offline:<layer>') that keeps everything it downloaded: tiles are
// stored once, whoever else uses them, and removing a region only releases
// this owner's claim (a tile goes when no owner is left). The level serves
// its stored tiles to the app itself, offline included.
//
// For layers whose offline tiles are elevation (steepness): the level is
// the shared elevation level. Tiles downloaded into Cache Storage before are
// moved into the level once.
const keyOf=url=>{const match=/(\d+)\/(\d+)\/(\d+)\.png(?:$|\?)/.exec(url);return match?`${match[1]}/${match[2]}/${match[3]}`:null}

export class LevelTileStore extends EventTarget{
 static stores=new Map()
 /** The store of a layer's offline tiles in `level` (one per page). */
 static of(layerId,level){if(!this.stores.has(layerId))this.stores.set(layerId,new LevelTileStore(layerId,level));return this.stores.get(layerId)}
 constructor(layerId,level){
  super();Object.assign(this,{layerId,level});this.owner=`offline:${layerId}`;this.index=null;this.loading=null;this.pending=false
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
   await this.migrate()
   for(const {key} of await this.level.graph.store?.owned?.(this.owner)??[]){const [z,x,y]=key.split('/').map(Number);this.index.add(z,x,y)}
   this.changed();return this
  })()
  return this.loading
 }
 has(z,x,y){return this.index?.has(z,x,y)??false}
 /** Only tiles are stored (no extra files). */
 async cache(){return {match:async()=>true}}
 async put(url,blob,contentType,coord){
  const key=keyOf(url);if(!key)return
  await this.level.putTile(key,{png:await blob.arrayBuffer()},undefined,{owner:this.owner})
  if(coord)this.index.add(...coord)
  this.changed()
 }
 /** Claims a tile the level already stored (seen while browsing). */
 async adopt(url,coord){
  const key=keyOf(url);if(!key||!(await this.level.graph.store?.get(key)))return false
  this.level.touchTile(key,this.owner)
  if(this.index.add(...coord))this.changed()
  return true
 }
 async delete(url,coord){
  const key=keyOf(url);if(key)await this.level.releaseTile(key,this.owner)
  this.index.remove(...coord);this.changed()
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
 // Tiles of this layer downloaded into Cache Storage before: into the level.
 async migrate(){
  const name=tileCacheName(this.layerId)
  if(!globalThis.caches||!(await caches.has(name)))return
  const cache=await caches.open(name)
  for(const request of await cache.keys()){
   const key=keyOf(request.url);if(!key)continue
   const response=await cache.match(request)
   if(response)await this.level.putTile(key,{png:await response.arrayBuffer()},undefined,{owner:this.owner})
  }
  await caches.delete(name)
 }
}
