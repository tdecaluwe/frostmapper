import {EARTH_RADIUS, seasonalDaylight, seasonalSunTile, SHADE_BANDS} from './cpu.js'

const Z=12,X=2116,Y=1203,SIDE=64,SIZE=SIDE*SIDE,DIRECTIONS=90
const SPACING=2, TRIALS=3, PIXELS=256*2**Z
const PIXEL_ANGLE=2*Math.PI/PIXELS
const MERCATOR=Math.PI-Y*256*PIXEL_ANGLE
const coords=[[0,0],[1,0],[0,1],[1,1]]
const url='https://s3.amazonaws.com/elevation-tiles-prod/terrarium/'
const $=id=>document.getElementById(id)
const pause=()=>new Promise(resolve=>requestAnimationFrame(()=>setTimeout(resolve,0)))
let report

async function get(url){
 const response=await fetch(url,{signal:AbortSignal.timeout(20000)})
 if(!response.ok)throw Error('HTTP '+response.status+' for '+url)
 return response
}

async function prefetch(keys){
 const start=performance.now()
 const elevation=new Map()
 let next=0,bytes=0
 await Promise.all(Array.from({length:Math.min(8,keys.length)},async()=>{
  const canvas=document.createElement('canvas')
  canvas.width=canvas.height=256
  const ctx=canvas.getContext('2d',{willReadFrequently:true})
  while(next<keys.length){
   const key=keys[next++]
   const png=await (await get(url+key+'.png')).blob()
   bytes+=png.size
   const image=await createImageBitmap(png,{colorSpaceConversion:'none',premultiplyAlpha:'none'})
   try{
    if(image.width!==256||image.height!==256)throw Error('Unexpected DEM dimensions for '+key)
    ctx.clearRect(0,0,256,256)
    ctx.drawImage(image,0,0)
    const rgba=ctx.getImageData(0,0,256,256).data
    const heights=new Float32Array(256*256)
    for(let i=0;i<heights.length;i++){
     heights[i]=rgba[i*4+3] ? rgba[i*4]*256+rgba[i*4+1]+rgba[i*4+2]/256-32768 : NaN
    }
    elevation.set(key,heights)
   }finally{image.close()}
  }
 }))
 return {elevation,stats:{tiles:keys.length,pngBytes:bytes,ms:performance.now()-start}}
}

function prepareGpuData(elevation){
 const levels=1+Z-Math.min(...[...elevation.keys()].map(key=>Number(key.split('/')[0])))
 const atlas=new Float32Array(elevation.size*256**2)
 const directory=new Int32Array(levels*16).fill(-1)
 const locations=new Float32Array(levels*4)
 const origins=[]
 for(let level=0;level<levels;level++){
  const scale=2**level, baseX=Math.floor(X/scale)-1, baseY=Math.floor(Y/scale)-1
  locations.set([X*256/scale-baseX*256,Y*256/scale-baseY*256,0,0],level*4)
  origins.push([baseX,baseY])
 }
 let index=0
 for(const [key,heights] of elevation){
  const [z,x,y]=key.split('/').map(Number),level=Z-z
  const dx=x-origins[level][0],dy=y-origins[level][1]
  if(dx<0||dx>=4||dy<0||dy>=4)throw Error('DEM tile outside GPU directory: '+key)
  directory[level*16+dy*4+dx]=index
  const at=index++*256**2
  for(let i=0;i<heights.length;i++)atlas[at+i]=Number.isFinite(heights[i])?heights[i]:-99999
 }
 const steps=[]
 const solar=new Float32Array(2*SIDE*DIRECTIONS*181)
 for(let row=0;row<2*SIDE;row++){
  const pixelY=Y*256+row*4+2.5
  const latitude=Math.atan(Math.sinh(Math.PI*(1-2*pixelY/PIXELS)))
  const spacing=2*Math.PI*EARTH_RADIUS*Math.cos(latitude)/PIXELS, list=[]
  let scale=1,level=0
  for(let distance=.75*spacing;distance<=400000;distance+=.75*spacing*scale){
   if(level<Z&&distance>=48*spacing*scale){level++;scale*=2}
   const arc=distance/EARTH_RADIUS
   if(EARTH_RADIUS*(1/Math.cos(arc)-1)>9000)break
   if(level>=levels)throw Error('Terrain overview missing')
   list.push(arc,1/scale,level,0)
  }
  steps.push(list)
  const {directions}=seasonalDaylight(latitude,SPACING)
  if(directions.length!==DIRECTIONS)throw Error('Unexpected active solar sector count')
  directions.forEach(({loss},index)=>solar.set(loss,(row*DIRECTIONS+index)*181))
 }
 const maxSteps=Math.max(...steps.map(row=>row.length/4))
 const schedule=new Float32Array(2*SIDE*maxSteps*4)
 steps.forEach((row,index)=>schedule.set(row,index*maxSteps*4))
 return {atlas,directory,locations,maxSteps,solar,schedule}
}

