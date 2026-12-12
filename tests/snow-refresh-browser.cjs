// Deterministic refresh races and actual OL reprojection; no archive downloads.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const ROOT=path.resolve(__dirname,'..'),NODE=process.env.OL_NODE_MODULES||path.dirname(path.dirname(require.resolve('ol/package.json')));
const html='<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}#map{width:390px;height:844px}</style><div id="map"></div><script type="importmap">{"imports":{"ol/":"/modules/ol/","proj4":"/proj4-esm.js","rbush":"/modules/rbush/index.js","quickselect":"/modules/quickselect/index.js"}}</script>';
const server=http.createServer((req,res)=>{const rel=new URL(req.url,'http://localhost').pathname;
 if(rel==='/'){res.setHeader('Content-Type','text/html');return res.end(html)}
 if(rel==='/proj4-esm.js'){res.setHeader('Content-Type','application/javascript');return res.end("import '/modules/proj4/dist/proj4.js';export default globalThis.proj4;")}
 const file=rel.startsWith('/modules/')?path.join(NODE,rel.slice(9)):path.join(ROOT,rel);
 try{res.setHeader('Content-Type',file.endsWith('.js')?'application/javascript':'text/plain');res.end(fs.readFileSync(file))}catch{res.statusCode=404;res.end()}
});
(async()=>{await new Promise(r=>server.listen(8770,'127.0.0.1',r));const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',headless:true,args:['--no-sandbox']});try{
 const page=await browser.newPage({viewport:{width:390,height:844},deviceScaleFactor:1}),errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto('http://127.0.0.1:8770/');
 await page.evaluate(async()=>{
  const [{SnowSeasonRasterSource},{default:Map},{default:View},{default:TileLayer},{default:proj4},{register},{get,transform}]=await Promise.all([import('/src/map/snow-season/raster-source.js'),import('ol/Map.js'),import('ol/View.js'),import('ol/layer/Tile.js'),import('proj4'),import('ol/proj/proj4.js'),import('ol/proj.js')]);
  proj4.defs('EPSG:32633','+proj=utm +zone=33 +datum=WGS84 +units=m +no_defs');register(proj4);
  window.modules={SnowSeasonRasterSource,Map,View,TileLayer,get,transform};
  // Chunk 0/0's display data changed (at 0 cm, season length), at every zoom.
  window.changeChunk=(target=source)=>target.displayChanged([0,1,2,3,4].map(z=>`0/length/${z}/0/0`));window.jobs=[];
  window.source=new SnowSeasonRasterSource(data=>new Promise(resolve=>jobs.push({data,resolve})));
  window.tile=source.getTile(4,0,0,1,get('EPSG:32633'));tile.load();window.initialKey=source.getKey();
  changeChunk();
  window.pixels=color=>{const p=new Uint8ClampedArray(111*111*4);for(let i=0;i<p.length;i+=4)p.set([...color,255],i);return p};
 });
 await page.waitForTimeout(600);
 assert.equal(await page.evaluate(()=>source.getKey()),await page.evaluate(()=>initialKey));
 await page.evaluate(()=>jobs[0].resolve(pixels([30,60,90])));await page.waitForFunction(()=>tile.getState()===2);
 await page.waitForFunction(()=>jobs.length===2);
 const before=await page.evaluate(()=>({key:source.getKey(),state:tile.getState(),pixel:Array.from(tile.getImage().getContext('2d').getImageData(0,0,1,1).data)}));
 assert.equal(before.state,2);assert.deepEqual(before.pixel,[30,60,90,255]);assert.equal(before.key,await page.evaluate(()=>initialKey));
 await page.evaluate(()=>{changeChunk();changeChunk();changeChunk()});await page.waitForTimeout(400);assert.equal(await page.evaluate(()=>jobs.length),2);
 await page.evaluate(()=>jobs[1].resolve(pixels([60,90,120])));await page.waitForFunction(()=>tile.imageRevision===2);assert.equal(await page.evaluate(()=>source.getKey()),await page.evaluate(()=>initialKey));
 assert.equal(await page.evaluate(()=>tile.getState()),2);await page.waitForFunction(()=>jobs.length===3);
 await page.evaluate(()=>{source.setActive(false);jobs[2].resolve(pixels([90,120,150]))});await page.waitForTimeout(100);
 const hiddenCalls=await page.evaluate(()=>jobs.length);await page.evaluate(()=>changeChunk());await page.waitForTimeout(400);assert.equal(await page.evaluate(()=>jobs.length),hiddenCalls);
 await page.evaluate(()=>{source.dispose();const {SnowSeasonRasterSource,Map,View,TileLayer,get,transform}=modules;window.held=[];window.hold=false;window.color=[30,60,90];window.frames=[];
  window.source=new SnowSeasonRasterSource(data=>hold?new Promise(resolve=>held.push(resolve)):Promise.resolve(pixels(color)));
  window.map=new Map({target:'map',layers:[new TileLayer({source,preload:0})],view:new View({projection:'EPSG:3857',center:transform([-24500,7949500],'EPSG:32633','EPSG:3857'),resolution:100})});
  source.on(['season-pixels','reprojection-pixels'],()=>map.render());
  map.on('movestart',()=>source.setMoving(true));
  map.on('moveend',()=>{source.setMoving(false);map.render()});
  window.reprojectionCreations=0;window.refreshCalls=0;window.refreshCallsInFrame=0;window.inFrame=false;
  const renderer=map.renderer_,draw=renderer.renderFrame.bind(renderer);renderer.renderFrame=(...args)=>{inFrame=true;try{return draw(...args)}finally{inFrame=false}};
  const getTile=source.getTile.bind(source);
  source.getTile=(...args)=>{reprojectionCreations++;const tile=getTile(...args);
   if(tile.reproject_){
    if(Object.hasOwn(tile,'getImage')||Object.hasOwn(tile,'reproject_'))throw Error('Production tile methods must live on the class');
    const reproject=tile.reproject_.bind(tile);tile.reproject_=()=>{refreshCalls++;if(inFrame)refreshCallsInFrame++;return reproject()};
   }return tile};
  window.sample=()=>{const c=document.querySelector('#map canvas');return c?Array.from(c.getContext('2d').getImageData(c.width/2,c.height/2,1,1).data):[0,0,0,0]};
 });
 await page.waitForFunction(()=>sample()[3]===255);
 await page.evaluate(()=>map.getView().setResolution(400));
 await page.waitForFunction(()=>sample()[3]===255&&!source.moving);
 await page.evaluate(()=>map.getView().setResolution(100));
 await page.waitForFunction(()=>sample()[3]===255&&!source.moving);
 const initial=await page.evaluate(()=>sample());
 const warmed=await page.evaluate(()=>({key:source.getKey(),tiles:reprojectionCreations}));
 await page.evaluate(()=>{window.monitor=setInterval(()=>frames.push(sample()),16);hold=true;changeChunk()});
 await page.waitForFunction(()=>held.length>0);await page.waitForTimeout(350);
 assert.deepEqual(await page.evaluate(()=>sample()),initial);
 await page.evaluate(()=>{source.setMoving(true);hold=false;color=[90,120,150];held.splice(0).forEach(resolve=>resolve(pixels(color)))});
 await page.waitForTimeout(400);
 assert.deepEqual(await page.evaluate(()=>sample()),initial,'an in-flight refresh leaves the projected image stable during interaction');
 await page.evaluate(()=>{source.setMoving(false);map.render()});
 await page.waitForFunction(()=>sample()[0]===90);
 assert.deepEqual(await page.evaluate(()=>({key:source.getKey(),tiles:reprojectionCreations})),warmed,'refresh reuses the projected tile cache');
 await page.evaluate(()=>new Promise(resolve=>map.getView().animate({resolution:400,duration:250},resolve)));
 await page.waitForFunction(()=>sample()[0]===90&&!source.moving);
 await page.evaluate(()=>new Promise(resolve=>map.getView().animate({resolution:100,duration:250},resolve)));
 await page.waitForFunction(()=>sample()[0]===90&&!source.moving);
 assert.equal(await page.evaluate(()=>refreshCallsInFrame),0,'reprojection stays outside map draw frames');
 assert.ok(await page.evaluate(()=>refreshCalls)>0);
 const result=await page.evaluate(()=>{clearInterval(monitor);return{frames:frames.length,blankFrames:frames.filter(p=>p[3]===0).length,last:sample(),refreshRequests:jobs.length}});
 const coverage=await page.evaluate(async()=>{
  const {SnowSeasonRasterSource,get}=modules
  const requests=[]
  const source=new SnowSeasonRasterSource(data=>new Promise(resolve=>requests.push({data,resolve})))
  const tiles=[4,3,2,1,0].map(z=>source.getTile(z,0,0,1,get('EPSG:32633')))
  const wait=(predicate)=>new Promise(resolve=>{const timer=setInterval(()=>{if(predicate()){clearInterval(timer);resolve()}},10)})
  const alpha=()=>tiles.map(tile=>tile.getImage().getContext('2d').getImageData(0,0,1,1).data[3])
  let commits=0;source.on('season-pixels',()=>commits++)
  for(const tile of tiles)tile.load()
  for(const request of requests.splice(0))request.resolve(new Uint8ClampedArray(111*111*4))
  await wait(()=>tiles.every(tile=>tile.getState()===2))
  changeChunk(source)
  await wait(()=>requests.length===5)
  const slow=requests.pop()
  for(const request of requests.splice(0))request.resolve(pixels([30,60,90]))
  await new Promise(resolve=>setTimeout(resolve,25))
  const before=alpha(),count=commits
  slow.resolve(pixels([30,60,90]))
  await wait(()=>commits>count)
  const after=alpha();source.dispose();return {before,after,commits:commits-count}
 });
 assert.deepEqual(coverage,{before:[0,0,0,0,0],after:[255,255,255,255,255],commits:1});
 const lifecycle=await page.evaluate(async()=>{
  const {SnowSeasonRasterSource,get,transform}=modules
  const source=new SnowSeasonRasterSource(()=>Promise.resolve(pixels([10,20,30])))
  const projection=get('EPSG:3857'),grid=source.getTileGridForProjection(projection)
  const coord=grid.getTileCoordForCoordAndResolution(transform([120500,6908500],'EPSG:32633',projection),100)
  const tile=source.getTile(...coord,1,projection);tile.load()
  await new Promise(resolve=>{if(tile.getState()===2)resolve();else tile.addEventListener('change',()=>{if(tile.getState()===2)resolve()})})
  const old=tile.getImage(),dependency=tile.dependencies[0].tile
  dependency.changed();await tile.prepareRefresh();const pending=tile.canvas_
  const staged=tile.getImage()===old&&pending!==old
  tile.release();const version=tile.sourceVersion;dependency.changed()
  const result={staged,canvasesReleased:old.width<=1&&pending.width<=1,listenerRemoved:tile.sourceVersion===version,queueRemoved:!source.reprojectionRefreshQueue.jobs.has(tile)}
  source.dispose();return result
 });
 assert.deepEqual(lifecycle,{staged:true,canvasesReleased:true,listenerRemoved:true,queueRemoved:true});
 const fallbackRequests=[];
 const png=Buffer.from(await page.evaluate(()=>{const c=document.createElement('canvas');c.width=c.height=1;return c.toDataURL().split(',')[1]}),'base64');
 const tiles=async route=>{const host=new URL(route.request().url()).hostname;fallbackRequests.push(host);await route.fulfill({status:host==='tile.opentopomap.org'?502:200,contentType:host==='tile.opentopomap.org'?'text/plain':'image/png',headers:{'Access-Control-Allow-Origin':'*'},body:host==='tile.opentopomap.org'?'Bad Gateway':png})};
 await page.route('https://tile.opentopomap.org/**',tiles);
 await page.route('https://backup.opentopomap.org/**',tiles);
 const base=await page.evaluate(async()=>{
  const [{createOpenTopoMap},{norway}]=await Promise.all([import('/src/map/layers/topographic-base.js'),import('/src/map/layers/national.js')])
  const {get}=modules,mercator=get('EPSG:3857'),source=createOpenTopoMap(),tile=source.getTile(13,4271,2283,1,mercator)
  const state=await new Promise(resolve=>{tile.addEventListener('change',()=>{if(tile.getState()>=2)resolve(tile.getState())});tile.load()})
  return {state,norwayMax:(await norway()).getTileGrid().getMaxZoom()}
 });
 assert.deepEqual(fallbackRequests,['tile.opentopomap.org','backup.opentopomap.org']);
 assert.deepEqual(base,{state:2,norwayMax:18});
 assert.equal(result.blankFrames,0);assert.deepEqual(result.last,[90,120,150,255]);assert.deepEqual(errors,[]);console.log(JSON.stringify({...result,initialLoadSurvivedUpdate:true,coalescedRefresh:true,hiddenRefreshPaused:true,coverage,fallbackRequests,errors}));
 }finally{await browser.close();await new Promise(r=>server.close(r))}})().catch(e=>{console.error(e);server.close();process.exitCode=1});
