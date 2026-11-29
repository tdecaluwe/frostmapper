import {StoredTileIndex} from './tile-index.js?v=offline-v4'

// Offline tiles of one layer, in Cache Storage ('frostmapper-tiles:<layer>').
// The service worker answers tile requests from these caches by URL, so
// nothing has to be loaded for the map to work offline.
//
// Next to the tiles, the cache holds what the overview needs, and nothing
// else: the stored-tile index as mask tiles (tile-index.js) and a small meta
// record (bytes, tile count, mask tile keys). Both live under a reserved
// origin that is never requested by the map. The index is loaded on first use
// (opening the overview, downloading); a cache from before the index (v3)
// is indexed once from its tiles' headers.
const PREFIX='frostmapper-tiles:',SIZE_HEADER='X-Frostmapper-Bytes',TILE_HEADER='X-Frostmapper-Tile'
const INDEX='https://frostmapper.invalid/index/',META=INDEX+'meta',MASK=INDEX+'mask/',VERSION=1
const FLUSH_MS=1000
export const tileCacheName=layerId=>PREFIX+layerId

export class TileStore extends EventTarget{
 static stores=new Map()
 /** The store of a layer (one per page). */
 static of(layerId){if(!this.stores.has(layerId))this.stores.set(layerId,new TileStore(layerId));return this.stores.get(layerId)}
 constructor(layerId){super();this.layerId=layerId;this.name=tileCacheName(layerId);this.index=null;this.bytes=0;this.loading=null;this.timer=0;this.pending=false}
 get supported(){return !!globalThis.caches}
 get count(){return this.index?.count??0}
 /** Loads the index once; resolves to the store. */
 load(){
  this.loading??=(async()=>{
   this.index=new StoredTileIndex()
   if(!this.supported||!(await caches.has(this.name)))return this
   const cache=await this.cache(),meta=await (await cache.match(META))?.json().catch(()=>null)
   if(meta?.version===VERSION){
    const blocks=await Promise.all(meta.masks.map(async key=>[key,await (await cache.match(MASK+key))?.arrayBuffer()]))
    this.index=StoredTileIndex.fromBlocks(blocks.filter(([,buffer])=>buffer));this.bytes=meta.bytes
   }else await this.rebuild(cache)
   this.changed();return this
  })()
  return this.loading
 }
 cache(){return caches.open(this.name)}
 async rebuild(cache){
  for(const response of await cache.matchAll()){
   this.bytes+=Number(response.headers.get(SIZE_HEADER)||0)
   const coord=response.headers.get(TILE_HEADER)?.split('/').map(Number)
   if(coord?.length===3&&coord.every(Number.isInteger))this.index.add(...coord)
  }
  await this.flush()
 }
 has(z,x,y){return this.index?.has(z,x,y)??false}
 /** Stores a tile response body; `coord` is null for extra files. */
 async put(url,blob,contentType,coord){
  const cache=await this.cache(),previous=await cache.match(url)
  await cache.put(url,new Response(blob,{headers:{'Content-Type':contentType||blob.type,[SIZE_HEADER]:String(blob.size),...(coord?{[TILE_HEADER]:coord.join('/')}:{})}}))
  this.bytes+=blob.size-Number(previous?.headers.get(SIZE_HEADER)||0)
  if(coord)this.index.add(...coord)
  this.changed()
 }
 /** Indexes a tile found in the cache but not in the index (after a crash
  * between storing and saving the index). */
 async adopt(url,coord){
  const hit=await (await this.cache()).match(url);if(!hit)return false
  if(this.index.add(...coord)){this.bytes+=Number(hit.headers.get(SIZE_HEADER)||0);this.changed()}
  return true
 }
 async delete(url,coord){
  const cache=await this.cache(),hit=await cache.match(url)
  if(hit){await cache.delete(url);this.bytes-=Number(hit.headers.get(SIZE_HEADER)||0)}
  this.index.remove(...coord);this.changed()
 }
 /** Removes every tile (and extra file) of the layer. */
 async clear(){
  clearTimeout(this.timer);this.timer=0
  if(this.supported)await caches.delete(this.name)
  this.index=new StoredTileIndex();this.bytes=0;this.loading=Promise.resolve(this);this.changed(false)
 }
 // Saving the index is debounced; `flush()` saves now.
 changed(save=true){
  if(save&&!this.timer)this.timer=setTimeout(()=>this.flush(),FLUSH_MS)
  if(this.pending)return
  this.pending=true;queueMicrotask(()=>{this.pending=false;this.dispatchEvent(new Event('change'))})
 }
 async flush(){
  clearTimeout(this.timer);this.timer=0
  if(!this.supported||!this.index)return
  const cache=await this.cache()
  for(const key of this.index.takeDirty()){const block=this.index.block(key);if(block)await cache.put(MASK+key,new Response(block.slice().buffer,{headers:{'Content-Type':'application/octet-stream'}}))}
  await cache.put(META,new Response(JSON.stringify({version:VERSION,bytes:this.bytes,count:this.index.count,masks:this.index.blockKeys()}),{headers:{'Content-Type':'application/json'}}))
 }
}

/** Stored bytes per layer without loading indexes (meta records only). */
export async function storedBytes(layerId){
 if(!globalThis.caches||!(await caches.has(tileCacheName(layerId))))return 0
 const meta=await (await (await caches.open(tileCacheName(layerId))).match(META))?.json().catch(()=>null)
 return meta?.version===VERSION?meta.bytes:(await TileStore.of(layerId).load()).bytes
}
