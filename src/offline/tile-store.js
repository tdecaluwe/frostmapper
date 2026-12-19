import {StoredTileIndex} from './tile-index.js?v=offline-v4'

// Offline tiles of one layer, in IndexedDB ('frostmapper-offline'). The
// service worker (sw.js) answers tile requests from it by URL, so nothing has
// to be loaded for the map to work offline.
//
// Two object stores:
// - 'tiles': one small record per stored file of a layer, {id:'<layer>\n<url>',
//   layer, url, coord ([z,x,y], null for extra files such as WMTS
//   capabilities), bytes}. A layer's records are one key range, read to build
//   its stored-tile index (tile-index.js) without touching the bodies.
// - 'bodies': the file, by URL, {url, body (ArrayBuffer), type, layers}; the
//   layers that store it (one, unless layers share a URL).
//
// Earlier versions kept offline tiles in Cache Storage
// ('frostmapper-tiles:<layer>'). WebKit reads every record file of a cache
// when it is first opened, and on an iPhone with ~1 GB of tiles there Cache
// Storage stopped answering at all: the service worker's lookups never
// returned, and Safari loaded the page from the network after its 70 s limit.
// Those caches are copied here in the background (migrateLegacyTiles(), a
// tile at a time, resumable: copied tiles are skipped) and deleted once
// copied. Nothing waits for Cache Storage.
export const OFFLINE_DB='frostmapper-offline',OFFLINE_DB_VERSION=1
const LEGACY_PREFIX='frostmapper-tiles:',LEGACY_INDEX='https://frostmapper.invalid/',LEGACY_TILE_HEADER='X-Frostmapper-Tile'
export const tileCacheName=layerId=>LEGACY_PREFIX+layerId
const idOf=(layerId,url)=>`${layerId}\n${url}`

/** Creates the object stores (also done by sw.js, which may open the database first). */
export function upgradeOfflineDatabase(db){
 if(!db.objectStoreNames.contains('tiles'))db.createObjectStore('tiles',{keyPath:'id'})
 if(!db.objectStoreNames.contains('bodies'))db.createObjectStore('bodies',{keyPath:'url'})
}

const result=request=>new Promise((resolve,reject)=>{request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)})
const completion=tx=>new Promise((resolve,reject)=>{tx.oncomplete=()=>resolve();tx.onerror=tx.onabort=()=>reject(tx.error??new DOMException('Transaction aborted','AbortError'))})
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms))

const databases=new WeakMap()
function openDatabase(factory){
 if(!databases.has(factory))databases.set(factory,new Promise((resolve,reject)=>{
  const request=factory.open(OFFLINE_DB,OFFLINE_DB_VERSION)
  request.onupgradeneeded=()=>upgradeOfflineDatabase(request.result)
  request.onsuccess=()=>{const db=request.result;db.onversionchange=()=>{db.close();databases.delete(factory)};resolve(db)}
  request.onerror=()=>{databases.delete(factory);reject(request.error)}
 }))
 return databases.get(factory)
}

