import {getTransform} from 'ol/proj.js'

// A target-coordinate contour atlas derived from a source-coordinate one.
//
// Building contours in target coordinates needs the target projection's
// inverse at every sample (slow for Grieger); the source atlas only needs
// forward transforms. Its contours are curves of constant distortion, so
// projecting them forward gives the same contours in target coordinates:
// each cubic is sampled, projected and stored as straight segments, refined
// until the projected chord is within `tolerance` (normalised units).
// Contours are broken where the projection jumps (cuts of the target world)
// and unwrapped across a periodic target's seam. Orientation (which side has
// the higher distortion) is kept: the projections used do not mirror.
const MAX_DEPTH=8,JUMP=0.2

function cubicAt(c,t){const m=1-t,a=m*m*m,b=3*m*m*t,d=3*m*t*t,e=t*t*t;return [a*c[0]+b*c[2]+d*c[4]+e*c[6],a*c[1]+b*c[3]+d*c[5]+e*c[7]]}
const line=(a,b)=>[a[0],a[1],a[0]+(b[0]-a[0])/3,a[1]+(b[1]-a[1])/3,a[0]+2*(b[0]-a[0])/3,a[1]+2*(b[1]-a[1])/3,b[0],b[1]]

export function invertAtlas(data,sourceProjection,targetProjection,{tolerance=1e-4}={}){
 const [sx0,sy0,sx1,sy1]=data.extent,targetExtent=targetProjection.getExtent(),[tx0,ty0,tx1,ty1]=targetExtent
 const forward=getTransform(sourceProjection,targetProjection),periodic=targetProjection.canWrapX(),point=[0,0]
 const project=([u,v])=>{
  point[0]=sx0+u*(sx1-sx0);point[1]=sy0+v*(sy1-sy0)
  let p;try{p=forward(point,undefined,2)}catch{return null}
  return Number.isFinite(p[0])&&Number.isFinite(p[1])?[(p[0]-tx0)/(tx1-tx0),(p[1]-ty0)/(ty1-ty0)]:null
 }
 const unwrap=(q,reference)=>{if(q&&reference&&periodic)q[0]+=Math.round(reference[0]-q[0]);return q}
 const paths=[]
 for(const path of data.paths){
  const curves=[],orientations=[]
  path.curves.forEach((curve,index)=>{
   const oriented=path.orientations?path.orientations[index]===true:path.orientation==='high-left'
   const emit=(a,b)=>{curves.push(line(a,b));orientations.push(oriented)}
   // Refine [t0,t1] until straight enough; drop pieces across a cut.
   const refine=(t0,a,t1,b,depth)=>{
    const tm=(t0+t1)/2,m=unwrap(project(cubicAt(curve,tm)),a)
    if(!a||!b||!m){
     if(depth<MAX_DEPTH){refine(t0,a,tm,m,depth+1);refine(tm,m,t1,b?unwrap(b,m):b,depth+1)}
     return
    }
    const chord=Math.hypot(b[0]-a[0],b[1]-a[1])
    if(chord>JUMP&&depth>=MAX_DEPTH)return
    const deviation=Math.hypot(m[0]-(a[0]+b[0])/2,m[1]-(a[1]+b[1])/2)
    if((deviation>tolerance||chord>JUMP)&&depth<MAX_DEPTH){refine(t0,a,tm,m,depth+1);refine(tm,m,t1,unwrap(b,m),depth+1);return}
    emit(a,b)
   }
   const a=project(cubicAt(curve,0)),b=unwrap(project(cubicAt(curve,1)),a)
   refine(0,a,1,b,0)
  })
  if(curves.length)paths.push({...path,closed:false,periodic:false,orientation:undefined,orientations,curves})
 }
 return {...data,extent:targetExtent.slice(),periodicX:periodic,coordinateProjection:targetProjection.getCode(),paths,curveFitting:undefined}
}
