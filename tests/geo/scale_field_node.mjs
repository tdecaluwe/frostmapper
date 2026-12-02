// Run with --experimental-loader ./tests/node-real-ol-loader.mjs.
// The transform-only scale field: agrees with the previous estimator
// (distortion.js) wherever both are defined, ground agrees between its two
// stencils (lon/lat and target plane), and ground in an equal-area
// projection is 0 everywhere.
import assert from 'node:assert/strict'
import '../src/map/projections/index.js'
import {get,getTransform} from 'ol/proj.js'
import {DistortionField} from '../src/map/reprojection/distortion.js'
import {scaleSampler,areaScale,GROUND} from '../src/map/reprojection/scale-field.js'
const views=['EPSG:3857','EPSG:3031','EPSG:3035','FROST:TRIPTYCHIAL'],sources=['EPSG:3857','EPSG:3031','EPSG:3035']
let seed=1;const random=()=>(seed=(seed*16807)%2147483647)/2147483647
const point=e=>[e[0]+random()*(e[2]-e[0]),e[1]+random()*(e[3]-e[1])]
const report=[]
for(const t of views)for(const s of sources){
 if(t===s)continue
 const T=get(t),S=get(s),old=new DistortionField(T,S,{adaptive:true,domainPolicy:'forward'})
 for(const coordinate of ['source','target']){
  const field=scaleSampler(T,S,{coordinate}),e=(coordinate==='source'?S:T).getExtent();let both=0,onlyNew=0,max=0
  for(let i=0;i<1500;i++){
   const p=point(e),a=coordinate==='source'?old.atSource(p):old.at(p),b=field(p)
   if(Number.isFinite(a)&&Number.isFinite(b)){both++;max=Math.max(max,Math.abs(a-b))}else if(Number.isFinite(b))onlyNew++
  }
  // The new field is never defined where the old one was not; values agree
  // except at singular points (the old field shrank its stencil into noise).
  assert.equal(onlyNew,0,`${t}←${s} ${coordinate}: defined outside the previous domain`)
  // 3035←3031 (source): the LAEA antipode lies in the 3031 square.
  if(!(t==='EPSG:3035'&&s==='EPSG:3031'))assert.ok(max<1e-3,`${t}←${s} ${coordinate}: max difference ${max}`)
  report.push(`${t}←${s} ${coordinate} ${both} ${max.toExponential(1)}`)
 }
}
const A=6378137,E2=6.69437999014e-3,ecef=g=>{const l=g[0]*Math.PI/180,f=g[1]*Math.PI/180,s=Math.sin(f),c=Math.cos(f),n=A/Math.sqrt(1-E2*s*s);return [n*c*Math.cos(l),n*c*Math.sin(l),n*(1-E2)*s]}
for(const t of views){
 const T=get(t),e=T.getExtent(),field=scaleSampler(T,GROUND,{coordinate:'target'}),lonLat=getTransform(T,'EPSG:4326');let n=0,max=0
 for(let i=0;i<1500;i++){
  const p=point(e),v=field(p);if(v===null)continue
  const plane=areaScale(p,{map:q=>{const g=lonLat(q,undefined,2);return g.every(Number.isFinite)&&Math.abs(g[1])<=90?ecef(g):null},step:2.5e-6*Math.max(e[2]-e[0],e[3]-e[1])})
  if(plane===null)continue;n++;max=Math.max(max,Math.abs(v-plane))
  if(t==='EPSG:3035')assert.ok(Math.abs(v)<1e-6,'LAEA is equal-area: ground scale 0')
 }
 assert.ok(n>500&&max<1e-3,`${t} ground: ${n} points, max difference ${max}`)
 report.push(`${t}←ground ${n} ${max.toExponential(1)}`)
}
console.log(report.join('\n'))
