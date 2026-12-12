// Band planning on the page against band planning in the spline's worker
// (remote-spline.js): the same scripted session, in headless Chromium, on two
// copies of the app served by the benchmark server (tests/bench/server.cjs):
// BEFORE (a git revision, default HEAD) and AFTER (the working tree).
//
// Per run (a fresh browser context, so the first start is cold: the spline is
// built; then a reload: warm, the spline read from IndexedDB):
// - start: time from navigation to the spline being ready and to the first
//   band tile loaded (cold and warm), at z3 over the world;
// - session: z3 → z6 (Atlantic), a pan at z6, a flight to the singular point
//   at z6 and a zoom to z8 there, each settled (tile and refresh queues idle),
//   twice: 'fresh' after the cold start (AFTER: expensive tiles planned and
//   stored), and 'reload' after the warm start (AFTER: expensive tiles read
//   from the worker's IndexedDB tile cache); over each session:
//   - main-thread band-planning time (BEFORE: BandPlanner.plan, synchronous;
//     AFTER: its synchronous part and the page's handling of the worker's
//     answers), and the worker's own mask time;
//   - long tasks (PerformanceObserver 'longtask', > 50 ms): count and total;
//   - frames: requestAnimationFrame intervals from each step's start to its
//     last render: p50, p95, p99, and intervals over 16.7 and 33.3 ms;
//   - per-tile plan latency: from the tile asking for its plan to having it
//     (plans not in the page's cache), and where the worker's answers came
//     from (fromDisk: the worker's IndexedDB tile cache);
//   - time to settle per step.
// Scenarios: DPR 1 and 2, CPU throttling 1 and 4 (CDP), RUNS runs each.
// Medians are reported per scenario; the raw runs go to OUT.
//
// Usage (repository root, after npm install --prefix tests/node-deps):
//   node tests/band-worker-responsiveness-browser.cjs
// Environment: BEFORE=HEAD RUNS=3 DPRS=1,2 THROTTLES=1,4 VERSIONS=before,after
//   OUT=<file.json> CHROMIUM_PATH=<chromium> LATENCY=60
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright')
const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const {createBenchServer}=require('./bench/server.cjs')
const RUNS=Number(process.env.RUNS||3),DPRS=(process.env.DPRS||'1,2').split(',').map(Number),THROTTLES=(process.env.THROTTLES||'1,4').split(',').map(Number)
const VERSIONS=(process.env.VERSIONS||'before,after').split(','),PORTS={before:8811,after:8812}
const START=[20,0,3],ATLANTIC=[35,-40],SINGULAR=[0.6,-89.2]

// Installed before the app loads: frames, long tasks, and (once the app has
// exposed itself) the planner, band tiles and spline readiness.
function probe(){
 localStorage.setItem('frostmapper.projection','FROST:TRIPTYCHIAL');localStorage.setItem('frostmapper.rotation','0')
 const P=window.__probe={raf:[],longTasks:[],plans:[],planMainMs:0,receiveMs:0,firstBandTile:null,splineReady:null,lastRender:0,bandTiles:0}
 try{new PerformanceObserver(list=>{for(const e of list.getEntries())P.longTasks.push([e.startTime,e.duration])}).observe({type:'longtask',buffered:true})}catch{}
 const loop=now=>{P.raf.push(now);requestAnimationFrame(loop)};requestAnimationFrame(loop)
 let frost=null
 Object.defineProperty(window,'__frost',{configurable:true,get:()=>frost,set:value=>{frost=value;instrument(value)}})
 async function instrument({map,contourReprojection:m,load}){
  map.on('postrender',()=>{P.lastRender=performance.now()})
  const setSignature=m.setSignature.bind(m)
  m.setSignature=signature=>{if(signature==='FROST:TRIPTYCHIAL'&&P.splineReady===null){P.splineReady=performance.now();watchSpline()}return setSignature(signature)}
  // The page's handling of the worker's answers (AFTER only).
  const watchSpline=()=>{for(const entry of m.zoomSupervisor.entries.values()){const s=entry.spline;if(!s?.receive||s.__probed)continue;s.__probed=true;const receive=s.receive.bind(s);s.receive=message=>{const t=performance.now();try{return receive(message)}finally{P.receiveMs+=performance.now()-t}}}}
  const p=m.planner,plan=p.plan.bind(p)
  // Plans not yet in the planner's cache (BEFORE asks for every tile, AFTER only for those).
  p.plan=(...args)=>{
   const t=performance.now(),known=p.cache.has(args[1]);let result
   try{result=plan(...args)}finally{P.planMainMs+=performance.now()-t}
   if(known)return result
   if(result&&typeof result.then==='function')result.then(spans=>P.plans.push([t,performance.now()-t,!!spans]),()=>{})
   else P.plans.push([t,performance.now()-t,!!result])
   return result
  }
  const url=performance.getEntriesByType('resource').map(e=>e.name).find(n=>/reprojection\/warp-tile\.js/.test(n))
  const [{WarpTile},{default:TileState}]=await Promise.all([load(url),load('ol/TileState.js')])
  // A band tile is a WarpTile with a planner; it is loaded once its first warp is drawn.
  const changed=WarpTile.prototype.changed
  WarpTile.prototype.changed=function(...args){if(this.planner&&this.state===TileState.LOADED&&!this.counted){this.counted=true;P.bandTiles++;P.firstBandTile??=performance.now()}return changed.apply(this,args)}
 }
}

