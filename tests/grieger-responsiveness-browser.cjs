// Headless responsiveness benchmark: drives the in-page benchmark
// (tests/bench/driver.js, served by tests/bench/server.cjs) in Chromium with
// CPU throttling, so the numbers come from the same code as on a real device.
// Grieger Triptychial against Web Mercator at the same places and gestures
// once the contour atlas is ready; synthetic tiles with a fixed latency.
//
// Headless Chromium here rasterizes 2D canvas in software on the main thread,
// unlike phones (GPU canvas): treat its canvas costs as an upper bound and
// confirm on a device (see tests/bench/README.md).
//
// Usage (repository root, after npm install --prefix tests/node-deps):
//   PLAYWRIGHT_MODULE=/opt/node-tools/node_modules/playwright CHROMIUM_PATH=/opt/pw-browsers/chromium \
//   node tests/grieger-responsiveness-browser.cjs
// Environment:
//   PROJS=grieger,mercator THROTTLES=4,6 PLACES=atlantic,norway,singular,cut RUNS=1
//   VIEWPORT=390x844 DPR=3 LATENCY=60 SWITCH=1 OUT=<file.json> REV=<git rev of the app>
//   PROFILE=1  CPU profile (CDP Profiler) per place: main-thread breakdown
//   TRACE=1    Chrome trace per place: native main-thread time, GC pauses
//   SHOTS=<dir> pixel capture: settle fixed views unthrottled and save PNGs
//              (compare two directories with tests/compare-shots.cjs)
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright')
const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const {createBenchServer}=require('./bench/server.cjs')
const PORT=Number(process.env.PORT||8795)
const [VW,VH]=(process.env.VIEWPORT||'390x844').split('x').map(Number),DPR=Number(process.env.DPR||3)
const THROTTLES=(process.env.THROTTLES||'4,6').split(',').map(Number)
const CODES={grieger:'FROST:TRIPTYCHIAL',mercator:'EPSG:3857'}
// Fixed views for the same-picture check: [lat, lon, zoom].
// singularPoint*: centred on the singular point at 90°W on the equator (the
// top edge's corner), where tiles hold many bands.
const SHOT_VIEWS=process.env.SHOT_VIEWS?JSON.parse(process.env.SHOT_VIEWS):{atlantic:[35,-40,7],norway:[61.5,9,10],norway12:[61.2,8.6,12.3],singular:[0.6,-89.2,8],singular11:[0.3,-89.6,11],singularPoint8:[0.01,-90,8],singularPoint10:[0.01,-90,10.4],singularPoint12:[0.002,-90,12.2],cut:[45.6,-156.7,7],cut9:[44.6,-157,9.6],wide:[50,0,4]}

