// Shared smoothed terrain in a browser (src/map/terrain/terrain-field.js):
// the GPU field matches the CPU (slope.js slopeField); a tile one worker
// computes is read by another from IndexedDB without loading elevation; the
// steepness job shades from it. Headless Chromium has a software WebGPU
// adapter (SwiftShader), so this checks results, not speed.
// Usage: node tests/terrain-field-browser.cjs
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright')
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict')
const ROOT=path.resolve(__dirname,'..'),PORT=Number(process.env.PORT||8797)

const WORKER=`
import {SLOPE_HALO,padHeights,slopeField} from '/src/map/terrain/slope.js?v=feature-smoothing-v1'
import {createSlopeGpu} from '/src/map/terrain/slope-gpu.js?v=terrain-field-v1'
import {smoothedField} from '/src/map/terrain/terrain-field.js?v=terrain-field-v1'
// Rolling hills, two cliff bands and a gully, rounded to 0.25 m like Terrarium tiles.
const ground=(X,Y)=>{
 const hills=400*Math.sin(X/170)*Math.cos(Y/230)+0.9*Y
 const cliff=t=>60/(1+Math.exp(-t/2))
 const gully=-25*Math.exp(-((((X-Y*.4)%300+300)%300-150)**2)/40)
 return Math.round((900+hills+cliff(X-600-Y*.3)+cliff(Y-500+X*.2)+gully)*4)/4
}
const tile=(tx,ty)=>Float32Array.from({length:65536},(_,i)=>ground(tx*256+i%256,ty*256+(i>>8)))
const z=14,y0=4552
let loads=0
const elevation=async(z,x,y)=>{loads++;return tile(x,y-y0)}
const deg=g=>Math.atan(g)*180/Math.PI
onmessage=async({data})=>{
 try{
  if(data==='compare'){
   const gpu=await createSlopeGpu({allowFallbackAdapter:true})
   let worstHeight=0,worstAngle=0,sameBand=0,total=0
   const band=d=>d<15?-1:Math.min(6,Math.floor((d-15)/5))
   for(const [tx,ty] of [[0,0],[1,0],[0,1],[3,2]]){
    const padded=padHeights([-1,0,1].flatMap(dy=>[-1,0,1].map(dx=>tile(tx+dx,ty+dy))),SLOPE_HALO)
    const cpu=slopeField(padded,z,y0+ty),out=await gpu.field(padded,z,y0+ty)
    for(let i=0;i<65536;i++){
     worstHeight=Math.max(worstHeight,Math.abs(cpu.heights[i]-out.heights[i]))
     worstAngle=Math.max(worstAngle,Math.abs(deg(cpu.grades[i])-deg(out.grades[i])))
     total++;if(band(deg(cpu.grades[i]))===band(deg(out.grades[i])))sameBand++
    }
   }
   const padded=padHeights([-1,0,1].flatMap(dy=>[-1,0,1].map(dx=>tile(5+dx,5+dy))),SLOPE_HALO)
   const [p,q]=await Promise.all([gpu.field(padded,z,y0+5),gpu.field(padded,z,y0+5)])
   postMessage({worstHeight,worstAngle,sameBand:sameBand/total,parallelEqual:p.grades.every((v,i)=>v===q.grades[i])})
  }else{
   // data: {x, device}: the shared field of tile x, and how many elevation tiles that loaded.
   loads=0
   const field=await smoothedField(z,data.x,y0+2,{device:data.device,allowSoftware:true,elevation,owner:'test'})
   postMessage({loads,steep:field.grades.filter(g=>deg(g)>=30).length})
  }
 }catch(error){postMessage({error:String(error?.stack||error)})}
}`

const server=http.createServer((req,res)=>{
 const rel=new URL(req.url,'http://localhost').pathname
 if(rel==='/worker.js'){res.setHeader('Content-Type','application/javascript');return res.end(WORKER)}
 if(rel==='/'){res.setHeader('Content-Type','text/html');return res.end('<!doctype html><title>terrain field</title>')}
 try{const body=fs.readFileSync(path.join(ROOT,rel));res.setHeader('Content-Type','application/javascript');res.end(body)}catch{res.statusCode=404;res.end()}
})

;(async()=>{
 await new Promise(r=>server.listen(PORT,'127.0.0.1',r))
 const browser=await chromium.launch({args:['--no-sandbox','--enable-unsafe-webgpu','--use-webgpu-adapter=swiftshader','--enable-features=Vulkan']})
 try{
  const page=await browser.newPage()
  await page.goto(`http://127.0.0.1:${PORT}/`)
  const ask=message=>page.evaluate(message=>new Promise(resolve=>{
   const worker=new Worker('/worker.js',{type:'module'})
   worker.onmessage=e=>{resolve(e.data);worker.terminate()};worker.onerror=e=>resolve({error:e.message||'worker failed to load'})
   worker.postMessage(message)
  }),message)
  const compare=await ask('compare')
  if(compare.error)throw Error(compare.error)
  console.log(compare)
  assert.ok(compare.worstHeight<0.01,'GPU heights match the CPU')
  assert.ok(compare.worstAngle<0.05,'GPU slopes match the CPU')
  assert.ok(compare.sameBand>0.9999,'and give the same bands')
  assert.ok(compare.parallelEqual,'tiles in flight together get their own buffers')
  // Worker A computes on the GPU, a new worker B reads A's tile from IndexedDB.
  const a=await ask({x:7,device:'gpu'}),b=await ask({x:7,device:'gpu'}),c=await ask({x:8,device:'cpu'})
  for(const result of [a,b,c])if(result.error)throw Error(result.error)
  console.log({a,b,c})
  assert.equal(a.loads,9,'computed from the tile and its neighbours')
  assert.equal(b.loads,0,'another worker reads it from IndexedDB')
  assert.equal(b.steep,a.steep)
  assert.equal(c.loads,9,'the CPU device computes a new tile too')
  assert.ok(a.steep>1000,'the synthetic terrain has steep ground')
  console.log('Shared smoothed terrain: GPU matches CPU, tiles are shared through IndexedDB')
 }finally{await browser.close();server.close()}
})().catch(error=>{console.error(error);process.exit(1)})
