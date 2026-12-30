import ViewHint from 'ol/ViewHint.js'

// OpenLayers 10.6.1 does not expose a load-while-interacting option. Its map
// tile queue otherwise stops starting tiles when an interaction frame takes
// more than 8ms. Keep the normal interaction limit (8 active, 2 new per frame)
// while measuring that limit from the post-render time instead of frame start.
export function enableTileLoadingWhileInteracting(map){
 const handlePostRender=map.handlePostRender
 map.handlePostRender=function(...args){
  const frameState=this.frameState_
  if(!frameState?.viewHints[ViewHint.INTERACTING])return handlePostRender.apply(this,args)
  const frameTime=frameState.time
  frameState.time=Date.now()
  try{return handlePostRender.apply(this,args)}finally{frameState.time=frameTime}
 }
}

// OpenLayers loads at most 16 tiles at once. On a bad connection tiles that
// are not stored offline wait for the network and would hold all of those
// slots, so the stored ones behind them are never read. A tile that has not
// loaded within STALLED_MS (stored ones have by then) gives its slot back;
// its request goes on.
const STALLED_MS=300,MAX_STALLED=400
export function keepTileSlotsFree(map){
 const queue=map.tileQueue_,loadMoreTiles=queue.loadMoreTiles,started=new Map()
 let timer=0
 const stalled=()=>{
  const now=performance.now();let count=0
  for(const [key,at] of started)if(!(key in queue.tilesLoadingKeys_))started.delete(key);else if(now-at>=STALLED_MS)count++
  return Math.min(count,MAX_STALLED)
 }
 // handlePostRender compares this with the limit before it starts more tiles.
 queue.getTilesLoading=()=>queue.tilesLoading_-stalled()
 queue.loadMoreTiles=function(maxTotal,maxNew){
  loadMoreTiles.call(this,maxTotal+stalled(),maxNew)
  const now=performance.now()
  for(const key in queue.tilesLoadingKeys_)if(!started.has(key))started.set(key,now)
  // Nothing else renders a frame when every slot is stuck.
  if(!timer&&!queue.isEmpty())timer=setTimeout(()=>{timer=0;map.render()},STALLED_MS)
 }
}
