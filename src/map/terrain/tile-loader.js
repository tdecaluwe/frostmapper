import TileState from 'ol/TileState.js'
import {workerPool} from '../../workers/pool.js?v=responsive-v7'
import {elevationTiles} from './elevation-level.js?v=computed-tiles-v1'

/** Terrain tiles (steepness, winter sun) computed by pool jobs from the
 * shared elevation level: `job` (a module returning a PNG blob for {z,x,y}),
 * `affinity(z,x,y)` (jobs of nearby tiles share a worker and its decoded
 * elevation), at most `concurrency` jobs at once, ordered by the tile's
 * demand when it has one. `owner` (the layer's
 * storage id) owns the elevation tiles its jobs use. A tile OpenLayers releases
 * before it is done has its job cancelled.
 * `stored` (computed-tiles.js, with `kind` naming this layer's tiles there):
 * tiles kept in IndexedDB are read from there before computing; a computed
 * tile is written there when the memory cache drops it (tile.spill, used by
 * reprojection/refreshable-tile-source.js). */
export class TerrainTiles {
 constructor({job,owner,affinity=()=>null,concurrency=Infinity,onError=()=>{},stored=null,kind=owner}){
  Object.assign(this,{job,owner,affinity,concurrency,onError,stored,kind});this.active=0;this.queue=[]
 }
 load(tile){
  if(this.stored)this.loadStored(tile);else this.compute(tile)
 }
 async loadStored(tile){
  const [z,x,y]=tile.getTileCoord(),key=`${this.kind}/${z}/${x}/${y}`,store=this.stored.store
  let record=null;try{record=await store.get(key)}catch{}
  if(tile.getState()===TileState.EMPTY)return
  if(record?.version===this.job&&record.value instanceof Blob){store.touch(key);this.show(tile,record.value);return}
  this.compute(tile)
 }
 // The tile's image from a PNG blob.
 show(tile,blob){
  const image=tile.getImage(),url=URL.createObjectURL(blob)
  const clean=()=>{URL.revokeObjectURL(url);image.removeEventListener('load',clean);image.removeEventListener('error',clean)}
  image.addEventListener('load',clean);image.addEventListener('error',clean);image.src=url
 }
 compute(tile){
  const pool=workerPool();elevationTiles(pool)
  if(this.active>=this.concurrency){this.queue.push(tile);return}
  this.active++
  const [z,x,y]=tile.getTileCoord()
  // Ordered by how soon the tile is needed: a reprojected layer's source
  // tiles know it from the tiles holding them (reprojection/tile-demand.js).
  const job=pool.submit({module:this.job,payload:{z,x,y,owner:this.owner},priority:'interactive',rank:()=>tile.demand?.()??0,affinity:this.affinity(z,x,y)})
  const released=()=>{if(tile.getState()===TileState.EMPTY)job.cancel()}
  tile.addEventListener('change',released)
  job.promise.then(blob=>{
   this.show(tile,blob)
   // Written to IndexedDB if the memory cache drops it.
   if(this.stored)tile.spill=()=>({store:this.stored.store,owner:undefined,key:`${this.kind}/${z}/${x}/${y}`,version:this.job,value:blob,bytes:blob.size})
  },error=>{
   if(error?.name==='AbortError')return
   tile.setState(TileState.ERROR);this.onError(error.message)
  }).finally(()=>{
   tile.removeEventListener('change',released);this.active--
   // Next queued tile still wanted (not released meanwhile).
   while(this.queue.length){const next=this.queue.shift();if(next.getState()!==TileState.EMPTY){this.compute(next);break}}
  })
 }
}
