// Local linear scale between a coordinate plane and another space, from
// transform evaluations only (no derivative functions).
//
// The atlas field at a point p of the coordinate plane C is
//   ½·log2(area element of m at p)
// where m maps C into the other space O: a projected plane (R²) or the
// ellipsoid embedded in R³ (ground). The area element of the two finite
// difference columns u, v is |u×v| (|det| in R²). One unit is one zoom level.
//
//   source coordinates (C = source, O = target): −½·log2 area(dT/dS)
//   target coordinates (C = target, O = source): +½·log2 area(dS/dT)
//   ground            (C = target, O = ECEF):    +½·log2 area(dX/dT)
//                                                 = log2(metres per unit)
import {getTransform} from 'https://esm.sh/ol@10.6.1/proj.js'
import {GROUND} from './atlas-definitions.js?v=worker-atlas-v1'

export {GROUND}
// WGS84, the ellipsoid of every supported projection's geographic frame.
const A=6378137,E2=6.69437999014e-3
function ecef(lonLat){
 const lon=lonLat[0]*Math.PI/180,lat=lonLat[1]*Math.PI/180,s=Math.sin(lat),c=Math.cos(lat),n=A/Math.sqrt(1-E2*s*s)
 return [n*c*Math.cos(lon),n*c*Math.sin(lon),n*(1-E2)*s]
}
const area=(u,v)=>u.length===2?Math.abs(u[0]*v[1]-u[1]*v[0]):Math.hypot(u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0])
const finite=q=>q!==null&&q.every(Number.isFinite)

// ½·log2 of the area element of `map` at `point`. The stencil shrinks where
// the map bends within it (curvature relative to the step), and at a fold
// or cut it tries one-sided quadrants and keeps the straightest. Output x is
// unwrapped by `worldWidth` for periodic planes.
export function areaScale(point,{map,step,worldWidth=0,maxRefinements=12,curvatureTolerance=.02}){
 const center=map(point)
 if(!finite(center))return null
 const n=center.length
 const at=(dx,dy)=>{
  const q=map([point[0]+dx,point[1]+dy]);if(!finite(q))return null
  if(worldWidth>0)q[0]-=Math.round((q[0]-center[0])/worldWidth)*worldWidth
  return q
 }
 const sub=(a,b)=>{const r=new Array(n);for(let i=0;i<n;i++)r[i]=a[i]-b[i];return r}
 const bend=(a,b,c)=>{let s=0;for(let i=0;i<n;i++){const d=a[i]+c[i]-2*b[i];s+=d*d}return Math.sqrt(s)}
 const norm=v=>Math.sqrt(v.reduce((s,x)=>s+x*x,0))
 let h=step,last=null
 for(let round=0;round<=maxRefinements;round++){
  const xm=at(-h,0),xp=at(h,0),ym=at(0,-h),yp=at(0,h)
  let curvature=Infinity
  if(xm&&xp&&ym&&yp){
   const u=sub(xp,xm),v=sub(yp,ym)
   curvature=Math.max(bend(xm,center,xp)/(norm(u)||Number.MIN_VALUE),bend(ym,center,yp)/(norm(v)||Number.MIN_VALUE))
   const a=area(u,v)/(4*h*h)
   last=a>1e-300&&Number.isFinite(a)?Math.log2(a)/2:null
   if(curvature<=curvatureTolerance)return last
  }
  // One-sided quadrants (second order) for a stencil straddling a fold.
  let best=null,bestBend=Infinity
  const side=[[xm,at(-2*h,0),-1],[xp,at(2*h,0),1]],up=[[ym,at(0,-2*h),-1],[yp,at(0,2*h),1]]
  for(const [a,aa,sx] of side)for(const [b,bb,sy] of up){
   if(!a||!aa||!b||!bb)continue
   const corner=at(sx*h,sy*h);if(!corner)continue
   const na=norm(sub(a,center)),nb=norm(sub(b,center)),mixed=norm(sub(sub(corner,a),sub(b,center)))
   const k=Math.max(bend(aa,a,center)/(na||Number.MIN_VALUE),bend(bb,b,center)/(nb||Number.MIN_VALUE),mixed/(Math.min(na,nb)||Number.MIN_VALUE))
   if(k<bestBend){
    const u=new Array(n),v=new Array(n)
    for(let i=0;i<n;i++){u[i]=sx*(-3*center[i]+4*a[i]-aa[i])/(2*h);v[i]=sy*(-3*center[i]+4*b[i]-bb[i])/(2*h)}
    const s=area(u,v);if(s>1e-300&&Number.isFinite(s)){best=Math.log2(s)/2;bestBend=k}
   }
  }
  if(best!==null&&bestBend<=curvatureTolerance)return best
  const next=h*(Number.isFinite(curvature)?Math.max(.05,Math.min(.5,curvatureTolerance/curvature)):.125)
  // A stencil that keeps leaving the domain (a corner of two domain
  // boundaries) stops at a thousandth of the base step: below it,
  // differences of large coordinates are rounding noise. A bending stencil
  // (a true singularity such as a cone point) may shrink further.
  if(!Number.isFinite(curvature)&&next<step*1e-3)return last
  if(next<=16*Number.EPSILON*Math.max(1,Math.abs(point[0]),Math.abs(point[1])))return last
  h=next
 }
 return last
}

const inside=(p,extent,periodic)=>!extent||p[1]>=extent[1]&&p[1]<=extent[3]&&(periodic||p[0]>=extent[0]&&p[0]<=extent[2])
const width=projection=>{const e=projection.getExtent();return projection.canWrapX()&&e?e[2]-e[0]:0}