// Settled: tile and refresh queues idle, nothing rendered for `quiet` ms.
const settle=(page,quiet=1500)=>page.evaluate(async quiet=>{
 const {map,contourReprojection:m}=window.__frost,t=performance.now()
 while(performance.now()-t<180000){
  await new Promise(r=>setTimeout(r,100))
  const q=map.tileQueue_;if(q.getTilesLoading()===0&&q.getCount()===0&&!m.refreshQueue.jobs.size&&performance.now()-window.__probe.lastRender>quiet)return window.__probe.lastRender
 }
 return window.__probe.lastRender
},quiet)

async function step(page,name,action){
 const start=await page.evaluate(()=>performance.now())
 await page.evaluate(action)
 const last=await settle(page)
 return {name,start,end:Math.max(last,start),settleMs:Math.max(0,last-start)}
}

const quantile=(sorted,q)=>sorted.length?sorted[Math.min(sorted.length-1,Math.floor(q*sorted.length))]:null
const median=list=>{const s=list.filter(v=>v!=null&&Number.isFinite(v)).sort((a,b)=>a-b);return s.length?s.length%2?s[s.length>>1]:(s[s.length/2-1]+s[s.length/2])/2:null}

async function run(browser,version,dpr,throttle){
 const port=PORTS[version]
 const context=await browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:dpr,serviceWorkers:'block'})
 await context.route(url=>!url.href.startsWith(`http://127.0.0.1:${port}/`),route=>route.abort())
 await context.addInitScript(probe)
 const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message))
 const cdp=await context.newCDPSession(page);await cdp.send('Emulation.setCPUThrottlingRate',{rate:throttle})
 const startOf=async()=>{
  await page.waitForFunction(()=>window.__probe?.firstBandTile!=null,null,{timeout:600000,polling:200})
  return page.evaluate(()=>({splineReadyMs:Math.round(window.__probe.splineReady),firstBandTileMs:Math.round(window.__probe.firstBandTile)}))
 }
 const at=`http://127.0.0.1:${port}/?loc=@${START[0]},${START[1]},${START[2]}z`
 await page.goto(at);const cold=await startOf();await settle(page)
 const fresh=await session(page)
 await page.reload();await cdp.send('Emulation.setCPUThrottlingRate',{rate:throttle})
 const warm=await startOf();await settle(page)
 const reload=await session(page)
 await context.close()
 return {version,dpr,throttle,cold,warm,fresh,reload,errors:errors.slice(0,5)}
}

