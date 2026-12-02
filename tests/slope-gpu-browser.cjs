// Steepness on the GPU (src/map/terrain/slope-gpu.js) matches the CPU
// (slope.js shadeSlope) on synthetic terrain with cliffs and 0.25 m height
// steps, run in a worker as the app does. Headless Chromium uses a software
// WebGPU adapter (SwiftShader), so this checks results, not speed.
// Usage: node tests/slope-gpu-browser.cjs
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright')
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict')
const ROOT=path.resolve(__dirname,'..'),PORT=Number(process.env.PORT||8797)

const WORKER=`
import {padHeights,shadeSlope,SLOPE_BANDS} from '/src/map/terrain/slope.js?v=feature-smoothing-v1'
import {createSlopeGpu} from '/src/map/terrain/slope-gpu.js?v=feature-smoothing-v1'
// Rolling hills, two cliff bands and a gully, rounded to 0.25 m like Terrarium tiles.
const ground=(X,Y)=>{
 const hills=400*Math.sin(X/170)*Math.cos(Y/230)+0.9*Y
 const cliff=t=>60/(1+Math.exp(-t/2))
 const gully=-25*Math.exp(-((((X-Y*.4)%300+300)%300-150)**2)/40)
 return Math.round((900+hills+cliff(X-600-Y*.3)+cliff(Y-500+X*.2)+gully)*4)/4
}
const tile=(tx,ty)=>Float32Array.from({length:65536},(_,i)=>ground(tx*256+i%256,ty*256+(i>>8)))
onmessage=async()=>{
 try{
  const gpu=await createSlopeGpu({allowFallbackAdapter:true}),z=14,y0=4552
  let same=0,total=0,worst=0,steep=0
  for(const [tx,ty] of [[0,0],[1,0],[0,1],[3,2]]){
   const padded=padHeights([-1,0,1].flatMap(dy=>[-1,0,1].map(dx=>tile(tx+dx,ty+dy))))
   const cpu=shadeSlope(padded,z,y0+ty),out=await gpu.shade(padded,z,y0+ty)
   const band=(p,i)=>p[4*i+3]?SLOPE_BANDS.findIndex(b=>b.color[0]===p[4*i]&&b.color[1]===p[4*i+1]&&b.color[2]===p[4*i+2]):-1
   for(let i=0;i<65536;i++){
    total++;const a=band(cpu,i),b=band(out,i)
    if(a===b)same++;else worst=Math.max(worst,Math.abs(a-b))
    if(a>=3)steep++
   }
  }
  // Two in flight at once share nothing.
  const padded=padHeights([-1,0,1].flatMap(dy=>[-1,0,1].map(dx=>tile(5+dx,5+dy))))
  const [p,q]=await Promise.all([gpu.shade(padded,z,y0+5),gpu.shade(padded,z,y0+5)])
  // The pool job end to end: elevation tiles served as Terrarium PNGs (the
  // source tile of elevation tile z/x/y is z−1/(x>>1)/(y>>1), 512²).
  const job=await import('/src/map/terrain/slope-job.js?v=slope-gpu-v1')
  const terrarium=async key=>{
   const [sz,sx,sy]=key.split('/').map(Number),canvas=new OffscreenCanvas(512,512),image=new ImageData(512,512)
   for(let i=0;i<512*512;i++){
    // Source pixel → elevation-tile pixel coordinates relative to tile (0,0) at z.
    const h=ground((sx-sx0)*512+i%512,(sy-sy0)*512+(i>>9))+32768
    image.data.set([Math.floor(h/256),Math.floor(h)%256,Math.round((h%1)*256),255],4*i)
   }
   canvas.getContext('2d').putImageData(image,0,0)
   return {png:new Uint8Array(await (await canvas.convertToBlob({type:'image/png'})).arrayBuffer()),key}
  }
  const x0=8534,sx0=x0>>1,sy0=y0>>1
  const ctx={wait:promise=>promise,send:(topic,{z,x,y})=>terrarium(\`\${z-1}/\${x>>1}/\${y>>1}\`),notify(){}}
  const decode=async blob=>{const bitmap=await createImageBitmap(blob),c=new OffscreenCanvas(256,256).getContext('2d');c.drawImage(bitmap,0,0);return c.getImageData(0,0,256,256).data}
  const viaGpu=await decode((await job.run({z,x:x0+2,y:y0+2,owner:'test',gpu:'software'},ctx)).result)
  const viaCpu=await decode((await job.run({z,x:x0+2,y:y0+2,owner:'test',gpu:false},ctx)).result)
  let jobSame=0
  for(let i=0;i<65536;i++)if([0,1,2,3].every(k=>viaGpu[4*i+k]===viaCpu[4*i+k]))jobSame++
  const opaque=viaCpu.filter((v,i)=>i%4===3&&v).length
  postMessage({same,total,worst,steep,parallelEqual:p.every((v,i)=>v===q[i]),job:{same:jobSame,opaque,shaded:{...job.shaded}}})
 }catch(error){postMessage({error:String(error?.stack||error)})}
}`

const server=http.createServer((req,res)=>{
 const rel=new URL(req.url,'http://localhost').pathname
 if(rel==='/worker.js'){res.setHeader('Content-Type','application/javascript');return res.end(WORKER)}
 if(rel==='/'){res.setHeader('Content-Type','text/html');return res.end('<!doctype html><title>slope gpu</title>')}
 try{const body=fs.readFileSync(path.join(ROOT,rel));res.setHeader('Content-Type','application/javascript');res.end(body)}catch{res.statusCode=404;res.end()}
})

;(async()=>{
 await new Promise(r=>server.listen(PORT,'127.0.0.1',r))
 const browser=await chromium.launch({args:['--no-sandbox','--enable-unsafe-webgpu','--use-webgpu-adapter=swiftshader','--enable-features=Vulkan']})
 try{
  const page=await browser.newPage()
  await page.goto(`http://127.0.0.1:${PORT}/`)
  const result=await page.evaluate(()=>new Promise(resolve=>{
   const worker=new Worker('/worker.js',{type:'module'})
   worker.onmessage=e=>resolve(e.data);worker.onerror=e=>resolve({error:e.message||'worker failed to load'})
   worker.postMessage('go')
  }))
  if(result.error)throw Error(result.error)
  const agreement=result.same/result.total
  console.log({agreement,worstBandStep:result.worst,steepPixels:result.steep,parallelEqual:result.parallelEqual})
  assert.ok(result.steep>10000,'the synthetic terrain has steep ground to compare')
  assert.ok(agreement>0.999,`GPU and CPU agree on ${(agreement*100).toFixed(3)}% of pixels`)
  assert.ok(result.worst<=1,'any difference is a neighbouring band (a pixel on a band boundary)')
  assert.ok(result.parallelEqual,'tiles in flight together get their own buffers')
  assert.deepEqual(result.job.shaded,{gpu:1,cpu:1},'the job shades on the GPU, and on the CPU when asked')
  assert.ok(result.job.opaque>5000,'the job tile has steep ground')
  assert.ok(result.job.same/65536>0.999,`the job's GPU and CPU tiles agree on ${(result.job.same/655.36).toFixed(3)}% of pixels`)
  console.log('Steepness on the GPU matches the CPU, directly and through the pool job')
 }finally{await browser.close();server.close()}
})().catch(error=>{console.error(error);process.exit(1)})
