// Grieger pan profile: loads the full app with synthetic map tiles, waits for
// the Mercator→Grieger contour atlas, then pans into new territory and settles.
// Reports reprojection work, tile construction and main-thread stalls.
// Usage: OL_NODE_MODULES=<dir with ol, proj4, rbush, quickselect> node tests/grieger-pan-profile.cjs
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const ROOT=process.env.FROST_ROOT||path.resolve(__dirname,'..'),NODE=process.env.OL_NODE_MODULES||path.dirname(path.dirname(require.resolve('ol/package.json')));
const PORT=Number(process.env.PORT||8781),RUNS=Number(process.env.RUNS||1);
const rewrite=text=>text.replaceAll('https://esm.sh/ol@10.6.1/','/modules/ol/').replaceAll('https://esm.sh/proj4@2.19.10','/proj4-esm.js').replace('"proj4":"/proj4-esm.js"','"proj4":"/proj4-esm.js","rbush":"/modules/rbush/index.js","quickselect":"/modules/quickselect/index.js"');
const server=http.createServer((req,res)=>{
 const rel=new URL(req.url,'http://localhost').pathname;
 if(rel==='/__committed/band-mask.js'){res.setHeader('Content-Type','application/javascript');return res.end(require('node:child_process').execFileSync('git',['show',(process.env.COMPARE_REV||'HEAD')+':src/map/reprojection/band-mask.js'],{cwd:path.resolve(__dirname,'..')}))}
 if(rel==='/proj4-esm.js'){res.setHeader('Content-Type','application/javascript');return res.end("import '/modules/proj4/dist/proj4.js';export default globalThis.proj4;")}
 const file=rel.startsWith('/modules/')?path.join(NODE,rel.slice(9)):path.join(ROOT,rel==='/'?'index.html':rel);
 try{
  let body=fs.readFileSync(file);
  if(/\.(js|html)$/.test(file))body=Buffer.from(rewrite(body.toString()));
  if(rel==='/src/app.js')body=Buffer.concat([body,Buffer.from('\nwindow.__frost={map,contourReprojection,baseSource}\n')]);
  res.setHeader('Content-Type',file.endsWith('.js')?'application/javascript':file.endsWith('.html')?'text/html':file.endsWith('.css')?'text/css':'application/json');res.end(body)
 }catch{res.statusCode=404;res.end()}
});
(async()=>{
 await new Promise(r=>server.listen(PORT,'127.0.0.1',r));
 const browser=await chromium.launch({headless:true,args:['--no-sandbox']});
 try{for(let run=0;run<RUNS;run++){
  const page=await browser.newPage({viewport:{width:1920,height:1080},deviceScaleFactor:1});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  // Synthetic, deterministic, moderately incompressible tiles so decode and
  // drawImage costs resemble real imagery. Each source zoom has its own hue, so
  // contour bands, and tiles drawn at one homogeneous zoom (a tile grid), are
  // visible in screenshots. Latency is staggered per tile.
  await page.goto(`http://127.0.0.1:${PORT}/src/styles/main.css`);
  const pngs=(await page.evaluate(()=>{const out=[];for(let k=0;k<20;k++){const c=document.createElement('canvas');c.width=c.height=256;const ctx=c.getContext('2d');let s=k*7919+1;const rnd=()=>(s=(s*16807)%2147483647)/2147483647;for(let i=0;i<400;i++){ctx.fillStyle=`hsl(${(k*67+rnd()*20)%360|0},${55+rnd()*30|0}%,${40+rnd()*25|0}%)`;ctx.fillRect(rnd()*256,rnd()*256,4+rnd()*40,4+rnd()*40)}out.push(c.toDataURL().split(',')[1])}return out})).map(b=>Buffer.from(b,'base64'));
  let requests=0;
  const zoomOf=url=>Number(url.match(/TileMatrix=(\d+)/i)?.[1]??url.match(/\/(\d+)\/\d+\/\d+\.png/)?.[1]??0);
  const tiles=async route=>{const url=route.request().url(),n=[...url].reduce((a,c)=>(a*31+c.charCodeAt(0))>>>0,7);requests++;await new Promise(r=>setTimeout(r,25+n%60));try{await route.fulfill({contentType:'image/png',headers:{'Access-Control-Allow-Origin':'*'},body:pngs[zoomOf(url)%pngs.length]})}catch{}};
  for(const host of ['tile.opentopomap.org','backup.opentopomap.org','cache.kartverket.no','data.geopf.fr'])await page.route(`https://${host}/**`,tiles);
  await page.route(/^https:\/\/(?!(tile|backup)\.opentopomap\.org|cache\.kartverket\.no|data\.geopf\.fr)/,route=>route.abort());
  await page.addInitScript(()=>{localStorage.setItem('frostmapper.projection','EPSG:3857');localStorage.setItem('frostmapper.rotation','0')});
  await page.goto(`http://127.0.0.1:${PORT}/?loc=${process.env.LOC||"@-0.6,-90.5,7.00z"}`);
  await page.waitForFunction(()=>window.__frost);
  const frameMode=!!process.env.FRAMES;
  const result=await page.evaluate(async frameMode=>{
   const {map,contourReprojection:manager}=window.__frost;
   const [{default:ReprojTile},{default:TileState}]=await Promise.all([import('ol/reproj/Tile.js'),import('ol/TileState.js')]);
   const stats={reproject:0,reprojectMs:0,getTile:0,getTileMs:0,longTasks:0,longTaskMs:0,maxLongTask:0,frames:[]};
   const reproject=ReprojTile.prototype.reproject_;ReprojTile.prototype.reproject_=function(...a){const t=performance.now();try{return reproject.apply(this,a)}finally{stats.reproject++;stats.reprojectMs+=performance.now()-t}};
   const wrapSource=source=>{if(!source||source.__profiled)return;source.__profiled=true;const getTile=source.getTile;source.getTile=function(...a){const t=performance.now();try{return getTile.apply(this,a)}finally{stats.getTile++;stats.getTileMs+=performance.now()-t}}};
   for(const layer of map.getLayers().getArray())wrapSource(layer.getSource?.());
   map.getLayers().on('add',e=>wrapSource(e.element.getSource?.()));
   new PerformanceObserver(list=>{for(const e of list.getEntries()){stats.longTasks++;stats.longTaskMs+=e.duration;stats.maxLongTask=Math.max(stats.maxLongTask,e.duration)}}).observe({type:'longtask',buffered:false});
   const sleep=ms=>new Promise(r=>setTimeout(r,ms));
   // Settled: no reprojection or tile construction for 1.5 s (bounded).
   const settle=async(limit=20000)=>{const start=performance.now();let quiet=0,last=-1;while(performance.now()-start<limit){await sleep(250);for(const l of map.getLayers().getArray())if(l.getSource?.())wrapSource(l.getSource());const now=stats.reproject+stats.getTile;if(now===last){if(++quiet>=6)return true}else quiet=0;last=now}return false};
   // Contour-plan statistics: worker message types, root plan latency and
   // outcome (complete, or failed → ordinary single-zoom reprojection).
   const plans={posted:0,split:0,chunk:0,complete:0,failed:0,rootDone:0,rootFailed:0,latency:[],failedKeys:[]};window.__plans=plans
   {const w=manager.planWorker,posted=new Map(),post=w.worker.postMessage.bind(w.worker),receive=w.receive.bind(w),finish=w.finish.bind(w)
    w.worker.postMessage=(m,...r)=>{if(m.type==='plan'){plans.posted++;(plans.keys??=[]).push(m.key);(window.__planMessages??=[]).push(m);if(!posted.has(m.key))posted.set(m.key,performance.now())}return post(m,...r)}
    w.receive=m=>{if(m.type in plans)plans[m.type]++;if(m.type==='complete')(plans.completedAt??=[]).push(performance.now());return receive(m)}
    w.finish=(key,spans,complete)=>{if(w.pending.has(key)){const t=posted.get(key);if(t!==undefined)plans.latency.push(performance.now()-t);posted.delete(key);if(complete)plans.rootDone++;else{plans.rootFailed++;if(plans.failedKeys.length<8)plans.failedKeys.push(key)}}return finish(key,spans,complete)}}
   const select=document.querySelector('#projection');select.value='FROST:TRIPTYCHIAL';select.dispatchEvent(new Event('change'));
   const atlasStart=performance.now();
   while(manager.signature!=='FROST:TRIPTYCHIAL'&&performance.now()-atlasStart<120000)await sleep(100);
   const atlasMs=performance.now()-atlasStart;
   await manager.planWorker.whenIdle();await settle();
   const snapshot=()=>{const {frames,...rest}=stats;return {...rest}};
   const reset=()=>{Object.assign(stats,{reproject:0,reprojectMs:0,getTile:0,getTileMs:0,longTasks:0,longTaskMs:0,maxLongTask:0,frames:[]})};
   const phase=async(name,action)=>{reset();const t=performance.now();await action();const pan=performance.now()-t;const frames=stats.frames.slice();const settled=await settle();const all=snapshot();const gaps=frames.slice(1).map((f,i)=>f-frames[i]);gaps.sort((a,b)=>a-b);return {name,actionMs:Math.round(pan),settleMs:Math.round(performance.now()-t-pan),settled,frames:frames.length,p95FrameMs:+(gaps[Math.floor(gaps.length*.95)]||0).toFixed(1),maxFrameMs:+(gaps.at(-1)||0).toFixed(1),...Object.fromEntries(Object.entries(all).map(([k,v])=>[k,typeof v==='number'?+v.toFixed(1):v]))}};
   const view=map.getView(),size=map.getSize();
   const pan=(dx,dy,ms)=>new Promise(resolve=>{const start=performance.now(),c0=view.getCenter().slice(),res=view.getResolution();const step=now=>{const f=Math.min(1,(now-start)/ms);stats.frames.push(now);view.setCenter([c0[0]+dx*size[0]*res*f,c0[1]+dy*size[1]*res*f]);if(f<1)requestAnimationFrame(step);else resolve()};view.setHint(1,1);requestAnimationFrame(step)}).finally(()=>view.setHint(1,-1));
   const planReport=()=>{const l=plans.latency.slice().sort((a,b)=>a-b),q=f=>Math.round(l[Math.floor(l.length*f)]||0);const {latency,failedKeys,completedAt=[],keys=[],...rest}=plans;const roots=keys.filter(k=>!k.includes('/split-'));rest.footprint=roots.filter(k=>k.includes('|footprint/')).length;rest.source=roots.length-rest.footprint;rest.sourceIgnoringStep=new Set(roots.filter(k=>!k.includes('|footprint/')).map(k=>k.replace(/\/s-?[\d.]+\|/,'|'))).size;rest.footprintIgnoringStep=new Set(roots.filter(k=>k.includes('|footprint/')).map(k=>k.replace(/footprint\/(\d+)\//,(m,z)=>`footprint/${Math.floor(z/4)}/`).replace(/\/s-?[\d.]+\//,'/'))).size;rest.sampleKeys=roots.slice(0,3);let peak=0;for(let i=0,j=0;i<completedAt.length;i++){while(completedAt[i]-completedAt[j]>1000)j++;peak=Math.max(peak,i-j+1)}rest.peakPlansPerSecond=peak;return {...rest,latencyP50:q(.5),latencyP90:q(.9),latencyMax:Math.round(l.at(-1)||0),failedKeys}}
   window.__planReport=planReport
   if(frameMode){
    // Timeline of contour-plan and tile-queue pressure while the pan settles.
    window.__timeline=[];const t0=performance.now()
    window.__pan=(...args)=>{const id=setInterval(()=>{const q=map.tileQueue_,w=manager.planWorker;window.__timeline.push([Math.round(performance.now()-t0),w.pending.size,w.jobs.size,q.getTilesLoading(),q.getCount(),manager.rebuilds?.jobs.size??-1])},250);setTimeout(()=>clearInterval(id),8500);return pan(...args)}
    return {atlasMs:Math.round(atlasMs)}
   }
   const phases=[];
   phases.push(await phase('pan-east-1.5w',()=>pan(1.5,0,2500)));
   phases.push(await phase('pan-south-0.75h',()=>pan(0,-0.75,2000)));
   phases.push(await phase('zoom-in',()=>new Promise(r=>view.animate({zoom:view.getZoom()+1.25,duration:1500},r))));
   phases.push(await phase('pan-west-1w',()=>pan(-1,0,2000)));
   return {atlasMs:Math.round(atlasMs),phases,plans:planReport()};
  },frameMode);
  // REPLAY=1: recompute every requested mask with the committed planner and
  // the working-tree planner on the main thread; compare time and pixels.
  if(process.env.REPLAY)result.replay=await page.evaluate(async()=>{
   const [{BandMaskPlanner:Old},{BandMaskPlanner:New},{ContourAtlas},{DistortionField},{get}]=await Promise.all([import('/__committed/band-mask.js'),import('/src/map/reprojection/band-mask.js?replay'),import('/src/map/reprojection/contour-atlas-index.js'),import('/src/map/reprojection/distortion.js'),import('ol/proj.js')])
   const manager=window.__frost.contourReprojection,atlasData=manager.zoomSupervisor.getAtlas('FROST:TRIPTYCHIAL','EPSG:3857','source'),atlas=new ContourAtlas(atlasData),field=new DistortionField(get(atlasData.target),get(atlasData.source))
   const atSource=atlasData.coordinateProjection===atlasData.source,distortionAt=p=>atSource?field.atSource(p):field.at(p)
   const anchorFor=(extent,width,height)=>{for(const [fx,fy] of [[.5,.5],[.25,.5],[.75,.5],[.5,.25],[.5,.75],[.25,.25],[.75,.25],[.25,.75],[.75,.75]]){const v=distortionAt([extent[0]+fx*(extent[2]-extent[0]),extent[3]-fy*(extent[3]-extent[1])]);if(Number.isFinite(v))return {value:v,x:fx*width,y:fy*height}}return null}
   const raster=(spans,w,h)=>{if(!spans)return null;const r=new Int16Array(w*h).fill(-32768);for(const s of spans)r.fill(s.band,s.y*w+s.x,s.y*w+s.x+s.width);return r}
   const old=new Old(),neu=new New(),steps=atlasData.steps||1,out={truthChecked:0,oldWrong:0,newWrong:0,oldWrongNear:0,newWrongNear:0,plans:0,oldMs:0,newMs:0,anchorMs:0,bothFailed:0,oldOnlyFailed:0,newOnlyFailed:0,pixels:0,differing:0,maxBandDelta:0,plansDiffering:0}
   const messages=[...new Map((window.__planMessages||[]).map(m=>[m.key,m])).values()]
   for(const m of messages){
    const valueAt=(x,y)=>distortionAt([m.extent[0]+x/m.width*(m.extent[2]-m.extent[0]),m.extent[3]-y/m.height*(m.extent[3]-m.extent[1])])
    let t=performance.now();const anchor=anchorFor(m.extent,m.width,m.height);out.anchorMs+=performance.now()-t
    t=performance.now();const a=old.plan(atlas,m.extent,m.width,m.height,anchor,{minimumStep:m.minimumStep,valueAt});out.oldMs+=performance.now()-t
    t=performance.now();const b=neu.plan(atlas,m.extent,m.width,m.height,anchor,{minimumStep:m.minimumStep,valueAt});out.newMs+=performance.now()-t
    out.plans++
    if(!a&&!b){out.bothFailed++;continue}if(!a){out.oldOnlyFailed++;continue}if(!b){out.newOnlyFailed++;continue}
    const ra=raster(a,m.width,m.height),rb=raster(b,m.width,m.height);let diff=0
    for(let i=0;i<ra.length;i++)if(ra[i]!==rb[i]){diff++;out.maxBandDelta=Math.max(out.maxBandDelta,Math.abs(ra[i]-rb[i]))}
    out.pixels+=ra.length;out.differing+=diff;if(diff)out.plansDiffering++
    // Against the field itself, sampled every 8 px. "Near" counts samples
    // within 0.2 band of a boundary, where either answer is defensible.
    for(let py=4;py<m.height;py+=8)for(let px=4;px<m.width;px+=8){const q=valueAt(px+.5,py+.5);if(!Number.isFinite(q))continue;const band=Math.floor(q*steps),near=Math.abs(q*steps-Math.round(q*steps))<.2,i=py*m.width+px;if(near){if(ra[i]!==band)out.oldWrongNear++;if(rb[i]!==band)out.newWrongNear++;continue}out.truthChecked++;if(ra[i]!==band)out.oldWrong++;if(rb[i]!==band)out.newWrong++}
   }
   for(const k of ['oldMs','newMs','anchorMs'])out[k]=+out[k].toFixed(1)
   out.oldUsPerPlan=Math.round(out.oldMs*1000/out.plans);out.newUsPerPlan=Math.round(out.newMs*1000/out.plans);out.anchorUsPerPlan=Math.round(out.anchorMs*1000/out.plans);out.differingFraction=+(out.differing/out.pixels).toExponential(2)
   return out
  });
  // FRAMES=<prefix>: pan east once and capture the screen while it settles.
  if(frameMode){
   const started=Date.now();page.evaluate(()=>window.__pan(1.5,0,2500));
   for(const at of [1500,2500,3200,4000,5500,8000]){await new Promise(r=>setTimeout(r,Math.max(0,started+at-Date.now())));await page.screenshot({path:`${process.env.FRAMES}-${run}-${at}ms.png`})}
   await new Promise(r=>setTimeout(r,600));result.timeline=await page.evaluate(()=>window.__timeline.map(r=>r.join(' ')));result.plans=await page.evaluate(()=>window.__planReport())
  }
  if(process.env.SCREENSHOT)await page.screenshot({path:`${process.env.SCREENSHOT}-${run}.png`});
  console.log(JSON.stringify({run,requests,errors:errors.slice(0,5),...result},null,1));
  await page.close();
 }}finally{await browser.close();await new Promise(r=>server.close(r))}
})().catch(e=>{console.error(e);server.close();process.exitCode=1});