async function initGpu(elevation,source){
 if(!navigator.gpu)throw Error('WebGPU is unavailable in this browser.')
 const adapterStart=performance.now()
 const adapter=await navigator.gpu.requestAdapter({powerPreference:'high-performance'})
 if(!adapter)throw Error('No WebGPU adapter available.')
 const device=await adapter.requestDevice()
 const start=performance.now()
 try{
  const info=adapter.info
  const {atlas,directory,locations,maxSteps,solar,schedule}=prepareGpuData(elevation)
  const shader=device.createShaderModule({code:source})
  const errors=(await shader.getCompilationInfo()).messages.filter(message=>message.type==='error')
  if(errors.length)throw Error(errors.map(error=>error.lineNum+': '+error.message).join('\n'))
  const [planner,scanner,reducer]=await Promise.all(['planRays','scanHorizons','sumLoss'].map(entryPoint=>
   device.createComputePipelineAsync({layout:'auto',compute:{module:shader,entryPoint}})))
  const use=GPUBufferUsage
  function buffer(size,usage,initial){
   const item=device.createBuffer({size,usage:usage|(initial?use.COPY_DST:0)})
   if(initial)device.queue.writeBuffer(item,0,initial)
   return item
  }
  const settings=buffer(32,use.UNIFORM|use.COPY_DST)
  const raySchedule=buffer(schedule.byteLength,use.STORAGE,schedule)
  const plan=buffer(SIDE*DIRECTIONS*maxSteps*24,use.STORAGE)
  const dem=buffer(atlas.byteLength,use.STORAGE,atlas)
  const offsets=buffer(locations.byteLength,use.STORAGE,locations)
  const map=buffer(directory.byteLength,use.STORAGE,directory)
  const daylight=buffer(solar.byteLength,use.STORAGE,solar)
  const loss=buffer(SIZE*DIRECTIONS*4,use.STORAGE)
  const output=buffer(SIZE*4,use.STORAGE|use.COPY_SRC)
  const readback=buffer(SIZE*4,use.COPY_DST|use.MAP_READ)
  function group(pipeline,bindings){
   return device.createBindGroup({layout:pipeline.getBindGroupLayout(0),
    entries:bindings.map(([binding,buffer])=>({binding,resource:{buffer}}))})
  }
  const passes=[
   [planner,group(planner,[[0,settings],[1,raySchedule],[2,plan],[4,offsets]]),SIDE*DIRECTIONS*maxSteps],
   [scanner,group(scanner,[[0,settings],[2,plan],[3,dem],[4,offsets],[5,map],[6,daylight],[7,loss]]),SIZE*DIRECTIONS],
   [reducer,group(reducer,[[0,settings],[7,loss],[8,output]]),SIZE],
  ]
  await device.queue.onSubmittedWorkDone()
  const setupMs=performance.now()-start
  async function tile(x,y){
   const config=new ArrayBuffer(32)
   new Uint32Array(config).set([x,y,maxSteps,DIRECTIONS])
   new Float32Array(config)[4]=MERCATOR
   device.queue.writeBuffer(settings,0,config)
   const encoder=device.createCommandEncoder()
   for(const [pipeline,bindings,count] of passes){
    const pass=encoder.beginComputePass()
    pass.setPipeline(pipeline)
    pass.setBindGroup(0,bindings)
    pass.dispatchWorkgroups(Math.ceil(count/64))
    pass.end()
   }
   encoder.copyBufferToBuffer(output,0,readback,0,SIZE*4)
   device.queue.submit([encoder.finish()])
   await readback.mapAsync(GPUMapMode.READ)
   const pixels=new Float32Array(readback.getMappedRange()).slice()
   readback.unmap()
   return pixels
  }
  return {tile,setupMs,atlasBytes:atlas.byteLength,adapterMs:start-adapterStart,adapter:info?{
   vendor:info.vendor,architecture:info.architecture,device:info.device,description:info.description,isFallbackAdapter:info.isFallbackAdapter
  }:null,close:()=>device.destroy()}
 }catch(error){
  device.destroy()
  throw error
 }
}

const staging=document.createElement('canvas')
staging.width=staging.height=SIDE
const stamp=staging.getContext('2d')
const view=$('view').getContext('2d')
view.imageSmoothingEnabled=false
function drawTile(x,y,values){
 const image=new ImageData(SIDE,SIDE)
 for(let i=0;i<values.length;i++){
  const value=values[i]
  if(!Number.isFinite(value)||value<0)continue
  image.data.set(SHADE_BANDS.findLast(band=>value>=band.minimum).color,i*4)
  image.data[i*4+3]=255
 }
 stamp.putImageData(image,0,0)
 view.drawImage(staging,x*256,y*256,256,256)
}

async function viewport(render){
 const start=performance.now()
 const outputs=[]
 view.clearRect(0,0,512,512)
 for(const [x,y] of coords){
  const pixels=await render(x,y)
  drawTile(x,y,pixels)
  outputs.push(pixels)
 }
 return {ms:performance.now()-start,outputs}
}

function summarize(values){
 const sorted=[...values].sort((a,b)=>a-b)
 return {median:sorted[Math.floor(sorted.length/2)],min:sorted[0],max:sorted.at(-1),samples:values}
}

