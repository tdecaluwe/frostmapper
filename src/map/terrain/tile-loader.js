import TileState from 'ol/TileState.js'
import {workerPool} from '../../workers/pool.js?v=responsive-v7'
import {elevationTiles} from './elevation-level.js?v=mapterhorn-v2'

/** Terrain tiles (steepness, winter sun) computed by pool jobs from the
 * shared elevation level: `job` (a module returning a PNG blob for {z,x,y}),
 * `affinity(z,x,y)` (jobs of nearby tiles share a worker and its decoded
 * elevation), at most `concurrency` jobs at once, ordered by the tile's
 * demand when it has one. `owner` (the layer's
 * storage id) owns the elevation tiles its jobs use; `payload` is added to
 * every job's {z,x,y,owner}. A tile OpenLayers releases
 * before it is done has its job cancelled. */
export class TerrainTiles {
 constructor({job,owner,affinity=()=>null,concurrency=Infinity,payload={},onError=()=>{}}){
  Object.assign(this,{job,owner,affinity,concurrency,payload,onError});this.active=0;this.queue=[]
 }
 load(tile){
  const pool=workerPool();elevationTiles(pool)
  if(this.active>=this.concurrency){this.queue.push(tile);return}
  this.active++
  const [z,x,y]=tile.getTileCoord()
  // Ordered by how soon the tile is needed: a reprojected layer's source
  // tiles know it from the tiles holding them (reprojection/tile-demand.js).
  const job=pool.submit({module:this.job,payload:{...this.payload,z,x,y,owner:this.owner},priority:'interactive',rank:()=>tile.demand?.()??0,affinity:this.affinity(z,x,y)})
  const released=()=>{if(tile.getState()===TileState.EMPTY)job.cancel()}
  tile.addEventListener('change',released)
  job.promise.then(blob=>{
   const image=tile.getImage(),url=URL.createObjectURL(blob)
   const clean=()=>{URL.revokeObjectURL(url);image.removeEventListener('load',clean);image.removeEventListener('error',clean)}
   image.addEventListener('load',clean);image.addEventListener('error',clean);image.src=url
  },error=>{
   if(error?.name==='AbortError')return
   tile.setState(TileState.ERROR);this.onError(error.message)
  }).finally(()=>{
   tile.removeEventListener('change',released);this.active--
   // Next queued tile still wanted (not released meanwhile).
   while(this.queue.length){const next=this.queue.shift();if(next.getState()!==TileState.EMPTY){this.load(next);break}}
  })
 }
}