// CPU profile aggregation: self time by category and top functions.
function summariseProfile(profile){
 const dt=new Map();for(let i=0;i<profile.samples.length;i++)dt.set(profile.samples[i],(dt.get(profile.samples[i])||0)+(profile.timeDeltas[i]||0)/1000)
 const byFn=new Map(),cats=new Map(),add=(m,k,v)=>m.set(k,(m.get(k)||0)+v);let total=0
 const category=(file,fn,line)=>{
  if(fn==='(idle)')return 'idle'
  if(fn==='(garbage collector)')return 'gc'
  if(fn==='(program)')return 'program (native: raster, decode, style, …)'
  if(file.endsWith('ol/reproj.js'))return line<323?'stitch (ol/reproj.js)':'warp (ol/reproj.js)'
  if(/tests\/bench\//.test(file))return 'benchmark probe'
  if(file==='')return 'other'
  if(/Triangulation\.js$/.test(file))return 'triangulation (ol)'
  if(/proj4|ob-tran|peirce|ol\/proj/.test(file))return 'projection transforms'
  if(/band-tile\.js$/.test(file))return 'band compositing'
  if(/band-mask|contour-planner|contour-atlas-index|contour_atlas|bezier_path|scale-field/.test(file))return 'band planning'
  if(/reprojection-budget\.js$/.test(file))return 'reprojection guard'
  if(/ol\/renderer\//.test(file))return 'layer rendering (ol renderer)'
  if(/ol\/reproj\/Tile\.js$/.test(file))return 'reproj tile (ol)'
  if(/\/ol\//.test(file))return 'other ol'
  if(/\/src\//.test(file))return 'other app'
  return 'other'
 }
 // Native calls (drawImage, getImageData, …) are charged to their nearest
 // script caller, so canvas work lands in the category that asked for it.
 const parent=new Map(),byId=new Map();for(const n of profile.nodes){byId.set(n.id,n);for(const c of n.children||[])parent.set(c,n.id)}
 const caller=n=>{let p=n;while(p&&!p.callFrame.url&&!/^\((idle|program|garbage collector|root)\)$/.test(p.callFrame.functionName))p=byId.get(parent.get(p.id));return p&&p.callFrame.url?p:n}
 for(const node of profile.nodes){
  const ms=dt.get(node.id)||0;if(!ms)continue
  const n=caller(node),native=n!==node?node.callFrame.functionName+' ← ':''
  const f=n.callFrame,file=(f.url||'').replace(/^https?:\/\/[^/]+/,'').replace(/\?.*$/,'').replace('/modules/','')
  if(f.functionName!=='(idle)')total+=ms
  // Line-level split of ol/reproj.js render(): stitch loop before the triangle loop.
  if(file.endsWith('ol/reproj.js')&&n===node&&n.positionTicks?.length){const ticks=n.positionTicks.reduce((a,t)=>a+t.ticks,0);for(const t of n.positionTicks)add(cats,category(file,f.functionName,t.line),ms*t.ticks/ticks)}
  else add(cats,category(file,f.functionName,f.lineNumber+1),ms)
  add(byFn,`${native}${f.functionName||'(anon)'} ${file.split('/').slice(-2).join('/')}:${f.lineNumber+1}`,ms)
 }
 const top=(m,k)=>[...m].filter(([l])=>!l.startsWith('(idle)')).sort((a,b)=>b[1]-a[1]).slice(0,k).map(([l,v])=>[l,Math.round(v)])
 return {busyMs:Math.round(total),categories:Object.fromEntries(top(cats,30)),topFunctions:top(byFn,25)}
}

// Chrome trace aggregation: renderer main thread, self time per event name
// (a parent's time minus its children's), GC pauses separately.
function summariseTrace(buffer){
 const events=JSON.parse(buffer.toString()).traceEvents??JSON.parse(buffer.toString())
 const main=new Set();for(const e of events)if(e.name==='thread_name'&&e.args?.name==='CrRendererMain')main.add(`${e.pid}/${e.tid}`)
 const byThread=new Map()
 for(const e of events){if(e.ph!=='X'||!main.has(`${e.pid}/${e.tid}`)||!e.dur)continue;const k=`${e.pid}/${e.tid}`;if(!byThread.has(k))byThread.set(k,[]);byThread.get(k).push(e)}
 const self=new Map(),gc=[];let busy=0
 for(const list of byThread.values()){
  list.sort((a,b)=>a.ts-b.ts||b.dur-a.dur);const stack=[]
  for(const e of list){
   while(stack.length&&stack.at(-1).ts+stack.at(-1).dur<=e.ts)stack.pop()
   const parent=stack.at(-1);if(parent)parent.child=(parent.child||0)+e.dur;else if(e.name==='RunTask'||e.name==='ThreadControllerImpl::RunTask')busy+=e.dur
   e.child=0;stack.push(e)
   if(/^(MinorGC|MajorGC|V8\.GC_SCAVENGER|V8\.GC_MARK_COMPACTOR|V8\.GCScavenger|V8\.GCFinalizeMC|BlinkGC\.AtomicPhase)$/.test(e.name))gc.push(e.dur/1000)
  }
  for(const e of list)self.set(e.name,(self.get(e.name)||0)+(e.dur-e.child)/1000)
 }
 gc.sort((a,b)=>b-a)
 return {busyMs:Math.round(busy/1000),selfByEvent:Object.fromEntries([...self].sort((a,b)=>b[1]-a[1]).slice(0,25).map(([k,v])=>[k,Math.round(v)])),gcPauses:{n:gc.length,totalMs:Math.round(gc.reduce((a,b)=>a+b,0)),maxMs:+(gc[0]||0).toFixed(1)}}
}
const TRACE_CATEGORIES=['devtools.timeline','disabled-by-default-devtools.timeline','v8','v8.execute','blink','cc','gpu','skia','toplevel','disabled-by-default-v8.gc','blink.image_decoding','sequence_manager']


async function newContext(browser,{projection,atlas}){
 const context=await browser.newContext({viewport:{width:VW,height:VH},deviceScaleFactor:DPR,serviceWorkers:'block'})
 // Nothing leaves the machine: only the benchmark server is reachable.
 await context.route(url=>!url.href.startsWith(`http://127.0.0.1:${PORT}/`),route=>route.abort())
 await context.addInitScript(([projection,atlas])=>{
  if(!sessionStorage.getItem('frostmapper:bench'))localStorage.setItem('frostmapper.projection',projection)
  if(atlas)for(const [k,v] of Object.entries(atlas))if(!localStorage.getItem(k))localStorage.setItem(k,v)
 },[projection,atlas])
 return context
}
const url=(query,[lat,lon,zoom])=>`http://127.0.0.1:${PORT}/?${query}&loc=@${lat},${lon},${zoom}z`
async function waitAtlas(page,code){
 await page.waitForFunction(code=>{const m=window.__frost?.contourReprojection;return m&&(code==='EPSG:3857'||m.signature===code&&[...m.zoomSupervisor.entries.values()].filter(e=>e.targetCode===code&&e.anticipated).every(e=>e.status==='ready'))},code,{timeout:600000,polling:250})
}
async function buildAtlas(browser){
 const file=process.env.ATLAS_CACHE||path.join(os.tmpdir(),'frost-grieger-atlas.json')
 try{const atlas=JSON.parse(fs.readFileSync(file,'utf8'));if(Object.keys(atlas).length)return atlas}catch{}
 const context=await newContext(browser,{projection:CODES.grieger}),page=await context.newPage()
 await page.goto(url('x=1',[-30,80,8]));await waitAtlas(page,CODES.grieger)
 const atlas=await page.evaluate(()=>{const out={};for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i);if(k.startsWith('frostmapper:contour-atlas:'))out[k]=localStorage.getItem(k)}return out})
 fs.writeFileSync(file,JSON.stringify(atlas));await context.close();return atlas
}

async function runThrottled(browser,throttle,atlas){
 const context=await newContext(browser,{projection:'EPSG:3857',atlas}),page=await context.newPage(),errors=[]
 page.on('pageerror',e=>errors.push(e.message))
 if(process.env.DEBUG)page.on('console',m=>process.stderr.write(`[page] ${m.type()} ${m.text()}\n`)),page.on('pageerror',e=>process.stderr.write(`[pageerror] ${e.message}\n`)),page.on('framenavigated',f=>f===page.mainFrame()&&process.stderr.write(`[nav] ${f.url()}\n`))
 const cdp=await context.newCDPSession(page)
 await cdp.send('Emulation.setCPUThrottlingRate',{rate:throttle})
 const extras=[];let current=null
 let finish;const done=new Promise(r=>finish=r)
 // Per-place profiles and traces, started and stopped by the driver's hooks.
 await page.exposeFunction('__benchHook',async(event,detail)=>{
  if(event==='place-start'){
   current={...detail}
   if(process.env.TRACE==='1')await browser.startTracing(page,{categories:TRACE_CATEGORIES})
   if(process.env.PROFILE==='1'){await cdp.send('Profiler.enable');await cdp.send('Profiler.setSamplingInterval',{interval:200});await cdp.send('Profiler.start')}
  }else if(event==='place-end'){
   if(process.env.PROFILE==='1')current.profile=summariseProfile((await cdp.send('Profiler.stop')).profile)
   if(process.env.TRACE==='1')current.trace=summariseTrace(await browser.stopTracing())
   extras.push(current)
  }else if(event==='done')finish(detail)
  else if(event==='step-start'){await cdp.send('Emulation.setCPUThrottlingRate',{rate:throttle})}
 })
 const query=new URLSearchParams({bench:'auto',projs:process.env.PROJS||'grieger,mercator',places:process.env.PLACES||'atlantic,norway,singular,cut',runs:process.env.RUNS||'1',switch:process.env.SWITCH==='0'?'0':'1'})
 await page.goto(url(query.toString(),[-30,80,8]))
 const data=await done
 for(const r of data.results){const e=extras.find(x=>x.proj===r.projection&&x.place===r.place&&!x.used&&r.phases[0].phase==='jump');if(e){e.used=true;r.profile=e.profile;r.trace=e.trace}}
 data.meta.throttle=throttle;data.meta.errors=errors.filter(e=>!/Failed to load|ERR_|unavailable/i.test(e)).slice(0,10)
 await context.close()
 return data
}

async function shots(browser,atlas,dir){
 fs.mkdirSync(dir,{recursive:true})
 for(const proj of (process.env.PROJS||'grieger,mercator').split(',')){
  const context=await newContext(browser,{projection:CODES[proj],atlas}),page=await context.newPage()
  for(const [name,place] of Object.entries(SHOT_VIEWS)){
   await page.goto(url(`shot=1${process.env.SHOT_QUERY?'&'+process.env.SHOT_QUERY:''}`,place));await waitAtlas(page,CODES[proj])
   // SHOT_LAYERS=Steepness,…: data layers switched on (labels in the layer menu).
   if(process.env.SHOT_LAYERS)await page.evaluate(names=>{for(const name of names){const input=[...document.querySelectorAll('#layers-data label')].find(l=>l.textContent.includes(name))?.querySelector('input');if(input&&!input.disabled&&!input.checked)input.click()}},process.env.SHOT_LAYERS.split(','))
   // Settled: tile queue and refresh queue idle, nothing rendered for 2.5 s.
   await page.evaluate(async()=>{const {map,contourReprojection:m}=window.__frost;let last=performance.now();map.on('postrender',()=>{last=performance.now()});const t=performance.now();while(performance.now()-t<120000){await new Promise(r=>setTimeout(r,200));const q=map.tileQueue_;if(q.getTilesLoading()===0&&q.getCount()===0&&!m.refreshQueue.jobs.size&&performance.now()-last>2500)return}})
   await page.locator('#map').screenshot({path:path.join(dir,`${proj}-${name}.png`),animations:'disabled'})
   process.stderr.write(`shot ${proj} ${name}\n`)
  }
  await context.close()
 }
}

if(require.main===module)(async()=>{
 const bench=createBenchServer({port:PORT,host:'127.0.0.1',resultsDir:process.env.RESULTS_DIR||path.join(os.tmpdir(),'frost-bench-results')})
 await bench.listen()
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH||undefined,args:['--no-sandbox']})
 const out={runs:[]}
 try{
  const atlas=await buildAtlas(browser)
  if(process.env.SHOTS){await shots(browser,atlas,process.env.SHOTS);return}
  for(const throttle of THROTTLES){
   const data=await runThrottled(browser,throttle,atlas);out.runs.push(data)
   process.stderr.write(`×${throttle} done (${data.results.length} place runs)\n`)
  }
 }finally{
  await browser.close();await bench.close()
  if(!process.env.SHOTS){if(process.env.OUT)fs.writeFileSync(process.env.OUT,JSON.stringify(out,null,1));else console.log(JSON.stringify(out,null,1))}
 }
})().catch(e=>{console.error(e);process.exit(1)})
