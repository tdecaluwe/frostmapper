// OpenLayers loads at most 16 tiles at a time (Map#maxTilesLoading). On a weak
// connection tiles that come from the network hold those slots for seconds or
// minutes, and tiles stored on the device, which load at once, wait behind
// them. So a tile that has been waiting for the network for SLOW_MS no longer
// counts: another one starts in its place. Tiles computed on the device
// (steepness, sun) keep their slots, as they share the worker pool.
//
// Uses the tile queue of OpenLayers 10.6.1 (TileQueue.js).
import TileState from 'ol/TileState.js'

export const SLOW_MS=300,MAX_SLOW=200

/** Whether `tile` (or, reprojected, one of its source tiles) is being fetched. */
export function isFetching(tile){
 if(tile.getState()!==TileState.LOADING)return false
 if(tile.sourceTiles?.length)return tile.sourceTiles.some(({tile})=>isFetching(tile))
 return /^https?:/.test(tile.src_??'')
}

export function keepSlotsForStoredTiles(map){
 const queue=map.tileQueue_,loading=new Map() // tile → when it started
 const {dequeue,loadMoreTiles,getTilesLoading}=queue
 let timer=null,starting=false
 const slow=()=>{
  const now=performance.now();let count=0
  for(const [tile,start] of loading){
   if(tile.getState()!==TileState.LOADING||!(tile.getKey() in queue.tilesLoadingKeys_))loading.delete(tile)
   else if(now-start>=SLOW_MS&&isFetching(tile))count++
  }
  return Math.min(count,MAX_SLOW)
 }
 queue.dequeue=function(){const element=dequeue.call(this);if(element[0].getState()===TileState.IDLE)loading.set(element[0],performance.now());return element}
 // Only where the map starts tiles: a slow tile is still loading for `rendercomplete`.
 queue.getTilesLoading=function(){return getTilesLoading.call(this)-(starting?slow():0)}
 const handlePostRender=map.handlePostRender
 map.handlePostRender=function(...args){starting=true;try{return handlePostRender.apply(this,args)}finally{starting=false}}
 queue.loadMoreTiles=function(total,added){
  loadMoreTiles.call(this,total+slow(),added)
  // Nothing may finish that would start the next tiles: look again.
  if(this.getCount()&&loading.size&&timer===null)timer=setTimeout(()=>{timer=null;map.render()},SLOW_MS)
 }
}
