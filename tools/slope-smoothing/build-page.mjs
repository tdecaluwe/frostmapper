// Builds the on-device benchmark page: the app's own slope modules
// (smoothing.js, slope.js, slope-gpu.js) and methods.js, concatenated into
// one module that runs in a worker, timing each method on the Tafjordfjella
// tiles (prepare.py: Mapterhorn z13 4266–4269 × 2275–2278, published beside
// the page as tiles/13-x-y.webp).
//   node tools/slope-smoothing/build-page.mjs <out.html>
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const here=path.dirname(fileURLToPath(import.meta.url)),root=path.join(here,'../..')
const sources=['src/map/terrain/smoothing.js','src/map/terrain/slope.js','src/map/terrain/slope-gpu.js','tools/slope-smoothing/methods.js']
const strip=code=>code.split('\n').filter(line=>!/^import /.test(line)).join('\n').replace(/^export (async function|function|const|class) /gm,'$1 ')
const library=sources.map(file=>`// ── ${file}\n`+strip(fs.readFileSync(path.join(root,file),'utf8'))).join('\n')

// Runs in the worker (or on the page, for the GPU part only).
const runner=String.raw`
// ── benchmark runner
const PAGE_METHODS=['central (current)','Horn 3×3','Sobel 5×5','Gaussian σ=1 + Horn','feature-preserving 5×5, 15°, ×3 + Horn',
 'feature-preserving 7×7, 15°, ×3 + Horn (app)','feature-preserving 11×11, 15°, ×3 + Horn','Horn + vector TV α=0.03 ×10']
const median=values=>{const s=[...values].sort((a,b)=>a-b);return s[Math.floor(s.length/2)]}
const now=()=>performance.now()
function setup({mosaic,side,z,tileY0,tiles}){
 const cut=(tx,ty,h)=>{const n=256+2*h,out=new Float32Array(n*n);for(let y=0;y<n;y++)out.set(mosaic.subarray((ty*256-h+y)*side+tx*256-h,(ty*256-h+y)*side+tx*256-h+n),y*n);return out}
 const spacings=ty=>Float32Array.from({length:256},(_,y)=>groundSpacing(z,(tileY0+ty)*256+y))
 return {cut,spacings,tiles}
}
export async function runCpu(input,post){
 const {cut,spacings,tiles}=setup(input),{z,tileY0,rounds}=input,results=[]
 const list=methods.filter(m=>PAGE_METHODS.includes(m.name))
 for(const [k,m] of list.entries()){
  post({type:'progress',label:m.name,step:k,steps:list.length})
  await new Promise(r=>setTimeout(r))
  const n=256+2*m.halo,inputs=tiles.map(([tx,ty])=>({u:cut(tx,ty,m.halo),s:spacings(ty),t:{z,tileY:tileY0+ty}}))
  for(const i of inputs.slice(0,2))m.run(i.u,n,m.halo,i.s,i.t)
  const times=[]
  for(let r=0;r<rounds;r++){const t=now();for(const i of inputs)m.run(i.u,n,m.halo,i.s,i.t);times.push((now()-t)/inputs.length)}
  results.push({method:m.name,halo:m.halo,msPerTile:median(times)})
  post({type:'cpu',results})
 }
 return results
}
export async function runGpu(input,post,{allowFallbackAdapter=false}={}){
 const {cut,tiles}=setup(input),{z,tileY0}=input,gpu=globalThis.navigator?.gpu
 const report={available:false}
 if(!gpu){report.reason='WebGPU is not available in this browser.';return report}
 const adapter=await gpu.requestAdapter({powerPreference:'high-performance'})
 report.adapter=adapter?{vendor:adapter.info?.vendor||'',architecture:adapter.info?.architecture||'',description:adapter.info?.description||'',fallback:!!(adapter.info?.isFallbackAdapter||adapter.isFallbackAdapter)}:null
 post({type:'progress',label:'WebGPU: starting',step:0,steps:1})
 let t=now(),renderer
 try{renderer=await createSlopeGpu({allowFallbackAdapter})}catch(error){report.reason=error.message;return report}
 report.available=true;report.setupMs=now()-t
 const inputs=tiles.map(([tx,ty])=>({u:cut(tx,ty,SLOPE_HALO),tileY:tileY0+ty}))
 // First tile: shader warm-up.
 t=now();const first=await renderer.shade(inputs[0].u,z,inputs[0].tileY);report.firstTileMs=now()-t
 post({type:'progress',label:'WebGPU: one tile at a time',step:0,steps:1})
 const latency=[]
 for(const i of inputs){t=now();await renderer.shade(i.u,z,i.tileY);latency.push(now()-t)}
 report.latencyMs=median(latency)
 post({type:'progress',label:'WebGPU: 4 tiles in flight',step:0,steps:1})
 const rounds=[]
 for(let r=0;r<input.rounds;r++){
  t=now();let next=0
  await Promise.all(Array.from({length:4},async()=>{while(next<inputs.length){const i=inputs[next++];await renderer.shade(i.u,z,i.tileY)}}))
  rounds.push((now()-t)/inputs.length)
 }
 report.throughputMs=median(rounds)
 // Agreement with the CPU (the app's shadeSlope) on every tile.
 post({type:'progress',label:'WebGPU: checking against the CPU',step:0,steps:1})
 let same=0,total=0,cpuPreview=null,gpuPreview=null
 for(const [k,i] of inputs.entries()){
  const cpu=shadeSlope(i.u,z,i.tileY),out=await renderer.shade(i.u,z,i.tileY)
  for(let p=0;p<65536;p++){total++;if(cpu[4*p]===out[4*p]&&cpu[4*p+1]===out[4*p+1]&&cpu[4*p+2]===out[4*p+2]&&cpu[4*p+3]===out[4*p+3])same++}
  if(k===Math.floor(inputs.length/2)){cpuPreview=cpu;gpuPreview=out}
 }
 report.agreement=same/total
 report.preview={cpu:cpuPreview,gpu:gpuPreview}
 renderer.destroy()
 return report
}
export const GPU_IN_WORKER=!!globalThis.navigator?.gpu
export {SLOPE_BANDS}
`
const worker=`import {runCpu,runGpu,GPU_IN_WORKER} from '__LIBRARY__'
onmessage=async({data})=>{
 const post=message=>postMessage(message)
 try{
  if(data.type==='cpu'){const results=await runCpu(data,post);postMessage({type:'cpu-done',results})}
  else if(data.type==='gpu'){const report=await runGpu(data,post,{allowFallbackAdapter:data.allowSoftware});postMessage({type:'gpu-done',report,inWorker:true},report.preview?[report.preview.cpu.buffer,report.preview.gpu.buffer]:[])}
  else if(data.type==='probe')postMessage({type:'probe',gpu:GPU_IN_WORKER})
 }catch(error){postMessage({type:'error',message:String(error?.stack||error)})}
}`

const html=fs.readFileSync(path.join(here,'page.html'),'utf8')
 .replace('/*__LIBRARY__*/',()=>JSON.stringify(library+runner))
 .replace('/*__WORKER__*/',()=>JSON.stringify(worker))
const out=process.argv[2]
if(!out)throw Error('usage: node build-page.mjs <out.html>')
fs.writeFileSync(out,html)
// The module must parse.
fs.writeFileSync(out+'.check.mjs',library+runner)
console.log(`${out}: ${(html.length/1024).toFixed(0)} KB`)
