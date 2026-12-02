import TileState from 'ol/TileState.js'
import {workerPool} from '../../workers/pool.js?v=tile-owners-v1'
import {elevationTiles} from './elevation-level.js?v=tile-owners-v1'

/** Terrain tiles (steepness, winter sun) computed by pool jobs from the
 * shared elevation level: `job` (a module returning a PNG blob for {z,x,y}),
 * `affinity(z,x,y)` (jobs of nearby tiles share a worker and its decoded
 * elevation), at most `concurrency` jobs at once. `owner` (the layer's
 * storage id) owns the elevation tiles its jobs use. A tile OpenLayers releases
 * before it is done has its job cancelled. */
export class TerrainTiles {
 constructor({job,owner,affinity=()=>null,concurrency=Infinity,onError=()=>{}}){
  Object.assign(this,{job,owner,affinity,concurrency,onError});this.active=0;this.queue=[]
 }
 load(tile){
  const pool=workerPool();elevationTiles(pool)
  if(this.active>=this.concurrency){this.queue.push(tile);return}
  this.active++
  const [z,x,y]=tile.getTileCoord()
  const job=pool.submit({module:this.job,payload:{z,x,y,owner:this.owner},priority:'interactive',affinity:this.affinity(z,x,y)})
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
