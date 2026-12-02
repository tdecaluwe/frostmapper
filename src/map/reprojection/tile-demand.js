// How soon a tile is needed, from the view of the last rendered frame: the
// demand that orders background work (worker jobs, downloads) for tiles.
// Lower is sooner:
// - a tile in view, by its centre's distance from the view centre (pixels);
// - then coarser tiles (preload, fallbacks), by how much coarser they are;
// - then tiles outside the view (left behind by a pan, or around it).
// It is a pull model: holders compute their demand when a queue asks, so
// work queued for an earlier view is reordered as the view moves, without
// resubmitting anything.
import {getTransform} from 'ol/proj.js'
export const NOT_NEEDED=Infinity
/** Added to a demand for work outside the view (it then comes after all work in view). */
export const OUTSIDE=1e7
const COARSER=1e5
const view={center:null,resolution:NaN,extent:null,projection:null,worldWidth:0,tilePixels:256,frame:0}

/** Records the view of a rendered frame (reprojected-tiles.js). */
export function setDemandView(frameState,worldWidth=0){
 const state=frameState?.viewState;if(!state)return
 view.center=state.center;view.resolution=state.resolution;view.extent=frameState.extent;view.projection=state.projection;view.worldWidth=worldWidth;view.frame++
}

// Whether an extent of a source projection shows in the last rendered view.
// The view's outline is taken into the source projection once per frame
// (sampled along its edges); extents are then tested against that polygon,
// with no projection maths per extent (queues ask often).
const outlines=new Map(),EDGE_SAMPLES=8
function outline(sourceProjection){
 const code=sourceProjection.getCode();let entry=outlines.get(code)
 if(entry?.frame===view.frame)return entry.polygon
 let polygon=null
 try{
  const toSource=getTransform(view.projection,sourceProjection),[x0,y0,x1,y1]=view.extent,points=[]
  const corners=[[x0,y0],[x1,y0],[x1,y1],[x0,y1]]
  for(let c=0;c<4;c++){const [ax,ay]=corners[c],[bx,by]=corners[(c+1)%4];for(let k=0;k<EDGE_SAMPLES;k++)points.push(toSource([ax+(bx-ax)*k/EDGE_SAMPLES,ay+(by-ay)*k/EDGE_SAMPLES]))}
  if(points.every(([x,y])=>Number.isFinite(x)&&Number.isFinite(y)))polygon=points
 }catch{}
 outlines.set(code,{frame:view.frame,polygon})
 return polygon
}
const inside=(polygon,x,y)=>{let c=false;for(let i=0,j=polygon.length-1;i<polygon.length;j=i++){const [xi,yi]=polygon[i],[xj,yj]=polygon[j];if((yi>y)!==(yj>y)&&x<(xj-xi)*(y-yi)/(yj-yi)+xi)c=!c}return c}
const crosses=(ax,ay,bx,by,cx,cy,dx,dy)=>{const d=(bx-ax)*(dy-cy)-(by-ay)*(dx-cx);if(!d)return false;const t=((cx-ax)*(dy-cy)-(cy-ay)*(dx-cx))/d,u=((cx-ax)*(by-ay)-(cy-ay)*(bx-ax))/d;return t>=0&&t<=1&&u>=0&&u<=1}
export function sourceExtentVisible(extent,sourceProjection){
 if(!view.extent||!view.projection||!sourceProjection)return true
 const polygon=outline(sourceProjection);if(!polygon)return true
 const [e0,e1,e2,e3]=extent
 for(const [x,y] of polygon)if(x>=e0&&x<=e2&&y>=e1&&y<=e3)return true
 if(inside(polygon,e0,e1)||inside(polygon,e2,e3)||inside(polygon,e0,e3)||inside(polygon,e2,e1))return true
 const rect=[[e0,e1],[e2,e1],[e2,e3],[e0,e3]]
 for(let i=0,j=polygon.length-1;i<polygon.length;j=i++)for(let k=0;k<4;k++){const [ax,ay]=rect[k],[bx,by]=rect[(k+1)%4];if(crosses(polygon[j][0],polygon[j][1],polygon[i][0],polygon[i][1],ax,ay,bx,by))return true}
 return false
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