const box=e=>Math.max(e[2]-e[0],e[3]-e[1])

// Sampler over the coordinate plane: point → field value, or null outside
// the domain. Differences are always taken with FORWARD transforms, which
// are precise everywhere; inverses are only used to locate a point (they
// lose precision near singular points, where neighbouring target points can
// come back as the same source point).
//
//   source coordinates: stencil in the source plane, mapped to the target.
//     Any finite image counts, but only where the view can show it: views
//     are clamped to their extent (wrapped views in y only).
//   target coordinates: the point's source position q (one inverse, checked
//     by a round trip: one sheet of the inverse), then the source-coordinate
//     stencil at q. The field is a property of the point, so this is the
//     same value, with det(dS/dT) = 1/det(dT/dS).
//   ground: the point's lon/lat, then stencils in lon/lat for both the
//     ellipsoid (ECEF, R³) and the target; their ratio is the ground scale.
//     Within POLAR of a pole the lon/lat chart degenerates: the stencil is
//     taken in the target plane instead.
const POLAR=.1
export function scaleSampler(target,source,{coordinate='source',relativeStep=2.5e-6,step:absoluteStep=null}={}){
 const ground=source===GROUND||source?.getCode?.()===GROUND
 if(ground&&coordinate!=='target')throw Error('Ground atlases use target coordinates')
 const plane=coordinate==='source'?source:target,extent=plane.getExtent(),periodic=plane.canWrapX()
 if(!extent)throw Error('Contour coordinate projection requires a finite extent')
 const te=target.getExtent(),tp=target.canWrapX(),tw=width(target)
 // A stencil point outside its plane's extent is rejected, not clamped (as
 // OpenLayers clamps Mercator latitude): edges get one-sided differences.
 const bounded=(map,e,wrap)=>p=>inside(p,e,wrap)?map(p):null
 const forwardStencil=(from,to)=>{
  const forward=getTransform(from,to),e=from.getExtent(),wrap=from.canWrapX()
  const step=absoluteStep&&from===plane?absoluteStep:relativeStep*box(e)
  return {forward,step,map:bounded(p=>forward(p,undefined,2),e,wrap),worldWidth:width(to)}
 }
 const scale=(q,{map,step,worldWidth})=>areaScale(q,{map,step,worldWidth})
 let sample
 if(coordinate==='source'){
  const s=forwardStencil(source,target)
  const shown=te?[te[0]-(te[2]-te[0])/64,te[1]-(te[3]-te[1])/64,te[2]+(te[2]-te[0])/64,te[3]+(te[3]-te[1])/64]:null
  sample=p=>{
   const q=s.forward(p,undefined,2);if(!finite(q)||!inside(q,shown,tp))return null
   const v=scale(p,s);return v===null?null:-v
  }
 }else{
  // Locating a point: inverse, then a round trip to stay on its sheet. The
  // extent edge of a folded projection is a cut whose two sides are the
  // same points: a round trip from one edge to another is accepted.
  const tolerance=Math.max(relativeStep*box(extent)*.01,1e-9*box(extent))
  const onEdge=p=>Math.abs(p[1]-extent[1])<=tolerance||Math.abs(p[1]-extent[3])<=tolerance||!tw&&(Math.abs(p[0]-extent[0])<=tolerance||Math.abs(p[0]-extent[2])<=tolerance)
  const locate=(inverse,forward,valid)=>p=>{
   const q=inverse(p,undefined,2);if(!finite(q)||!valid(q))return null
   const r=forward(q,undefined,2);if(!finite(r))return null
   let dx=r[0]-p[0];if(tw)dx-=tw*Math.round(dx/tw)
   // Near singular points the inverse is only good to some metres; a
   // wrong sheet is far away. One stencil step separates the two.
   return Math.hypot(dx,r[1]-p[1])<=relativeStep*box(extent)||onEdge(p)&&onEdge(r)?q:null
  }
  if(ground){
   const lonLat=getTransform(target,'EPSG:4326'),geographic=getTransform('EPSG:4326',target)
   const where=locate(lonLat,geographic,g=>Math.abs(g[1])<=90)
   const step=relativeStep*360,inLonLat=bounded(g=>g,[-Infinity,-90,Infinity,90],true)
   const surface={step,worldWidth:0,map:g=>inLonLat(g)?ecef(g):null}
   const projected={step,worldWidth:tw,map:g=>inLonLat(g)?geographic(g,undefined,2):null}
   // Near the poles: the target-plane stencil through the inverse.
   const polar={step:relativeStep*box(extent),worldWidth:0,map:bounded(p=>{const g=lonLat(p,undefined,2);return finite(g)&&Math.abs(g[1])<=90?ecef(g):null},extent,periodic)}
   sample=p=>{
    if(!inside(p,extent,periodic))return null
    const g=where(p);if(!g)return null
    if(Math.abs(g[1])>90-POLAR)return scale(p,polar)
    const a=scale(g,surface),b=scale(g,projected)
    return a===null||b===null?null:a-b
   }
  }else{
   const s=forwardStencil(source,target),sourceExtent=source.getExtent(),sourcePeriodic=source.canWrapX()
   const where=locate(getTransform(target,source),s.forward,q=>inside(q,sourceExtent,sourcePeriodic))
   sample=p=>{
    if(!inside(p,extent,periodic))return null
    const q=where(p);if(!q)return null
    const v=scale(q,s);return v===null?null:-v
   }
  }
 }
 return p=>{
  if(!p.every(Number.isFinite))return null
  try{return sample(p)}catch{return null}
 }
}
