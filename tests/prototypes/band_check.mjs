// The band-mask check of tests/geo/contour_bands_node.mjs, for any atlas of
// Triptychial <- Mercator in Mercator coordinates.
// Run with --experimental-loader ./tests/node-real-ol-loader.mjs.
// Band masks of the Mercator → Triptychial atlas (Mercator coordinates)
// against an independent finite-difference field of the projection.
import {get,getTransform} from 'ol/proj.js'
import {PROJECTION_STRINGS} from '../../src/map/projections/worker-index.js'
import {registerOblique} from '../../src/map/projections/ob-tran.js'
import {HORIZONTAL_HALF_HEIGHT} from '../../src/map/projections/peirce-horizontal.js'
import {ContourAtlas} from '../../geo/contour_atlas.js'
import {DistortionField} from '../../geo/distortion_field.js'
import {BandMaskPlanner} from '../../src/map/reprojection/band-mask.js'

let oblique
registerOblique({Proj:{projections:{add:definition=>{oblique=definition}}}})
const projection=Object.assign(Object.create(oblique),{o_proj:'peirce_q',o_type:'horizontal',o_lat_p:-45,o_lon_p:45,o_scrollx:-.25,a:6378137,k0:1,long0:0})
projection.init()
const R=6378137,W=2*Math.PI*R,TARGET_WIDTH=4*HORIZONTAL_HALF_HEIGHT*R
function project(x,y){const lon=x/R,lat=2*Math.atan(Math.exp(y/R))-Math.PI/2,p=projection.forward({x:lon,y:lat});return [-p.x,-p.y]}
function distortion([x,y]){
 const h=100,center=project(x,y),a=project(x-h,y),b=project(x+h,y),c=project(x,y-h),d=project(x,y+h),maxY=HORIZONTAL_HALF_HEIGHT*R
 if([center,a,b,c,d].some(point=>!point.every(Number.isFinite)||Math.abs(point[1])>maxY))return null
 for(const p of [b,c,d])p[0]-=Math.round((p[0]-a[0])/TARGET_WIDTH)*TARGET_WIDTH
 const determinant=Math.abs(((b[0]-a[0])*(d[1]-c[1])-(b[1]-a[1])*(d[0]-c[0]))/(4*h*h))
 return determinant>1e-16&&Number.isFinite(determinant)?-Math.log2(determinant)/2:null
}
export function bandCheck(atlas,zooms=[6,8,10]){const data=atlas.data,extent=data.extent
const planner=new BandMaskPlanner(),results=[]
for(const z of zooms){
 const n=2**z,originX=n/4,originY=n/2,size=W/n;let checked=0,wrong=0,skipped=0
 for(const [x,y] of [[originX-1,originY-1],[originX,originY-1],[originX-1,originY],[originX,originY]]){
  const e=[extent[0]+x*size,extent[3]-(y+1)*size,extent[0]+(x+1)*size,extent[3]-y*size],anchor=distortion([(e[0]+e[2])/2,(e[1]+e[3])/2])
  const spans=planner.plan(atlas,e,256,256,anchor)
  if(!spans){skipped++;continue}
  for(let py=2;py<256;py+=4)for(let px=2;px<256;px+=4){
   const q=distortion([e[0]+(px+.5)*size/256,e[3]-(py+.5)*size/256])
   const steps=data.steps||1
   if(q===null||Math.abs(q*steps-Math.round(q*steps))<.2)continue
   const span=spans.find(s=>s.y===py&&s.x<=px&&s.x+s.width>px)
   if(!span)continue
   checked++;if(span.band!==Math.floor(q*steps))wrong++
  }
 }
 results.push({sourceZoom:z,checked,wrong,skipped})
}


return results}

// The same check for any band source: at(point) → value (Mercator
// coordinates) or null, its band floor(value · steps) per pixel.
export function surfaceBandCheck(at, steps = 4, zooms = [6, 8, 10]) {
 const results = []
 for (const z of zooms) {
  const n = 2 ** z, originX = n / 4, originY = n / 2, size = W / n, extent = [-W / 2, -W / 2, W / 2, W / 2]
  let checked = 0, wrong = 0, undefinedPixels = 0
  for (const [x, y] of [[originX - 1, originY - 1], [originX, originY - 1], [originX - 1, originY], [originX, originY]]) {
   const e = [extent[0] + x * size, extent[3] - (y + 1) * size, extent[0] + (x + 1) * size, extent[3] - y * size]
   for (let py = 2; py < 256; py += 4) for (let px = 2; px < 256; px += 4) {
    const p = [e[0] + (px + .5) * size / 256, e[3] - (py + .5) * size / 256], q = distortion(p)
    if (q === null || Math.abs(q * steps - Math.round(q * steps)) < .2) continue
    const v = at(p)
    checked++
    if (v === null) { undefinedPixels++; continue }
    if (Math.floor(v * steps) !== Math.floor(q * steps)) wrong++
   }
  }
  results.push({sourceZoom: z, checked, wrong, undefinedPixels})
 }
 return results
}
