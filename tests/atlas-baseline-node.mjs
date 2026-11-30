// Contour atlas baseline: build one projection pair with the worker's
// configuration and report time, samples, memory, accuracy and completeness
// per published stage. Run from tests/:
//   node --experimental-loader ./node-real-ol-loader.mjs atlas-baseline-node.mjs TARGET SOURCE COORD [BUILDER]
// COORD is 'source' or 'target'; SOURCE may be 'ground' (target coordinates).
// BUILDER selects the module (default: current). Completeness counts grid
// edges (GRID, default 256) straddling a level with no curve of that level
// within one cell: 'missed' on smooth edges (a jump of at most one zoom),
// 'steepMissed' next to singular points. Crossings within 0.01 of the level
// are ambiguous and not counted.
import '../src/map/projections/index.js'
import {get} from 'ol/proj.js'
import {bezier} from '../src/map/reprojection/bounded-contours.js'

const [targetCode,sourceCode,coord='source',builder='current']=process.argv.slice(2)
// The reference field is the builder's own sampler (same domain).
const ground=sourceCode==='ground',scaleField=await import('../src/map/reprojection/scale-field.js')
const target=get(targetCode),source=ground?scaleField.GROUND:get(sourceCode),coordinateProjection=coord==='source'&&!ground?source:target
const steps=4,G=Number(process.env.GRID||256)
const extent=coordinateProjection.getExtent(),periodic=coordinateProjection.canWrapX()

// Reference field: the same transform-only estimator the builder samples.
const at=scaleField.scaleSampler(target,source,{coordinate:ground?'target':coord})
const reference=([u,v])=>{const x=periodic?u-Math.floor(u):u;const r=at([extent[0]+x*(extent[2]-extent[0]),extent[1]+v*(extent[3]-extent[1])]);return r===null?NaN:r}

let grid=null
function referenceGrid(){
 if(grid)return grid
 const t=performance.now();grid=new Float64Array((G+1)*(G+1))
 for(let j=0;j<=G;j++)for(let i=0;i<=G;i++)grid[j*(G+1)+i]=reference([i/G,j/G])
 grid.ms=performance.now()-t;return grid
}

function audit(data){
 // Accuracy: field value on the curves, in steps (1 step = 1/4 zoom).
 const errors=[];let invalid=0,curves=0,open=0,interiorEnds=0
 for(const path of data.paths){
  curves+=path.curves.length;if(!path.closed)open++
  for(const c of path.curves)for(const t of [.25,.5,.75]){const v=reference(bezier(c,t));if(!Number.isFinite(v)){invalid++;continue}errors.push(Math.abs(v-path.step/steps)*steps)}
  if(!path.closed)for(const p of [path.curves[0].slice(0,2),path.curves.at(-1).slice(6)]){
   const r=1e-4,inside=p[1]>r&&p[1]<1-r&&(periodic||p[0]>r&&p[0]<1-r)
   if(inside&&[[r,0],[-r,0],[0,r],[0,-r]].every(([dx,dy])=>Number.isFinite(reference([p[0]+dx,p[1]+dy]))))interiorEnds++
  }
 }
 errors.sort((a,b)=>a-b)
 // Completeness: grid edges straddling a level with no curve of that level
 // within one cell.
 const g=referenceGrid(),cells=new Set(),key=(s,x,y)=>`${s}:${x}:${y}`
 for(const path of data.paths)for(const c of path.curves){
  const length=Math.hypot(c[2]-c[0],c[3]-c[1])+Math.hypot(c[4]-c[2],c[5]-c[3])+Math.hypot(c[6]-c[4],c[7]-c[5]),n=Math.max(2,Math.ceil(length*G*2))
  for(let k=0;k<=n;k++){let [x,y]=bezier(c,k/n);if(periodic)x-=Math.floor(x);cells.add(key(path.step,Math.floor(x*G),Math.floor(y*G)))}
 }
 let crossings=0,missed=0,steepMissed=0;const missedByStep={}
 const check=(a,b,i,j)=>{
  if(!Number.isFinite(a)||!Number.isFinite(b))return
  const lo=Math.ceil(Math.min(a,b)*steps),hi=Math.floor(Math.max(a,b)*steps)
  for(let s=Math.max(lo,-80);s<=Math.min(hi,80);s++){
   if(Math.min(Math.abs(a-s/steps),Math.abs(b-s/steps))<.01)continue
   crossings++;let found=false
   for(let dy=-1;dy<=1&&!found;dy++)for(let dx=-1;dx<=1&&!found;dx++){let x=i+dx;if(periodic)x=(x+G)%G;if(cells.has(key(s,x,j+dy)))found=true}
   if(!found){if(Math.abs(a-b)>1){steepMissed++;continue}missed++;missedByStep[s]=(missedByStep[s]||0)+1}
  }
 }
 for(let j=0;j<=G;j++)for(let i=0;i<G;i++)check(g[j*(G+1)+i],g[j*(G+1)+i+1],i,Math.min(j,G-1))
 for(let j=0;j<G;j++)for(let i=0;i<=G;i++)check(g[j*(G+1)+i],g[(j+1)*(G+1)+i],Math.min(i,G-1),j)
 const pct=p=>errors.length?errors[Math.min(errors.length-1,Math.floor(errors.length*p))]:null
 return {paths:data.paths.length,curves,open,interiorEnds,bytes:JSON.stringify(data).length,maxErr:errors.at(-1)??null,p99Err:pct(.99),invalid,crossings,missed,steepMissed,missedByStep}
}

const {BoundedProjectionContourAtlas}=await import(builder==='current'?'../src/map/reprojection/bounded-contour-atlas-builder.js':builder)
const start=performance.now();let peak=0
const atlas=new BoundedProjectionContourAtlas(target,source,{coordinateProjection,steps,minZoom:-20,maxZoom:20})
const report=[]
const record=()=>{
 peak=Math.max(peak,process.memoryUsage().heapUsed)
 const elapsed=performance.now()-start,stats=atlas.stats||{}
 report.push({stage:atlas.stage,elapsedMs:Math.round(elapsed),passMs:Math.round(stats.elapsedMs??0),samples:stats.samples,passSamples:stats.passSamples,workspaceBytes:stats.workspaceBytes,termination:stats.termination,omitted:stats.omittedComponents,omittedLevels:stats.omittedLevels,data:atlas.data})
}
record()
while(!atlas.complete){atlas.refineBlock();record()}
const totalMs=Math.round(performance.now()-start)
const stages=report.map(({data,...r})=>({...r,...audit(data)}))
atlas.dispose()
console.log(JSON.stringify({target:targetCode,source:sourceCode,coord,totalMs,peakHeapMB:+(peak/1e6).toFixed(1),gridMs:Math.round(grid?.ms??0),stages}))
