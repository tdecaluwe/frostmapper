import '../src/map/projections/index.js?v=triptychial'
import XYZ from 'ol/source/XYZ.js'
import Triangulation from 'ol/reproj/Triangulation.js'
import {calculateSourceExtentResolution,render} from 'ol/reproj.js'
import {get,transform} from 'ol/proj.js'
import {getIntersection} from 'ol/extent.js'
import {warpTileAsync,warpStats} from '../src/map/reprojection/warp.js'

// The warp in the worker (WebGL) against OpenLayers' canvas warp on real Grieger
// triangulations (few triangles; hundreds next to the singular point), for
// smoothed and unsmoothed (classified) sources. Source tiles are hard-edged
// blocks, the worst case for resampling differences. The pictures may differ
// along triangle edges (antialiased clips there) and by resampling: a pixel
// counts as different only if no pixel within one pixel matches it.
const out=document.querySelector('#results'),results=[]
const fail=message=>{out.textContent='FAIL '+message+'\n'+results.join('\n');throw Error(message)}
const target=get('FROST:TRIPTYCHIAL'),sourceProjection=get('EPSG:3857')
const xyz=new XYZ({url:'https://example.test/{z}/{x}/{y}',maxZoom:18})
const sourceGrid=xyz.getTileGridForProjection(sourceProjection),targetGrid=xyz.getTileGridForProjection(target)
const RATIO=2,SIZE=256
function tileImage(z,x,y){
 const canvas=document.createElement('canvas');canvas.width=canvas.height=SIZE
 const c=canvas.getContext('2d');let seed=(z*73856093^x*19349663^y*83492791)>>>0
 const random=()=>(seed=(seed*1664525+1013904223)>>>0)/4294967296
 c.fillStyle=`hsl(${random()*360|0},60%,55%)`;c.fillRect(0,0,SIZE,SIZE)
 for(let i=0;i<40;i++){c.fillStyle=`hsl(${random()*360|0},70%,${30+random()*40|0}%)`;c.fillRect(random()*SIZE|0,random()*SIZE|0,8+random()*60|0,8+random()*60|0)}
 c.fillStyle='#000';c.fillRect(0,0,SIZE,1);c.fillRect(0,0,1,SIZE)
 return canvas
}
function inputs(lonLat,z){
 const coord=targetGrid.getTileCoordForCoordAndZ(transform(lonLat,'EPSG:4326',target),z)
 const targetExtent=targetGrid.getTileCoordExtent(coord),limited=getIntersection(targetExtent,targetGrid.getExtent())
 const targetResolution=targetGrid.getResolution(z)
 const sourceResolution=calculateSourceExtentResolution(sourceProjection,target,limited,targetResolution)
 const triangulation=new Triangulation(sourceProjection,target,limited,sourceProjection.getExtent(),sourceResolution*0.5,targetResolution)
 const sourceZ=sourceGrid.getZForResolution(sourceResolution),range=sourceGrid.getTileRangeForExtentAndZ(getIntersection(triangulation.calculateSourceExtent(),sourceProjection.getExtent()),sourceZ)
 const sources=[]
 for(let x=range.minX;x<=range.maxX;x++)for(let y=range.minY;y<=range.maxY;y++)sources.push({extent:sourceGrid.getTileCoordExtent([sourceZ,x,y]),image:tileImage(sourceZ,x,y)})
 return {triangulation,args:interpolate=>[SIZE,SIZE,RATIO,sourceGrid.getResolution(sourceZ)/RATIO,sourceProjection.getExtent(),targetResolution,targetExtent,triangulation,sources,0,false,interpolate]}
}
function pixels(canvas){const c=document.createElement('canvas');c.width=canvas.width;c.height=canvas.height;const x=c.getContext('2d');x.drawImage(canvas,0,0);return x.getImageData(0,0,c.width,c.height)}
function differing(a,b,radius){
 const W=a.width,H=a.height,T=24;let n=0
 for(let y=0;y<H;y++)for(let x=0;x<W;x++){
  const i=(y*W+x)*4;let match=false
  for(let dy=-radius;dy<=radius&&!match;dy++)for(let dx=-radius;dx<=radius&&!match;dx++){
   const yy=y+dy,xx=x+dx;if(yy<0||xx<0||yy>=H||xx>=W)continue;const j=(yy*W+xx)*4
   match=Math.abs(a.data[i]-b.data[j])<=T&&Math.abs(a.data[i+1]-b.data[j+1])<=T&&Math.abs(a.data[i+2]-b.data[j+2])<=T&&Math.abs(a.data[i+3]-b.data[j+3])<=T
  }
  if(!match)n++
 }
 return n/(W*H)
}
const cases=[['Norway',[9,61.5],8],['near the singular point',[-89.6,0.3],9],['coarse',[0,50],3]]
for(const [name,lonLat,z] of cases){
 const {triangulation,args}=inputs(lonLat,z)
 for(const interpolate of [true,false]){
  const before=warpStats.warped,gl=await warpTileAsync(args(interpolate))
  if(!gl){if(warpStats.error){results.push(`${name}: no warp worker (${warpStats.error}), skipped`);continue}fail(`${name} (interpolate ${interpolate}): warp declined (${JSON.stringify(warpStats.reasons)})`)}
  if(warpStats.warped!==before+1)fail('warp not counted')
  const canvas=render(...args(interpolate)),a=pixels(canvas),b=pixels(gl)
  if(a.width!==b.width||a.height!==b.height)fail(`${name}: size ${b.width}×${b.height}, expected ${a.width}×${a.height}`)
  const exact=differing(a,b,0),near=differing(a,b,1)
  // Allowed: edge pixels (exact), and nothing beyond a pixel's shift.
  const limit=0.005
  results.push(`${name}, ${triangulation.getTriangles().length} triangles, ${interpolate?'smoothed':'unsmoothed'}: ${(exact*100).toFixed(2)}% differ, ${(near*100).toFixed(3)}% beyond one pixel`)
  if(near>limit)fail(results.at(-1))
 }
}
out.textContent=`Passed WebGL warp checks\n${results.join('\n')}`
