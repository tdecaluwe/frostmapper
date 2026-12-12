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
const view={center:null,resolution:NaN,extent:null,worldWidth:0,tilePixels:256,id:0}

/** Records the view of a rendered frame (reprojected-tiles.js). */
export function setDemandView(frameState,worldWidth=0){
 const state=frameState?.viewState;if(!state)return
 view.center=state.center;view.resolution=state.resolution;view.extent=frameState.extent;view.worldWidth=worldWidth;view.id++
}

/**
 * Demand of a tile covering `extent` (view projection), drawn `pixels` wide.
 * `part` (inside `extent`, default all of it) is the part of the tile that is
 * wanted: a band layer holding a few pixels of a tile is as urgent as those
 * pixels' place in the view, not as the tile's.
 */
export function tileDemand(extent,pixels=view.tilePixels,part=extent){
 if(!view.center||!extent)return 0
 const [x0,y0,x1,y1]=part
 let dx=(x0+x1)/2-view.center[0]
 // A tile of another world copy of a wrapping projection.
 if(view.worldWidth)dx-=Math.round(dx/view.worldWidth)*view.worldWidth
 const dy=(y0+y1)/2-view.center[1],distance=Math.hypot(dx,dy)/view.resolution
 const halfWidth=(x1-x0)/2,halfHeight=(y1-y0)/2,[vx0,vy0,vx1,vy1]=view.extent
 const inside=Math.abs(dx)<halfWidth+(vx1-vx0)/2&&Math.abs(dy)<halfHeight+(vy1-vy0)/2
 // How much coarser than the view (a tile drawn twice its pixel size or more).
 const coarser=Math.max(0,Math.floor(Math.log2((extent[2]-extent[0])/view.resolution/pixels/1.5)+1))
 return (inside?0:OUTSIDE)+coarser*COARSER+distance
}

export const IN_VIEW=OUTSIDE
/** Changes with every recorded view: a cached demand is valid while it is the same. */
export const demandViewId=()=>view.id

/**
 * Demand of a band layer: the pixels it draws in a tile covering `extent`
 * (`resolution` per canvas pixel; `spans`: packed x,y,w runs of canvas pixels,
 * none for the whole tile). The pixels in the view decide: a layer with none
 * waits behind all work that has some; of those in view the sooner is the one
 * whose pixels lie nearer the view's centre (their centroid), and among equals
 * the one with more of them (a fraction of a pixel of distance, the share of
 * the view they cover).
 */
export function layerDemand(extent,resolution,spans,pixels=view.tilePixels){
 if(!view.center||!extent)return 0
 const coarser=Math.max(0,Math.floor(Math.log2((extent[2]-extent[0])/view.resolution/pixels/1.5)+1))*COARSER
 const [vx0,vy0,vx1,vy1]=view.extent,[cx,cy]=view.center
 // The tile as drawn in the world copy nearest the view.
 const shift=view.worldWidth?Math.round(((extent[0]+extent[2])/2-cx)/view.worldWidth)*view.worldWidth:0
 const left=extent[0]-shift,top=extent[3]
 // The view in canvas pixels.
 const x0=(vx0-left)/resolution,x1=(vx1-left)/resolution,y0=(top-vy1)/resolution,y1=(top-vy0)/resolution
 let area=0,sx=0,sy=0
 const add=(ax0,ay0,ax1,ay1)=>{
  const a=Math.max(ax0,x0),b=Math.min(ax1,x1),c=Math.max(ay0,y0),d=Math.min(ay1,y1)
  if(b>a&&d>c){const n=(b-a)*(d-c);area+=n;sx+=n*(a+b)/2;sy+=n*(c+d)/2}
 }
 if(spans)for(let i=0;i<spans.length;i+=3)add(spans[i],spans[i+1],spans[i]+spans[i+2],spans[i+1]+1)
 else add(0,0,(extent[2]-extent[0])/resolution,(extent[3]-extent[1])/resolution)
 if(area>0){
  const X=left+sx/area*resolution,Y=top-sy/area*resolution
  return coarser+Math.hypot(X-cx,Y-cy)/view.resolution+1-Math.min(1,area*resolution*resolution/((vx1-vx0)*(vy1-vy0)))
 }
 return OUTSIDE+coarser+Math.hypot((extent[0]+extent[2])/2-shift-cx,(extent[1]+extent[3])/2-cy)/view.resolution
}
