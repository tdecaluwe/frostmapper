// Grieger pan profile: loads the full app with synthetic map tiles, waits for
// the Mercator→Grieger contour atlas, then pans into new territory and settles.
// Reports reprojection work, tile construction and main-thread stalls.
// Usage: OL_NODE_MODULES=<dir with ol, proj4, rbush, quickselect> node tests/grieger-pan-profile.cjs
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const ROOT=process.env.FROST_ROOT||path.resolve(__dirname,'..'),NODE=process.env.OL_NODE_MODULES||path.dirname(path.dirname(require.resolve('ol/package.json')));
const PORT=Number(process.env.PORT||8781),RUNS=Number(process.env.RUNS||1);
const rewrite=text=>text.replaceAll('https://esm.sh/ol@10.6.1/','/modules/ol/').replaceAll('https://esm.sh/proj4@2.19.10','/proj4-esm.js').replace('"proj4":"/proj4-esm.js"','"proj4":"/proj4-esm.js","rbush":"/modules/rbush/index.js","quickselect":"/modules/quickselect/index.js"').replace('"lit":"https://esm.sh/lit@3.3.1","lit/":"https://esm.sh/lit@3.3.1/"','"lit":"/modules/lit/index.js","lit/":"/modules/lit/","lit-html":"/modules/lit-html/lit-html.js","lit-html/":"/modules/lit-html/","lit-element/":"/modules/lit-element/","@lit/reactive-element":"/modules/@lit/reactive-element/reactive-element.js","@lit/reactive-element/":"/modules/@lit/reactive-element/"');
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
  // The app's service worker would fetch tiles itself, past page routing.
  const page=await (await browser.newContext({viewport:{width:1920,height:1080},deviceScaleFactor:Number(process.env.DPR||1),serviceWorkers:'block'})).newPage();
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  // Synthetic, deterministic, moderately incompressible tiles so decode and
  // drawImage costs resemble real imagery. Each source zoom has its own hue, so
  // contour bands, and tiles drawn at one homogeneous zoom (a tile grid), are
  // visible in screenshots. Latency is staggered per tile.
  await page.goto(`http://127.0.0.1:${PORT}/src/styles/main.css`);
  const pngs=(await page.evaluate(()=>{const out=[];for(let k=0;k<20;k++){const c=document.createElement('canvas');c.width=c.height=256;const ctx=c.getContext('2d');let s=k*7919+1;const rnd=()=>(s=(s*16807)%2147483647)/2147483647;for(let i=0;i<400;i++){ctx.fillStyle=`hsl(${(k*67+rnd()*20)%360|0},${55+rnd()*30|0}%,${40+rnd()*25|0}%)`;ctx.fillRect(rnd()*256,rnd()*256,4+rnd()*40,4+rnd()*40)}out.push(c.toDataURL().split(',')[1])}return out})).map(b=>Buffer.from(b,'base64'));
  // FAIL_RATE=0.1: a deterministic fraction of tile requests returns 503;
  // with FAIL_ONCE=1 each of those URLs fails only on its first request.
  let requests=0,failedRequests=0,inFlight=0,peakInFlight=0;const failedUrls=new Set(),perSecond=new Map();
  const zoomOf=url=>Number(url.match(/TileMatrix=(\d+)/i)?.[1]??url.match(/\/(\d+)\/\d+\/\d+\.png/)?.[1]??0);
  const tiles=async route=>{const url=route.request().url(),n=[...url].reduce((a,c)=>(a*31+c.charCodeAt(0))>>>0,7);requests++;inFlight++;peakInFlight=Math.max(peakInFlight,inFlight);const second=Math.floor(Date.now()/1000);perSecond.set(second,(perSecond.get(second)||0)+1);try{await new Promise(r=>setTimeout(r,25+n%60));if(((n>>>8)%1000)/1000<Number(process.env.FAIL_RATE||0)&&!(process.env.FAIL_ONCE&&failedUrls.has(url))){failedUrls.add(url);failedRequests++;return route.fulfill({status:503,body:''}).catch(()=>{})}try{await route.fulfill({contentType:'image/png',headers:{'Access-Control-Allow-Origin':'*'},body:pngs[zoomOf(url)%pngs.length]})}catch{}}finally{inFlight--}};
  for(const host of ['tile.opentopomap.org','backup.opentopomap.org','cache.kartverket.no','data.geopf.fr'])await page.route(`https://${host}/**`,tiles);
  await page.route(/^https:\/\/(?!(tile|backup)\.opentopomap\.org|cache\.kartverket\.no|data\.geopf\.fr)/,route=>route.abort());
  await page.addInitScript(()=>{localStorage.setItem('frostmapper.projection','EPSG:3857');localStorage.setItem('frostmapper.rotation','0')});
  await page.goto(`http://127.0.0.1:${PORT}/?${process.env.QS||""}loc=${process.env.LOC||"@-0.6,-90.5,7.00z"}`);
  await page.waitForFunction(()=>window.__frost);
  const frameMode=!!process.env.FRAMES;
  const result=await page.evaluate(async ([frameMode,errorPx,waitComplete])=>{
   const {map,contourReprojection:manager}=window.__frost;
   const [{default:ReprojTile},{default:TileState}]=await Promise.all([import('ol/reproj/Tile.js'),import('ol/TileState.js')]);
   // Triangulation time (built in ReprojTile constructors, outside reproject_): top-level addQuad_ calls.
   // Source tile assembly (old path): decoding and compositing source images.
   const assemblerModule=[...performance.getEntriesByType('resource')].map(e=>e.name).find(n=>/source-assembler\.js/.test(n));if(assemblerModule){const {AssembledZoomTile}=await import(assemblerModule);const render=AssembledZoomTile.prototype.render;AssembledZoomTile.prototype.render=function(...a){const t=performance.now();try{return render.apply(this,a)}finally{stats.assemblies++;stats.assemblyMs+=performance.now()-t}}}
   const {default:Triangulation}=await import('ol/reproj/Triangulation.js');let quadDepth=0;const addQuad=Triangulation.prototype.addQuad_;Triangulation.prototype.addQuad_=function(...a){if(quadDepth++)try{return addQuad.apply(this,a)}finally{quadDepth--};const t=performance.now();try{return addQuad.apply(this,a)}finally{quadDepth--;stats.triangulations++;stats.triangulationMs+=performance.now()-t}};
   const stats={assemblies:0,assemblyMs:0,triangulations:0,triangulationMs:0,reproject:0,reprojectMs:0,getTile:0,getTileMs:0,longTasks:0,longTaskMs:0,maxLongTask:0,frames:[]};
   const reproject=ReprojTile.prototype.reproject_;ReprojTile.prototype.reproject_=function(...a){{const tris=this.triangulation_?.getTriangles()||[],tri=tris.length,src=(this.sourceTiles_||[]).length;let fp=0;for(const {source:[a,b,c]} of tris)fp+=Math.abs((b[0]-a[0])*(c[1]-a[1])-(c[0]-a[0])*(b[1]-a[1]))/2;const bb=this.triangulation_?.calculateSourceExtent();let union=[Infinity,Infinity,-Infinity,-Infinity];for(const {tile} of this.sourceTiles_||[]){const e=this.sourceTileGrid_.getTileCoordExtent(tile.tileCoord);union=[Math.min(union[0],e[0]),Math.min(union[1],e[1]),Math.max(union[2],e[2]),Math.max(union[3],e[3])]}const area=e=>e&&e.every(Number.isFinite)?(e[2]-e[0])*(e[3]-e[1]):NaN,r=this.sourceTileGrid_.getResolution(this.sourceZ_),out=(this.targetTileGrid_.getTileSize(this.wrappedTileCoord_[0])**2)*this.pixelRatio_**2;(window.__warps??=[]).push([tri,src,this.wrappedTileCoord_?.[0],fp/r/r/out,area(bb)/r/r/out,area(union)/r/r/out])}const t=performance.now();try{return reproject.apply(this,a)}finally{stats.reproject++;stats.reprojectMs+=performance.now()-t}};
   const wrapSource=source=>{if(!source||source.__profiled)return;source.__profiled=true;const getTile=source.getTile;source.getTile=function(...a){const t=performance.now();try{return getTile.apply(this,a)}finally{stats.getTile++;stats.getTileMs+=performance.now()-t}}};
   for(const layer of map.getLayers().getArray())wrapSource(layer.getSource?.());
   map.getLayers().on('add',e=>wrapSource(e.element.getSource?.()));
   new PerformanceObserver(list=>{for(const e of list.getEntries()){stats.longTasks++;stats.longTaskMs+=e.duration;stats.maxLongTask=Math.max(stats.maxLongTask,e.duration)}}).observe({type:'longtask',buffered:false});
   const sleep=ms=>new Promise(r=>setTimeout(r,ms));
   // Settled: no reprojection or tile construction for 1.5 s (bounded).
   const settle=async(limit=20000)=>{const start=performance.now();let quiet=0,last=-1;while(performance.now()-start<limit){await sleep(250);for(const l of map.getLayers().getArray())if(l.getSource?.())wrapSource(l.getSource());const now=stats.reproject+stats.getTile;if(now===last){if(++quiet>=6)return true}else quiet=0;last=now}return false};
   // Contour-plan statistics: requests, masks actually computed, their
   // main-thread cost and failures (null → ordinary single-zoom reprojection).
   const plans={requests:0,computed:0,failed:0,ms:0,keys:[]};window.__plans=plans
   {const planner=manager.planner,range=planner.bandRange?.bind(planner);if(range)planner.bandRange=(atlas,key,request)=>{plans.ranges=(plans.ranges||0)+1;(window.__rangeMessages??=new Map()).set(key,{key,...request});return range(atlas,key,request)}}
   {const planner=manager.planner,plan=planner.plan.bind(planner)
    planner.plan=(atlas,key,request,makeChildren)=>{plans.requests++;const cached=planner.peek(atlas,key);if(cached)return cached;const t=performance.now(),result=plan(atlas,key,request,makeChildren);plans.ms+=performance.now()-t;plans.computed++;plans.keys.push(key);if(!result.spans)plans.failed++;(window.__planMessages??=[]).push({key:`${atlas}|${key}`,...request});return result}}
   // ERROR_PX: override OpenLayers' reprojection error threshold (pixels) on every layer source.
   if(errorPx)for(const l of map.getLayers().getArray()){const src=l.getSource?.();if(src&&'reprojectionErrorThreshold_' in src)src.reprojectionErrorThreshold_=errorPx}
   const select=document.querySelector('#projection');select.value='FROST:TRIPTYCHIAL';select.dispatchEvent(new Event('change'));
   const atlasStart=performance.now();
   while(manager.signature!=='FROST:TRIPTYCHIAL'&&performance.now()-atlasStart<120000)await sleep(100);
   // WAIT_ATLAS=complete: also wait for the final atlas stage, so later
   // stages do not redraw every tile during the measured phases.
   if(waitComplete)while([...manager.zoomSupervisor.entries.values()].some(e=>e.targetCode==='FROST:TRIPTYCHIAL'&&e.anticipated&&e.status!=='ready')&&performance.now()-atlasStart<180000)await sleep(100);
   const atlasMs=performance.now()-atlasStart;
   await settle();
   const snapshot=()=>{const {frames,...rest}=stats;return {...rest}};
   const reset=()=>{Object.assign(stats,{assemblies:0,assemblyMs:0,triangulations:0,triangulationMs:0,reproject:0,reprojectMs:0,getTile:0,getTileMs:0,longTasks:0,longTaskMs:0,maxLongTask:0,frames:[]})};
   const phase=async(name,action)=>{reset();const t=performance.now();await action();const pan=performance.now()-t;const frames=stats.frames.slice();const settled=await settle();const all=snapshot();const gaps=frames.slice(1).map((f,i)=>f-frames[i]);gaps.sort((a,b)=>a-b);return {name,actionMs:Math.round(pan),settleMs:Math.round(performance.now()-t-pan),settled,frames:frames.length,p95FrameMs:+(gaps[Math.floor(gaps.length*.95)]||0).toFixed(1),maxFrameMs:+(gaps.at(-1)||0).toFixed(1),...Object.fromEntries(Object.entries(all).map(([k,v])=>[k,typeof v==='number'?+v.toFixed(1):v]))}};
   const view=map.getView(),size=map.getSize();
   const pan=(dx,dy,ms)=>new Promise(resolve=>{const start=performance.now(),c0=view.getCenter().slice(),res=view.getResolution();const step=now=>{const f=Math.min(1,(now-start)/ms);stats.frames.push(now);view.setCenter([c0[0]+dx*size[0]*res*f,c0[1]+dy*size[1]*res*f]);if(f<1)requestAnimationFrame(step);else resolve()};view.setHint(1,1);requestAnimationFrame(step)}).finally(()=>view.setHint(1,-1));
   const planReport=()=>{const {keys,...rest}=plans;rest.ms=+rest.ms.toFixed(1);rest.usPerMask=Math.round(plans.ms*1000/Math.max(1,plans.computed));rest.footprint=keys.filter(k=>k.startsWith('footprint/')).length;rest.source=keys.length-rest.footprint;rest.sourceIgnoringStep=new Set(keys.filter(k=>!k.startsWith('footprint/')).map(k=>k.replace(/\/s-?[\d.]+\|/,'|'))).size;return rest}
   window.__planReport=planReport
   if(frameMode){
    // Timeline of contour-plan and tile-queue pressure while the pan settles.
    window.__timeline=[];const t0=performance.now()
    window.__pan=(...args)=>{const id=setInterval(()=>{const q=map.tileQueue_;window.__timeline.push([Math.round(performance.now()-t0),plans.computed,q.getTilesLoading(),q.getCount()])},250);setTimeout(()=>clearInterval(id),8500);return pan(...args)}
    return {atlasMs:Math.round(atlasMs)}
   }
   const phases=[];
   phases.push(await phase('pan-east-1.5w',()=>pan(1.5,0,2500)));
   phases.push(await phase('pan-south-0.75h',()=>pan(0,-0.75,2000)));
   phases.push(await phase('zoom-in',()=>new Promise(r=>view.animate({zoom:view.getZoom()+1.25,duration:1500},r))));
   phases.push(await phase('pan-west-1w',()=>pan(-1,0,2000)));
   return {atlasMs:Math.round(atlasMs),phases,plans:planReport()};
  },[frameMode,Number(process.env.ERROR_PX||0),process.env.WAIT_ATLAS==='complete']);
  // MASK_BENCH=<reps>: replay every requested mask through a fresh planner on
  // the main thread under the CPU profiler (line-level), and report per-mask
  // work: candidate curves, output spans and time split by function and line.
  if(process.env.MASK_BENCH){
   const reps=Number(process.env.MASK_BENCH)||5,cdp=await page.context().newCDPSession(page)
   await page.evaluate(async()=>{
    const [{ContourPlanner,anchorFor}]=await Promise.all([import('/src/map/reprojection/contour-planner.js?bench')])
    const manager=window.__frost.contourReprojection,data=manager.zoomSupervisor.getAtlas('FROST:TRIPTYCHIAL','EPSG:3857','source')
    window.__bench={planner:()=>{const p=new ContourPlanner();p.register('bench',data);return p},anchorFor,data,messages:[...new Map((window.__planMessages||[]).map(m=>[m.key,m])).values()]}
   })
   // Unprofiled timing first: best of three passes over all masks (fresh cache).
   const unprofiled=await page.evaluate(()=>{const {planner,messages}=window.__bench;let best=Infinity;for(let r=0;r<3;r++){const p=planner(),t=performance.now();for(const m of messages)p.plan('bench',m.key,m);best=Math.min(best,performance.now()-t)}return Math.round(best*1000/messages.length)})
   await cdp.send('Profiler.enable');await cdp.send('Profiler.setSamplingInterval',{interval:50});await cdp.send('Profiler.start')
   const bench=await page.evaluate(reps=>{
    const {planner,messages}=window.__bench;let ms=0,spans=0,candidates=0,empty=0
    for(let r=0;r<reps;r++){const p=planner(),t=performance.now();for(const m of messages){const res=p.plan('bench',m.key,m);if(r===0&&res.spans)spans+=res.spans.length/4}ms+=performance.now()-t}
    const atlas=planner().atlases.get('bench'),[x0,y0,x1,y1]=window.__bench.data.extent
    for(const m of messages){const [l,b,rr,t]=m.extent,c=atlas.query([(l-x0)/(x1-x0),(b-y0)/(y1-y0),(rr-x0)/(x1-x0),(t-y0)/(y1-y0)]).filter(c=>c.step>=m.minimumStep).length;candidates+=c;if(!c)empty++}
    return {masks:messages.length,reps,usPerMask:Math.round(ms*1000/(reps*messages.length)),spansPerMask:Math.round(spans/messages.length),candidatesPerMask:+(candidates/messages.length).toFixed(1),masksWithoutCandidates:empty}
   },reps)
   const {profile}=await cdp.send('Profiler.stop')
   const self=new Map(),lines=new Map();let all=0
   const dt=new Map();for(let i=0;i<profile.samples.length;i++)dt.set(profile.samples[i],(dt.get(profile.samples[i])||0)+(profile.timeDeltas[i]||0)/1000)
   for(const n of profile.nodes){const ms=dt.get(n.id)||0;if(!ms)continue;all+=ms;const f=n.callFrame,file=(f.url||'').replace(/^https?:\/\/[^/]+/,'').replace(/\?.*$/,''),label=`${f.functionName||'(anon)'} ${file.split('/').pop()}:${f.lineNumber+1}`;self.set(label,(self.get(label)||0)+ms)
    const total=(n.positionTicks||[]).reduce((a,t)=>a+t.ticks,0);if(file.endsWith('band-mask.js')||file.endsWith('contour-planner.js'))for(const t of n.positionTicks||[]){const k=`${file.split('/').pop()}:${t.line}`;lines.set(k,(lines.get(k)||0)+ms*t.ticks/total)}}
   const top=(m,k)=>[...m].sort((a,b)=>b[1]-a[1]).slice(0,k).map(([l,v])=>`${v.toFixed(0).padStart(5)} ms ${l}`)
   result.maskBench={unprofiledUsPerMask:unprofiled,...bench,sampledMs:Math.round(all),self:top(self,25),lines:top(lines,20)}
  }
  // REPLAY=1: recompute every requested mask with the committed planner and
  // the working-tree planner on the main thread; compare time and pixels.
  if(process.env.REPLAY)result.replay=await page.evaluate(async env_NO_CUTOFF=>{const process={env_NO_CUTOFF};
   const [{BandMaskPlanner:Old},{BandMaskPlanner:New},{ContourAtlas},{DistortionField},{get},{anchorFor:plannerAnchor}]=await Promise.all([import('/__committed/band-mask.js'),import('/src/map/reprojection/band-mask.js?replay'),import('/src/map/reprojection/contour-atlas-index.js'),import('/src/map/reprojection/distortion.js'),import('ol/proj.js'),import('/src/map/reprojection/contour-planner.js?replay')])
   const manager=window.__frost.contourReprojection,atlasData=manager.zoomSupervisor.getAtlas('FROST:TRIPTYCHIAL','EPSG:3857','source'),atlas=new ContourAtlas(atlasData),field=new DistortionField(get(atlasData.target),get(atlasData.source))
   const atSource=atlasData.coordinateProjection===atlasData.source,distortionAt=p=>atSource?field.atSource(p):field.at(p)
   // The planner's own anchor choice, shared by both planners.
   const anchorFor=(extent,width,height)=>plannerAnchor(distortionAt,extent,width,height,atlasData.steps||1)
   const raster=(spans,w,h)=>{if(!spans)return null;const r=new Int16Array(w*h).fill(-32768);for(const s of spans)r.fill(s.band,s.y*w+s.x,s.y*w+s.x+s.width);return r}
   const old=new Old(),neu=new New(),steps=atlasData.steps||1,out={oldRegionErrors:0,newRegionErrors:0,truthChecked:0,oldWrong:0,newWrong:0,oldWrongNear:0,newWrongNear:0,plans:0,oldMs:0,newMs:0,anchorMs:0,bothFailed:0,oldOnlyFailed:0,newOnlyFailed:0,pixels:0,differing:0,maxBandDelta:0,plansDiffering:0}
   const messages=[...new Map((window.__planMessages||[]).map(m=>[m.key,m])).values()]
   for(const m of messages){
    const valueAt=(x,y)=>distortionAt([m.extent[0]+x/m.width*(m.extent[2]-m.extent[0]),m.extent[3]-y/m.height*(m.extent[3]-m.extent[1])])
    let t=performance.now();const anchor=anchorFor(m.extent,m.width,m.height);out.anchorMs+=performance.now()-t
    t=performance.now();const a=old.plan(atlas,m.extent,m.width,m.height,anchor,{minimumStep:m.minimumStep,valueAt});out.oldMs+=performance.now()-t
    // NO_CUTOFF=1: the new planner plans every contour (no minimum step); compared after clamping.
    t=performance.now();const b=neu.plan(atlas,m.extent,m.width,m.height,anchor,{minimumStep:process.env_NO_CUTOFF?-Infinity:m.minimumStep,valueAt});out.newMs+=performance.now()-t
    out.plans++
    if(!a&&!b){out.bothFailed++;continue}if(!a){out.oldOnlyFailed++;continue}if(!b){out.newOnlyFailed++;continue}
    const ra=raster(a,m.width,m.height),rb=raster(b,m.width,m.height);let diff=0
    if(process.env_NO_CUTOFF){const floor=Math.ceil(m.minimumStep)-1;for(let i=0;i<rb.length;i++){if(rb[i]<floor)rb[i]=floor;if(ra[i]<floor)ra[i]=floor}}
    for(let i=0;i<ra.length;i++)if(ra[i]!==rb[i]){diff++;out.maxBandDelta=Math.max(out.maxBandDelta,Math.abs(ra[i]-rb[i]))}
    out.pixels+=ra.length;out.differing+=diff;if(diff)out.plansDiffering++
    // Against the field itself, sampled every 8 px. "Near" counts samples
    // within 0.2 band of a boundary, where either answer is defensible.
    let checked=0,oldW=0,newW=0;for(let py=4;py<m.height;py+=8)for(let px=4;px<m.width;px+=8){const q=valueAt(px+.5,py+.5);if(!Number.isFinite(q))continue;const floor=Math.ceil(m.minimumStep)-1,clamp=b=>Math.max(floor,b),band=clamp(Math.floor(q*steps)),near=q*steps>=floor+1&&Math.abs(q*steps-Math.round(q*steps))<.2,i=py*m.width+px;if(near){if(clamp(ra[i])!==band)out.oldWrongNear++;if(clamp(rb[i])!==band)out.newWrongNear++;continue}out.truthChecked++;checked++;if(clamp(ra[i])!==band){out.oldWrong++;oldW++}if(clamp(rb[i])!==band){out.newWrong++;newW++}}
    // Bands below the mask's minimum step are clamped (those contours are
    // omitted by design and the zoom is clamped). Region errors: a mask with >5% of samples in the wrong band (boundary jitter is far below that).
    if(checked){if(oldW/checked>.05)out.oldRegionErrors++;if(newW/checked>.05){out.newRegionErrors++;(out.worst??=[]).push([+(newW/checked).toFixed(2),+(oldW/checked).toFixed(2),m.key.split('|')[1]])}}
   }
   // Anchor diagnostics for the worst masks: true band vs mask band at the
   // nine candidate anchor points (clamped like the comparison above).
   out.anchors=[]
   for(const [,,key] of (out.worst||[]).sort((a,b)=>b[0]-a[0]).slice(0,4)){
    const m=messages.find(x=>x.key.includes(`|${key}|`));if(!m)continue
    const valueAt=(x,y)=>distortionAt([m.extent[0]+x/m.width*(m.extent[2]-m.extent[0]),m.extent[3]-y/m.height*(m.extent[3]-m.extent[1])])
    const anchor=anchorFor(m.extent,m.width,m.height),b=neu.plan(atlas,m.extent,m.width,m.height,anchor,{minimumStep:m.minimumStep,valueAt}),rb=raster(b,m.width,m.height),floor=Math.ceil(m.minimumStep)-1
    {const [x0,y0,x1,y1]=atlasData.extent,[l,b2,r,t]=m.extent,norm=[(l-x0)/(x1-x0),(b2-y0)/(y1-y0),(r-x0)/(x1-x0),(t-y0)/(y1-y0)],cands=atlas.query(norm).filter(c=>c.step>=m.minimumStep),screen=(x,y)=>[(x*(x1-x0)+x0-l)/(r-l)*m.width,(t-(y*(y1-y0)+y0))/(t-b2)*m.height]
     const bez=(c,u)=>{const v=1-u;return [v*v*v*c[0]+3*v*v*u*c[2]+3*v*u*u*c[4]+u*u*u*c[6],v*v*v*c[1]+3*v*v*u*c[3]+3*v*u*u*c[5]+u*u*u*c[7]]}
     const near=cands.map(c=>{const pts=[];for(let i=0;i<=200;i++){const [nx,ny]=bez(c.curve,i/200);const [sx,sy]=screen(nx,ny);if(sx>=-20&&sx<=m.width+20&&sy>=-20&&sy<=m.height+20)pts.push([Math.round(sx),Math.round(sy)])}const checks=[];for(let i=1;i<pts.length-1;i+=Math.max(1,Math.floor(pts.length/4))){const [px,py]=pts[i],[ax,ay]=pts[i-1],[bx,by]=pts[i+1],tx=bx-ax,ty=by-ay,len=Math.hypot(tx,ty)||1,nx=ty/len*2,ny=-tx/len*2;if(px<0||py<0||px>m.width||py>m.height)continue;const hi=valueAt(px+nx,py+ny),lo=valueAt(px-nx,py-ny);checks.push(Number.isFinite(hi)&&Number.isFinite(lo)?(hi>lo?'left-high':'right-high'):'nan')}const fieldAt=pts.filter((_,i)=>i%Math.max(1,Math.floor(pts.length/3))===0).map(([x,y])=>{const v=valueAt(x,y);return Number.isFinite(v)?+(v*steps).toFixed(2):null});return {step:c.step,inside:pts.length,first:pts[0],last:pts.at(-1),fieldAt}}).filter(c=>c.inside)
     out.curves=(out.curves||[]);out.curves.push({key,candidates:cands.length,near})}
    out.anchors.push({key,anchor:[anchor.x,anchor.y,+(anchor.value*steps).toFixed(2)],points:[[.5,.5],[.25,.5],[.75,.5],[.5,.25],[.5,.75],[.25,.25],[.75,.25],[.25,.75],[.75,.75]].map(([fx,fy])=>{const x=Math.floor(fx*m.width),y=Math.floor(fy*m.height),q=valueAt(x+.5,y+.5);return [fx,fy,Number.isFinite(q)?+(q*steps).toFixed(2):null,Math.max(floor,rb[y*m.width+x])]})})
   }
   out.worst=(out.worst||[]).sort((a,b)=>b[0]-a[0]).slice(0,8)
   // Footprint band ranges: geometric (bandRange) vs a full raster mask without cut-off.
   if(neu.bandRange){const r={footprints:0,equal:0,wider:0,narrower:0,maxWidening:0,geometricUs:0,rasterUs:0};for(const m of (window.__rangeMessages||new Map()).values()){const anchor=anchorFor(m.extent,m.width,m.height);if(!anchor)continue;let t=performance.now();const g=neu.bandRange(atlas,m.extent,m.width,m.height,anchor,{});r.geometricUs+=performance.now()-t;t=performance.now();const p=neu.planPacked(atlas,m.extent,m.width,m.height,anchor,{});r.rasterUs+=performance.now()-t;if(!g||!p)continue;let lo=Infinity,hi=-Infinity;for(let i=3;i<p.length;i+=4){lo=Math.min(lo,p[i]);hi=Math.max(hi,p[i])}r.footprints++;if(g[0]===lo&&g[1]===hi)r.equal++;else if(g[0]<=lo&&g[1]>=hi){r.wider++;r.maxWidening=Math.max(r.maxWidening,lo-g[0],g[1]-hi)}else r.narrower++}r.geometricUs=Math.round(r.geometricUs*1000/Math.max(1,r.footprints));r.rasterUs=Math.round(r.rasterUs*1000/Math.max(1,r.footprints));out.ranges=r}
   for(const k of ['oldMs','newMs','anchorMs'])out[k]=+out[k].toFixed(1)
   out.oldUsPerPlan=Math.round(out.oldMs*1000/out.plans);out.newUsPerPlan=Math.round(out.newMs*1000/out.plans);out.anchorUsPerPlan=Math.round(out.anchorMs*1000/out.plans);out.differingFraction=+(out.differing/out.pixels).toExponential(2)
   return out
  },!!process.env.NO_CUTOFF);
  // FRAMES=<prefix>: pan east once and capture the screen while it settles.
  if(frameMode){
   // PROFILE=1: sample the main thread (CDP) from the start of the pan until
   // the last frame, then aggregate self and inclusive time per function.
   const cdp=process.env.PROFILE?await page.context().newCDPSession(page):null
   if(cdp){await cdp.send('Profiler.enable');await cdp.send('Profiler.setSamplingInterval',{interval:200});await cdp.send('Profiler.start')}
   const started=Date.now();page.evaluate(()=>window.__pan(1.5,0,2500));
   for(const at of [1500,2500,3200,4000,5500,8000]){await new Promise(r=>setTimeout(r,Math.max(0,started+at-Date.now())));await page.screenshot({path:`${process.env.FRAMES}-${run}-${at}ms.png`})}
   if(cdp){
    const {profile}=await cdp.send('Profiler.stop'),byId=new Map(profile.nodes.map(n=>[n.id,n])),parent=new Map()
    for(const n of profile.nodes)for(const c of n.children||[])parent.set(c,n.id)
    const dt=new Map();for(let i=0;i<profile.samples.length;i++)dt.set(profile.samples[i],(dt.get(profile.samples[i])||0)+(profile.timeDeltas[i]||0)/1000)
    const label=n=>{const f=n.callFrame,file=(f.url||'').replace(/^https?:\/\/[^/]+/,'').replace(/\?.*$/,'');return `${f.functionName||'(anonymous)'} ${file}:${f.lineNumber+1}`}
    const self=new Map(),total=new Map();let all=0
    for(const [id,ms] of dt){const n=byId.get(id);all+=ms;self.set(label(n),(self.get(label(n))||0)+ms);const seen=new Set();for(let cur=id;cur!==undefined;cur=parent.get(cur)){const l=label(byId.get(cur));if(seen.has(l))continue;seen.add(l);total.set(l,(total.get(l)||0)+ms)}}
    const top=(m,k)=>[...m].sort((a,b)=>b[1]-a[1]).slice(0,k).map(([l,ms])=>`${ms.toFixed(0).padStart(6)} ms  ${l}`)
    const warps=await page.evaluate(()=>window.__warps||[]),q=(arr,f)=>{const v=arr.slice().sort((a,b)=>a-b);return v[Math.min(v.length-1,Math.floor(v.length*f))]};result.warps={count:warps.length,triangles:{p50:q(warps.map(w=>w[0]),.5),p90:q(warps.map(w=>w[0]),.9),max:Math.max(...warps.map(w=>w[0])),total:warps.reduce((a,w)=>a+w[0],0)},sources:{p50:q(warps.map(w=>w[1]),.5),p90:q(warps.map(w=>w[1]),.9),max:Math.max(...warps.map(w=>w[1]))},
    // Areas in stitch pixels relative to the output tile's pixels.
    footprintVsOutput:{p50:+q(warps.map(w=>w[3]).filter(Number.isFinite),.5).toFixed(2),p90:+q(warps.map(w=>w[3]).filter(Number.isFinite),.9).toFixed(2)},bboxVsOutput:{p50:+q(warps.map(w=>w[4]).filter(Number.isFinite),.5).toFixed(2),p90:+q(warps.map(w=>w[4]).filter(Number.isFinite),.9).toFixed(2)},stitchVsOutput:{p50:+q(warps.map(w=>w[5]).filter(Number.isFinite),.5).toFixed(2),p90:+q(warps.map(w=>w[5]).filter(Number.isFinite),.9).toFixed(2)}};
    result.profile={sampledMs:Math.round(all),self:top(self,40),inclusive:top(total,60)}
   }
   await new Promise(r=>setTimeout(r,600));result.timeline=await page.evaluate(()=>window.__timeline.map(r=>r.join(' ')));result.plans=await page.evaluate(()=>window.__planReport())
  }
  if(process.env.SCREENSHOT)await page.screenshot({path:`${process.env.SCREENSHOT}-${run}.png`});
  console.log(JSON.stringify({run,requests,failedRequests,peakInFlight,peakPerSecond:Math.max(0,...perSecond.values()),busiestSeconds:[...perSecond.values()].sort((a,b)=>b-a).slice(0,8),errors:errors.slice(0,5),...result},null,1));
  await page.context().close();
 }}finally{await browser.close();await new Promise(r=>server.close(r))}
})().catch(e=>{console.error(e);server.close();process.exitCode=1});
