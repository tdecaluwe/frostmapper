// Terrarium elevation tiles as a tile level (src/tiles/graph.js), shared by
// everything that needs terrain: steepness tiles, route planning. Tiles are
// the PNGs as served (about 100 KB), kept in IndexedDB up to a limit (they
// can always be fetched again) and counted by the storage overview. Pool
// jobs get them through the 'elevation-tile' request (elevation.js), and
// decode and cache heights on their worker.
import {TileGraph} from '../../tiles/graph.js?v=responsive-v6'
import {IndexedDBStore} from '../../tiles/stores.js?v=tile-owners-v1'
import {terrariumUrl} from './elevation.js?v=tile-owners-v1'

const MAX_DOWNLOADS=8

export class ElevationTiles extends TileGraph(){
 constructor({store=null,fetchImpl=(...args)=>fetch(...args),maxDownloads=MAX_DOWNLOADS}={}){
  super();Object.assign(this,{fetchImpl,maxDownloads});this.active=0;this.waiting=[];this.order=0
  this.initGraph({name:'elevation (Terrarium)',store,memory:64,size:value=>value?.png?.byteLength??0})
 }
 // A root level: a missing tile is downloaded.
 // At most maxDownloads at once; waiting downloads start soonest-needed first
 // (rank: from the jobs asking, reprojection/tile-demand.js), then oldest.
 async computeTile(key,values,{signal,rank=()=>0}={}){
  if(this.active<this.maxDownloads)this.active++
  else await new Promise(resolve=>this.waiting.push({resolve,rank,order:++this.order}))
  try{
   signal?.throwIfAborted()
   const response=await this.fetchImpl(terrariumUrl(key),{signal:AbortSignal.any([signal,AbortSignal.timeout(15000)].filter(Boolean))})
   if(!response.ok)throw Error(`Elevation tile: HTTP ${response.status}`)
   return {png:await response.arrayBuffer()}
  }finally{
   let next=-1,best=Infinity
   for(let i=0;i<this.waiting.length;i++){const w=this.waiting[i],r=w.rank();if(next<0||r<best||r===best&&w.order<this.waiting[next].order){best=r;next=i}}
   if(next>=0)this.waiting.splice(next,1)[0].resolve();else this.active--
  }
 }
 /** The PNG bytes of tile z/x/y (x wraps, y clamps); options: {owner, signal}. */
 async png(z,x,y,options){
  const n=2**z;x=((x%n)+n)%n;y=Math.max(0,Math.min(n-1,y))
  return (await this.fetchTile(`${z}/${x}/${y}`,options)).png
 }
}

let shared=null
const pools=new WeakSet()
/** The app's elevation level, answering pool jobs' 'elevation-tile'
 * requests (and recording their 'elevation-used' reports) on `pool`. Each
 * user sets its own retention policy (setPolicy); tiles stored without an
 * owner keep up to 1024. */
export function elevationTiles(pool){
 shared??=new ElevationTiles({store:new IndexedDBStore({database:'frostmapper-terrain',prefix:'elevation',maximum:1024})})
 if(pool&&!pools.has(pool)){
  pools.add(pool)
  pool.provide('elevation-tile',({z,x,y,owner},{rank}={})=>shared.png(z,x,y,{owner,rank}))
  pool.provide('elevation-used',({z,x,y,owner})=>{const n=2**z;shared.touchTile(`${z}/${((x%n)+n)%n}/${Math.max(0,Math.min(n-1,y))}`,owner)})
 }
 return shared
}