// The session from a settled start at z3; counters from its start.
async function session(page){
 await page.evaluate(()=>{const P=window.__probe;P.plans=[];P.planMainMs=0;P.receiveMs=0;P.longTasks=[];P.raf=[];P.bandTiles=0
  const s=[...window.__frost.contourReprojection.zoomSupervisor.entries.values()].map(e=>e.spline).find(s=>s?.stats);P.workerStart=s?{...s.stats}:null})
 const lonLat=async c=>page.evaluate(async c=>{const {fromLonLat}=await window.__frost.load('ol/proj.js');return fromLonLat([c[1],c[0]],window.__frost.map.getView().getProjection())},c)
 const [start,atlantic,singular]=[await lonLat(START),await lonLat(ATLANTIC),await lonLat(SINGULAR)]
 // Every session starts from the same view.
 await page.evaluate(([c,z])=>{const v=window.__frost.map.getView();v.setCenter(c);v.setZoom(z)},[start,START[2]]);await settle(page)
 await page.evaluate(()=>{const P=window.__probe;P.plans=[];P.planMainMs=0;P.receiveMs=0;P.longTasks=[];P.raf=[];P.bandTiles=0
  const s=[...window.__frost.contourReprojection.zoomSupervisor.entries.values()].map(e=>e.spline).find(s=>s?.stats);P.workerStart=s?{...s.stats}:null})
 const steps=[]
 steps.push(await step(page,'z3→z6',`new Promise(r=>window.__frost.map.getView().animate({center:${JSON.stringify(atlantic)},zoom:6,duration:1200},r))`))
 // A drag: the centre moved every frame, 1.5 screen widths east over 1.2 s.
 steps.push(await step(page,'pan z6',`new Promise(r=>{const v=window.__frost.map.getView(),c=v.getCenter(),dx=1.5*390*v.getResolution(),t0=performance.now();const f=now=>{const k=Math.min(1,(now-t0)/1200);v.setCenter([c[0]+dx*k,c[1]]);if(k<1)requestAnimationFrame(f);else r()};requestAnimationFrame(f)})`))
 steps.push(await step(page,'fly to singular z6',`new Promise(r=>window.__frost.map.getView().animate({center:${JSON.stringify(singular)},duration:1000},r))`))
 steps.push(await step(page,'z6→z8 singular',`new Promise(r=>window.__frost.map.getView().animate({zoom:8,duration:1000},r))`))
 const data=await page.evaluate(steps=>{
  const P=window.__probe,s=[...window.__frost.contourReprojection.zoomSupervisor.entries.values()].map(e=>e.spline).find(s=>s?.stats)
  const frames=[];for(const st of steps)for(let i=1;i<P.raf.length;i++)if(P.raf[i-1]>=st.start&&P.raf[i]<=st.end)frames.push(P.raf[i]-P.raf[i-1])
  const delta=k=>s.stats[k]-(P.workerStart[k]||0)
  return {frames,longTasks:P.longTasks,plans:P.plans,planMainMs:P.planMainMs,receiveMs:P.receiveMs,bandTiles:P.bandTiles,
   worker:s&&P.workerStart?{answered:delta('answered'),dropped:delta('dropped'),workerMs:delta('workerMs'),computed:delta('computed'),disk:delta('disk')}:null}
 },steps)
 const f=data.frames.sort((a,b)=>a-b),lat=data.plans.map(p=>p[1]).sort((a,b)=>a-b)
 return {settleMs:Object.fromEntries(steps.map(s=>[s.name,Math.round(s.settleMs)])),
  sessionMs:Math.round(steps.reduce((a,s)=>a+s.settleMs,0)),
  planMainMs:+(data.planMainMs+data.receiveMs).toFixed(1),plans:data.plans.length,workerMaskMs:data.worker?+data.worker.workerMs.toFixed(1):null,
  dropped:data.worker?.dropped??null,fromDisk:data.worker?.disk??null,
  latencyP50:+(quantile(lat,.5)??0).toFixed(1),latencyP95:+(quantile(lat,.95)??0).toFixed(1),latencyMax:+(lat.at(-1)??0).toFixed(1),
  longTasks:data.longTasks.length,longTaskMs:Math.round(data.longTasks.reduce((a,t)=>a+t[1],0)),
  frames:f.length,frameP50:+(quantile(f,.5)??0).toFixed(1),frameP95:+(quantile(f,.95)??0).toFixed(1),frameP99:+(quantile(f,.99)??0).toFixed(1),
  over16:f.filter(d=>d>16.7*1.05).length,over33:f.filter(d=>d>33.4).length,bandTiles:data.bandTiles}
}

if(require.main===module)(async()=>{
 const servers={}
 for(const version of VERSIONS){servers[version]=createBenchServer({port:PORTS[version],host:'127.0.0.1',rev:version==='before'?(process.env.BEFORE||'HEAD'):null,resultsDir:path.join(os.tmpdir(),'frost-band-worker')});await servers[version].listen()}
 const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH||undefined,args:['--no-sandbox']})
 const out=[]
 try{
  for(const throttle of THROTTLES)for(const dpr of DPRS)for(let r=0;r<RUNS;r++)for(const version of (r%2?[...VERSIONS].reverse():VERSIONS)){
   const result=await run(browser,version,dpr,throttle);out.push(result)
   process.stderr.write(JSON.stringify(result)+'\n')
  }
 }finally{await browser.close();for(const s of Object.values(servers))await s.close()}
 const sessionKeys=['planMainMs','workerMaskMs','plans','fromDisk','dropped','latencyP50','latencyP95','latencyMax','longTasks','longTaskMs','frameP50','frameP95','frameP99','over16','over33','frames','sessionMs','bandTiles']
 const keys=['cold.splineReadyMs','cold.firstBandTileMs','warm.splineReadyMs','warm.firstBandTileMs',...sessionKeys.map(k=>'fresh.'+k),...sessionKeys.map(k=>'reload.'+k)]
 const get=(o,k)=>k.split('.').reduce((v,p)=>v?.[p],o)
 const summary={}
 for(const throttle of THROTTLES)for(const dpr of DPRS)for(const version of VERSIONS){
  const runs=out.filter(o=>o.version===version&&o.dpr===dpr&&o.throttle===throttle)
  summary[`x${throttle} dpr${dpr} ${version}`]=Object.fromEntries(keys.map(k=>[k,median(runs.map(o=>get(o,k)))]))
 }
 if(process.env.OUT)fs.writeFileSync(process.env.OUT,JSON.stringify({summary,runs:out},null,1))
 console.log(JSON.stringify(summary,null,1))
})().catch(e=>{console.error(e);process.exit(1)})
