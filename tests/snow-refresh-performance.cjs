// Controlled desktop refresh benchmark against the pre-queue implementation.
// Requires git history containing 405eb18 and the same environment as snow-refresh-browser.cjs.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const baseline=require('node:child_process').execFileSync('git',['show','405eb18:src/map/snow-season/raster-source.js'],{cwd:path.resolve(__dirname,'..')});
const ROOT=path.resolve(__dirname,'..'),NODE=process.env.OL_NODE_MODULES||path.dirname(path.dirname(require.resolve('ol/package.json')));
const html='<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}#map{width:390px;height:844px}</style><div id="map"></div><script type="importmap">{"imports":{"ol/":"/modules/ol/","proj4":"/proj4-esm.js","rbush":"/modules/rbush/index.js","quickselect":"/modules/quickselect/index.js"}}</script>';
const server=http.createServer((req,res)=>{const rel=new URL(req.url,'http://localhost').pathname;
 if(rel==='/src/map/snow-season/raster-sync.js'){res.setHeader('Content-Type','application/javascript');return res.end(baseline)}
 if(rel==='/'){res.setHeader('Content-Type','text/html');return res.end(html)}
 if(rel==='/proj4-esm.js'){res.setHeader('Content-Type','application/javascript');return res.end("import '/modules/proj4/dist/proj4.js';export default globalThis.proj4;")}
 const file=rel.startsWith('/modules/')?path.join(NODE,rel.slice(9)):path.join(ROOT,rel);
 try{res.setHeader('Content-Type',file.endsWith('.js')?'application/javascript':'text/plain');res.end(fs.readFileSync(file))}catch{res.statusCode=404;res.end()}
});
(async()=>{await new Promise(r=>server.listen(8770,'127.0.0.1',r));const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',headless:true,args:['--no-sandbox']});try{
const page=await browser.newPage({viewport:{width:1920,height:1080},deviceScaleFactor:2});await page.goto('http://127.0.0.1:8770/');
for(const filename of ['raster-sync.js','raster-source.js']){
 const result=await page.evaluate(async filename=>{
  const [{SnowSeasonRasterSource},{default:Map},{default:View},{default:TileLayer},{default:proj4},{register},{transform}]=await Promise.all([import('/src/map/snow-season/'+filename),import('ol/Map.js'),import('ol/View.js'),import('ol/layer/Tile.js'),import('proj4'),import('ol/proj/proj4.js'),import('ol/proj.js')]);
  proj4.defs('EPSG:32633','+proj=utm +zone=33 +datum=WGS84 +units=m +no_defs');register(proj4);
  document.querySelector('#map').style.cssText='width:1920px;height:1080px';
  let color=30,inside=false,insideCalls=0,totalCalls=0,frameTimes=[],insideMs=0,reprojectionMs=0;
  const source=new SnowSeasonRasterSource(()=>{const p=new Uint8ClampedArray(111*111*4);for(let i=0;i<p.length;i+=4)p.set([color,60,90,255],i);return Promise.resolve(p)});
  const getTile=source.getTile.bind(source);source.getTile=(...args)=>{const tile=getTile(...args);if(tile.reproject_){const reproject=tile.reproject_.bind(tile);tile.reproject_=()=>{const start=performance.now();totalCalls++;if(inside)insideCalls++;const result=reproject();reprojectionMs+=performance.now()-start;if(inside)insideMs+=performance.now()-start;return result}}return tile};
  const map=new Map({target:'map',layers:[new TileLayer({source,preload:0})],view:new View({projection:'EPSG:3857',center:transform([120500,6908500],'EPSG:32633','EPSG:3857'),resolution:100})});
  source.on(['season-pixels','reprojection-pixels'],()=>map.render());
  const renderer=map.renderer_,render=renderer.renderFrame.bind(renderer);renderer.renderFrame=frame=>{const t=performance.now();inside=true;try{return render(frame)}finally{inside=false;frameTimes.push(performance.now()-t)}};
  const wait=predicate=>new Promise((resolve,reject)=>{const start=performance.now(),id=setInterval(()=>{if(predicate()){clearInterval(id);resolve()}else if(performance.now()-start>15000){clearInterval(id);reject(Error('timeout'))}},20)});
  await wait(()=>map.getLayers().item(0).getRenderer().renderComplete);await new Promise(r=>setTimeout(r,300));
  totalCalls=insideCalls=insideMs=0,reprojectionMs=0;frameTimes=[];color=90;
  const keys=[...source.nativeTiles.values()].filter(t=>t.tileCoord[0]===4).map(t=>t.tileCoord.slice(1).join('/'));source.chunksChanged(keys);
  await new Promise(r=>setTimeout(r,1800));
  const result={filename,totalCalls,insideCalls,insideMs,reprojectionMs,maxFrameMs:Math.max(...frameTimes),frames:frameTimes.length,nativeTiles:source.nativeTiles.size};map.dispose();source.dispose();return result;
 },filename);console.log(JSON.stringify(result));
}
}finally{await browser.close();await new Promise(r=>server.close(r))}})().catch(e=>{console.error(e);server.close();process.exitCode=1});