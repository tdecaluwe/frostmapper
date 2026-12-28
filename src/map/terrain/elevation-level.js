// Mapterhorn elevation tiles as a tile level (src/tiles/graph.js), shared by
// everything that needs terrain: steepness tiles, sun layers, route planning.
// Tiles are the WebP files as served (about 50 KB), keyed by source tile
// (elevation.js), kept in IndexedDB up to a limit (they can always be fetched
// again) and counted by the storage overview. A tile the server does not have
// is stored as {png: null}, so the walk up to an existing ancestor needs no
// request next time. Pool jobs get tiles through the 'elevation-tile'
// request (elevation.js), and decode and cache heights on their worker.
import {TileGraph} from '../../tiles/graph.js?v=responsive-v7'
import {IndexedDBStore} from '../../tiles/stores.js?v=terrain-cache-reads-v1'
import {elevationTilesOf,fetchSourceTile,sourceKeyOf,sourceParent} from './elevation.js?v=route-normal-rolling64default-v1'

const MAX_DOWNLOADS=16
const MAX_ROUTE_WARM_DOWNLOADS=8
const DATABASE='frostmapper-terrain'

export class ElevationTiles extends TileGraph(){
 constructor({store=null,fetchImpl=(...args)=>fetch(...args),maxDownloads=MAX_DOWNLOADS}={}){
  super();Object.assign(this,{fetchImpl,maxDownloads});this.active=0;this.waiting=[];this.order=0;this.warming=new Set()
  this.initGraph({name:'elevation (Mapterhorn)',store,memory:64,size:value=>value?.png?.byteLength??0})
 }
 // A root level: a missing tile is downloaded.
 // At most maxDownloads at once; waiting downloads start soonest-needed first
 // (rank: from the jobs asking, reprojection/tile-demand.js), then oldest.
 async computeTile(key,values,{signal,rank=()=>0}={}){
  if(this.active<this.maxDownloads)this.active++
  else await new Promise(resolve=>this.waiting.push({resolve,rank,order:++this.order}))
  try{
   signal?.throwIfAborted()
   return {png:await fetchSourceTile(key,{fetchImpl:this.fetchImpl,signal})}
  }finally{
   let next=-1,best=Infinity
   for(let i=0;i<this.waiting.length;i++){const w=this.waiting[i],r=w.rank();if(next<0||r<best||r===best&&w.order<this.waiting[next].order){best=r;next=i}}
   if(next>=0)this.waiting.splice(next,1)[0].resolve();else this.active--
  }
 }
 // Admit a few raw sources early while keeping download slots for demand.
 // The normal resolver still selects ancestors and the pool decodes them.
 warmRouteSources(z, tiles, rank) {
  const admitted=[]
  for (const [x,y] of tiles) {
   if (this.warming.size>=MAX_ROUTE_WARM_DOWNLOADS) break
   const key=sourceKeyOf(z,x,y)
   if(this.graph.memory.has(key)||this.graph.pending.has(key)||this.warming.has(key))continue
   this.warming.add(key)
   admitted.push(key)
   this.fetchTile(key,{owner:'routing',rank:()=>rank()+1000000}).catch(()=>{}).finally(()=>this.warming.delete(key))
  }
  return admitted
 }
 /** The source tile serving elevation tile z/x/y (x wraps, y clamps): its
  * own, or the nearest ancestor the server has: {png, key}. Options:
  * {owner, signal, rank}; the owner claims every tile on the way. */
 async source(z,x,y,options){
  for(let key=sourceKeyOf(z,x,y);key;key=sourceParent(key)){
   const {png}=await this.fetchTile(key,options)
   if(png)return {png,key}
  }
  throw Error('Elevation tile: no data')
 }
 // Offline downloads (src/offline/level-tile-store.js) index elevation tiles.
 keyOfUrl(url){return /tiles\.mapterhorn\.com\/(\d+\/\d+\/\d+)\.webp(?:$|\?)/.exec(url)?.[1]??null}
 coordsOf(key){return elevationTilesOf(key)}
}

let shared=null
const pools=new WeakSet()
/** The app's elevation level, answering pool jobs' 'elevation-tile'
 * requests (and recording their 'elevation-used' reports) on `pool`. Each
 * user sets its own retention policy (setPolicy); tiles stored without an
 * owner keep up to 1024. */
export function elevationTiles(pool){
 if(!shared){
  shared=new ElevationTiles({store:new IndexedDBStore({database:DATABASE,prefix:'mapterhorn',maximum:1024,batchReads:true})})
  // Terrarium tiles stored by earlier versions are no longer used.
  if(globalThis.indexedDB)new IndexedDBStore({database:DATABASE,prefix:'elevation'}).clear().catch(()=>{})
 }
 if(pool&&!pools.has(pool)){
  pools.add(pool)
  pool.provide('elevation-tile',({z,x,y,owner},{rank}={})=>shared.source(z,x,y,{owner,rank}))
  pool.provide('route-warm-raw',({z,tiles},{rank=()=>0}={})=>shared.warmRouteSources(z,tiles,rank))
  pool.provide('elevation-used',({key,owner})=>shared.touchTile(key,owner))
 }
 return shared
}