export class TileStore extends EventTarget{
 static stores=new Map()
 /** The store of a layer (one per page). */
 static of(layerId){if(!this.stores.has(layerId))this.stores.set(layerId,new TileStore(layerId));return this.stores.get(layerId)}
 constructor(layerId,{implementation=globalThis.indexedDB,keyRange=globalThis.IDBKeyRange,legacy=globalThis.caches}={}){
  super();Object.assign(this,{layerId,implementation,keyRange,legacy})
  this.index=null;this.bytes=0;this.loading=null;this.pending=false;this.migration=null
 }
 get supported(){return !!this.implementation}
 get count(){return this.index?.count??0}
 database(){return openDatabase(this.implementation)}
 range(){return this.keyRange.bound(`${this.layerId}\n`,`${this.layerId}\n\uffff`)}
 /** Loads the index once (from the small records only); resolves to the store. */
 load(){
  this.loading??=(async()=>{
   this.index=new StoredTileIndex();this.bytes=0
   if(!this.supported)return this
   const db=await this.database(),tx=db.transaction('tiles'),request=tx.objectStore('tiles').openCursor(this.range())
   await new Promise((resolve,reject)=>{
    request.onsuccess=()=>{
     const cursor=request.result;if(!cursor){resolve();return}
     const {coord,bytes}=cursor.value;this.bytes+=bytes||0;if(coord)this.index.add(...coord)
     cursor.continue()
    }
    request.onerror=()=>reject(request.error)
   })
   this.changed();return this
  })()
  return this.loading
 }
 has(z,x,y){return this.index?.has(z,x,y)??false}
 /** Whether a file (tile or extra file) of this layer is stored. */
 async hasFile(url){
  const db=await this.database()
  return !!(await result(db.transaction('tiles').objectStore('tiles').get(idOf(this.layerId,url))))
 }
 /** Stores a file; `coord` is null for extra files. */
 async put(url,blob,contentType,coord){
  const body=await blob.arrayBuffer(),db=await this.database(),tx=db.transaction(['tiles','bodies'],'readwrite'),done=completion(tx)
  const tiles=tx.objectStore('tiles'),bodies=tx.objectStore('bodies'),id=idOf(this.layerId,url)
  const [previous,stored]=await Promise.all([result(tiles.get(id)),result(bodies.get(url))])
  tiles.put({id,layer:this.layerId,url,coord:coord??null,bytes:body.byteLength})
  bodies.put({url,body,type:contentType||blob.type||'',layers:[...new Set([...(stored?.layers??[]),this.layerId])]})
  await done
  this.bytes+=body.byteLength-(previous?.bytes??0)
  if(coord)this.index.add(...coord)
  this.changed()
 }
 /** Indexes a stored tile missing from the loaded index (stored by another page). */
 async adopt(url,coord){
  const db=await this.database(),record=await result(db.transaction('tiles').objectStore('tiles').get(idOf(this.layerId,url)))
  if(!record)return false
  if(this.index.add(...coord)){this.bytes+=record.bytes||0;this.changed()}
  return true
 }
 async delete(url,coord){
  const db=await this.database(),tx=db.transaction(['tiles','bodies'],'readwrite'),done=completion(tx)
  const tiles=tx.objectStore('tiles'),bodies=tx.objectStore('bodies'),id=idOf(this.layerId,url)
  const [record,stored]=await Promise.all([result(tiles.get(id)),result(bodies.get(url))])
  if(record)tiles.delete(id)
  if(stored){const layers=stored.layers.filter(layer=>layer!==this.layerId);if(layers.length)bodies.put({...stored,layers});else bodies.delete(url)}
  await done
  if(record)this.bytes-=record.bytes||0
  if(coord)this.index.remove(...coord)
  this.changed()
 }
 /** Removes every stored file of the layer (and its legacy cache). */
 async clear(){
  this.migration?.cancel()
  if(this.supported){
   const db=await this.database(),urls=[]
   {
    const tx=db.transaction('tiles'),request=tx.objectStore('tiles').openCursor(this.range())
    await new Promise((resolve,reject)=>{request.onsuccess=()=>{const cursor=request.result;if(!cursor){resolve();return}urls.push(cursor.value.url);cursor.continue()};request.onerror=()=>reject(request.error)})
   }
   for(let i=0;i<urls.length;i+=200){
    const tx=db.transaction(['tiles','bodies'],'readwrite'),done=completion(tx),bodies=tx.objectStore('bodies')
    for(const url of urls.slice(i,i+200)){
     result(bodies.get(url)).then(stored=>{if(!stored)return;const layers=stored.layers.filter(layer=>layer!==this.layerId);if(layers.length)bodies.put({...stored,layers});else bodies.delete(url)})
    }
    await done
   }
   const tx=db.transaction('tiles','readwrite'),done=completion(tx);tx.objectStore('tiles').delete(this.range());await done
  }
  // Best effort, not waited for: Cache Storage may not answer.
  this.legacy?.delete(tileCacheName(this.layerId)).catch(()=>{})
  this.index=new StoredTileIndex();this.bytes=0;this.loading=Promise.resolve(this);this.changed()
 }
 changed(){
  if(this.pending)return
  this.pending=true;queueMicrotask(()=>{this.pending=false;this.dispatchEvent(new Event('change'))})
 }
 /** Writes are complete when they resolve: nothing to flush. */
 async flush(){}

 /** Copies the layer's tiles from its legacy Cache Storage cache, then
  * deletes the cache. Resumable: copied files are skipped. Paced, a few files
  * per transaction, to leave storage to the app. Resolves to the number
  * copied; never settles while Cache Storage does not answer. */
 migrateLegacy({batch=20,pauseMs=30}={}){
  if(this.migration)return this.migration.done
  let cancelled=false
  const run=async()=>{
   const legacy=this.legacy,name=tileCacheName(this.layerId)
   if(!legacy||!this.supported||!(await legacy.has(name)))return 0
   await this.load()
   const cache=await legacy.open(name),requests=await cache.keys()
   let copied=0
   for(let i=0;i<requests.length&&!cancelled;i+=batch){
    for(const request of requests.slice(i,i+batch)){
     if(cancelled)break
     const url=request.url
     if(url.startsWith(LEGACY_INDEX)||(await this.hasFile(url)))continue
     const response=await cache.match(request);if(!response)continue
     const coord=response.headers.get(LEGACY_TILE_HEADER)?.split('/').map(Number)
     const tile=coord?.length===3&&coord.every(Number.isInteger)?coord:null
     await this.put(url,await response.blob(),response.headers.get('Content-Type'),tile)
     copied++
    }
    await pause(pauseMs)
   }
   if(!cancelled)await legacy.delete(name)
   return copied
  }
  this.migration={cancel:()=>{cancelled=true},done:run().finally(()=>{this.migration=null})}
  return this.migration.done
 }
}

/** Copies every layer's legacy Cache Storage tiles to IndexedDB, one layer
 * after the other, skipping layers `skip(layerId)` (layers with their own
 * offline store delete theirs). Started after startup; does not settle while
 * Cache Storage does not answer, and holds nothing else up. */
export async function migrateLegacyTiles({legacy=globalThis.caches,skip=()=>false,onLayer=()=>{}}={}){
 if(!legacy)return
 const names=(await legacy.keys()).filter(name=>name.startsWith(LEGACY_PREFIX))
 for(const name of names){
  const layerId=name.slice(LEGACY_PREFIX.length)
  if(skip(layerId))continue
  const copied=await TileStore.of(layerId).migrateLegacy()
  onLayer(layerId,copied)
 }
}
