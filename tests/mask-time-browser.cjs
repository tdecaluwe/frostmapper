// Total main-thread band-planning (mask) time for fixed Grieger Triptychial views, per DPR. Usage: RUNS=3 node tests/mask-time-browser.cjs
// Masks are planned in the spline's worker (remote-spline.js): maskMs is the page's share (the synchronous part of
// BandPlanner.plan), workerMs the worker's own mask time; with an older revision (synchronous plans) maskMs is all of it.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright')
const path=require('node:path'),os=require('node:os')
const {createBenchServer}=require('./bench/server.cjs')
const PORT=8797
const VIEWS={world:[20,0,2.9],atlantic:[35,-40,6]}
;(async()=>{
 const bench=createBenchServer({port:PORT,host:'127.0.0.1',resultsDir:path.join(os.tmpdir(),'frost-mask-time')});await bench.listen()
 const browser=await chromium.launch({headless:true,args:['--no-sandbox']}),out=[]
 try{
  for(const dpr of [1,2])for(const [name,[lat,lon,z]] of Object.entries(VIEWS))for(let run=0;run<Number(process.env.RUNS||3);run++){
   const context=await browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:dpr,serviceWorkers:'block'})
   await context.route(url=>!url.href.startsWith(`http://127.0.0.1:${PORT}/`),route=>route.abort())
   await context.addInitScript(()=>{localStorage.setItem('frostmapper.projection','FROST:TRIPTYCHIAL')
    const iv=setInterval(()=>{const m=window.__frost?.contourReprojection;if(!m)return;clearInterval(iv)
     const p=m.planner,plan=p.plan.bind(p);window.__maskMs=0;window.__plans=0
     p.plan=(...a)=>{const t=performance.now();try{return plan(...a)}finally{window.__maskMs+=performance.now()-t;window.__plans++}}},1)})
   const page=await context.newPage()
   await page.goto(`http://127.0.0.1:${PORT}/?loc=@${lat},${lon},${z}z`)
   await page.waitForFunction(()=>{const m=window.__frost?.contourReprojection;return m&&m.signature==='FROST:TRIPTYCHIAL'},null,{timeout:600000,polling:100})
   const r=await page.evaluate(async()=>{const {map,contourReprojection:m}=window.__frost;let last=performance.now();map.on('postrender',()=>{last=performance.now()});const t=performance.now()
    while(performance.now()-t<120000){await new Promise(r=>setTimeout(r,200));const q=map.tileQueue_;if(q.getTilesLoading()===0&&q.getCount()===0&&!m.refreshQueue.jobs.size&&performance.now()-last>2500)break}
    const s=m.zoomSupervisor.getSpline('FROST:TRIPTYCHIAL','EPSG:3857');return {maskMs:+window.__maskMs.toFixed(1),plans:window.__plans,workerMs:s?.stats?+s.stats.workerMs.toFixed(1):null,buildMs:Math.round(s?.info?.buildMs??s?.data?.buildMs??0)}})
   out.push({dpr,view:name,run,...r});process.stderr.write(JSON.stringify(out.at(-1))+'\n')
   await context.close()
  }
 }finally{await browser.close();await bench.close()}
 const summary={};for(const r of out){const k=`${r.view} dpr${r.dpr}`;(summary[k]??=[]).push(r.maskMs)}
 console.log(JSON.stringify({summary:Object.fromEntries(Object.entries(summary).map(([k,v])=>[k,{min:Math.min(...v),median:v.sort((a,b)=>a-b)[v.length>>1]}])),runs:out}))
})().catch(e=>{console.error(e);process.exit(1)})