function compare(cpu,gpu){
 const differences=[]
 let missingCpu=0,missingGpu=0
 for(let t=0;t<cpu.length;t++){
  for(let i=0;i<SIZE;i++){
   const a=cpu[t][i],b=gpu[t][i]
   const validCpu=Number.isFinite(a)&&a>=0,validGpu=Number.isFinite(b)&&b>=0
   if(!validCpu)missingCpu++
   if(!validGpu)missingGpu++
   if(validCpu&&validGpu)differences.push(Math.abs(a-b)*100)
  }
 }
 differences.sort((a,b)=>a-b)
 return {compared:differences.length,missingCpu,missingGpu,
  p95PercentagePoints:differences[Math.floor(.95*(differences.length-1))]??null,
  maxPercentagePoints:differences.at(-1)??null}
}

function show(result){
 const rows=[
  ['Prefetch + decode all heights',result.prefetch.ms],
  ['CPU viewport, prefetched (median)',result.cpu.warm.median],
  ['CPU download to first viewport',result.cpu.fromPrefetchStartMs],
 ]
 if(result.gpu)rows.push(
  ['GPU adapter, setup + terrain upload',result.gpu.adapterMs+result.gpu.setupMs],
  ['GPU viewport, prefetched and uploaded (median)',result.gpu.warm.median],
  ['GPU download to first viewport',result.gpu.fromPrefetchStartMs],
 )
 $('timings').replaceChildren(...rows.map(([label,ms])=>{
  const row=document.createElement('tr')
  row.insertCell().textContent=label
  row.insertCell().textContent=ms.toFixed(1)+' ms'
  return row
 }))
 $('accuracy').textContent=result.gpu?
  (result.accuracy.p95PercentagePoints?.toFixed(3)??'—')+' percentage points at the 95th percentile across '+result.accuracy.compared.toLocaleString()+' pixels. CPU/GPU missing: '+result.accuracy.missingCpu+'/'+result.accuracy.missingGpu+'.':
  result.gpuError
 $('report').textContent=JSON.stringify(result,null,2)
 $('results').hidden=false
 $('save').disabled=false
}

$('run').onclick=async()=>{
 $('run').disabled=$('save').disabled=true
 $('results').hidden=true
 let gpu
 try{
  $('status').textContent='Fetching and decoding the Terrarium tiles…'
  await pause()
  const [keys,source]=await Promise.all([get('./terrain.json').then(response=>response.json()),get('./horizon.wgsl').then(response=>response.text())])
  const {elevation,stats}=await prefetch(keys)
  report={version:1,time:new Date().toISOString(),userAgent:navigator.userAgent,zoom:Z,
   tiles:coords.map(([x,y])=>[Z,X+x,Y+y]),viewport:[512,512],samplesPerTile:[SIDE,SIDE],
   azimuthDegrees:SPACING,prefetch:stats}
  const cpuTile=(x,y)=>seasonalSunTile(Z,X+x,Y+y,(z,x,y)=>{
   const key=[z,x,y].join('/')
   const heights=elevation.get(key)
   if(!heights)throw Error('Prefetched DEM tile missing: '+key)
   return heights
  },SPACING)
  $('status').textContent='Timing the first CPU viewport…'
  await pause()
  const firstCpu=await viewport(cpuTile)
  let firstGpu
  try{
   $('status').textContent='Preparing the GPU atlas and timing the first GPU viewport…'
   await pause()
   gpu=await initGpu(elevation,source)
   firstGpu=await viewport(gpu.tile)
  }catch(error){report.gpuError=error.message}
  const cpuRuns=[],gpuRuns=[]
  let lastGpu=firstGpu
  for(let trial=0;trial<TRIALS;trial++){
   $('status').textContent='Timing complete viewports ('+(trial+1)+'/'+TRIALS+')…'
   await pause()
   cpuRuns.push((await viewport(cpuTile)).ms)
   if(firstGpu){
    lastGpu=await viewport(gpu.tile)
    gpuRuns.push(lastGpu.ms)
   }
  }
  report.cpu={firstMs:firstCpu.ms,warm:summarize(cpuRuns),fromPrefetchStartMs:stats.ms+firstCpu.ms}
  if(firstGpu){
   const {adapter,adapterMs,setupMs,atlasBytes}=gpu
   report.gpu={adapter,adapterMs,setupMs,atlasBytes,firstMs:firstGpu.ms,warm:summarize(gpuRuns),
    fromPrefetchStartMs:stats.ms+adapterMs+setupMs+firstGpu.ms}
   report.accuracy=compare(firstCpu.outputs,lastGpu.outputs)
  }
  show(report)
  $('status').textContent='Complete. Download the JSON report to share these results.'
 }catch(error){$('status').textContent='Benchmark failed. '+error.message}
 finally{gpu?.close();$('run').disabled=false}
}

$('save').onclick=()=>{
 const uri=URL.createObjectURL(new Blob([JSON.stringify(report,null,2)],{type:'application/json'}))
 const link=document.createElement('a')
 link.href=uri
 link.download='frostmapper-real-viewport-2deg.json'
 link.click()
 setTimeout(()=>URL.revokeObjectURL(uri),1000)
}
