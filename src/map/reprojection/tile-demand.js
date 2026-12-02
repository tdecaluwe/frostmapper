// How soon a tile is needed, from the view of the last rendered frame: the
// demand that orders background work (worker jobs, downloads) for tiles.
// Lower is sooner:
// - a tile in view, by its centre's distance from the view centre (pixels);
// - then coarser tiles (preload, fallbacks), by how much coarser they are;
// - then tiles outside the view (left behind by a pan, or around it).
// It is a pull model: holders compute their demand when a queue asks, so
// work queued for an earlier view is reordered as the view moves, without
// resubmitting anything.
export const NOT_NEEDED=Infinity
const COARSER=1e5,OUTSIDE=1e7
const view={center:null,resolution:NaN,extent:null,worldWidth:0,tilePixels:256}

/** Records the view of a rendered frame (reprojected-tiles.js). */
export function setDemandView(frameState,worldWidth=0){
 const state=frameState?.viewState;if(!state)return
 view.center=state.center;view.resolution=state.resolution;view.extent=frameState.extent;view.worldWidth=worldWidth
}

/** Demand of a tile covering `extent` (view projection), drawn `pixels` wide. */
export function tileDemand(extent,pixels=view.tilePixels){
 if(!view.center||!extent)return 0
 let dx=(extent[0]+extent[2])/2-view.center[0]
 // A tile of another world copy of a wrapping projection.
 if(view.worldWidth)dx-=Math.round(dx/view.worldWidth)*view.worldWidth
 const dy=(extent[1]+extent[3])/2-view.center[1],distance=Math.hypot(dx,dy)/view.resolution
 const halfWidth=(extent[2]-extent[0])/2,halfHeight=(extent[3]-extent[1])/2,[vx0,vy0,vx1,vy1]=view.extent
 const inside=Math.abs(dx)<halfWidth+(vx1-vx0)/2&&Math.abs(dy)<halfHeight+(vy1-vy0)/2
 // How much coarser than the view (a tile drawn twice its pixel size or more).
 const coarser=Math.max(0,Math.floor(Math.log2((extent[2]-extent[0])/view.resolution/pixels/1.5)+1))
 return (inside?0:OUTSIDE)+coarser*COARSER+distance
}
