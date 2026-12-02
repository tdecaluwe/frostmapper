import ViewHint from 'ol/ViewHint.js'

// OpenLayers 10.6.1 does not expose a load-while-interacting option. Its map
// tile queue otherwise stops starting tiles when an interaction frame takes
// more than 8ms. Keep the normal interaction limit (8 active, 2 new per frame)
// while measuring that limit from the post-render time instead of frame start.
// ?gestureLoads=0 (an experiment): no new tile loads at all while the view
// is interacting or animating (OpenLayers' frame budget reads as spent), so
// levels passed through by a zoom gesture are not loaded.
const NO_GESTURE_LOADS=new URL(globalThis.location?.href??'http://localhost/').searchParams.get('gestureLoads')==='0'
export function enableTileLoadingWhileInteracting(map){
 const handlePostRender=map.handlePostRender
 map.handlePostRender=function(...args){
  const frameState=this.frameState_
  if(NO_GESTURE_LOADS&&frameState&&(frameState.viewHints[ViewHint.INTERACTING]||frameState.viewHints[ViewHint.ANIMATING])){
   const frameTime=frameState.time;frameState.time=0
   try{return handlePostRender.apply(this,args)}finally{frameState.time=frameTime}
  }
  if(!frameState?.viewHints[ViewHint.INTERACTING])return handlePostRender.apply(this,args)
  const frameTime=frameState.time
  frameState.time=Date.now()
  try{return handlePostRender.apply(this,args)}finally{frameState.time=frameTime}
 }
}
