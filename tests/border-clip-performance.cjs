// Cached-border A/B benchmark against df06d95; synthetic tiles, full Norway border.
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const ROOT=path.resolve(__dirname,'..'),NODE=process.env.OL_NODE_MODULES||path.dirname(path.dirname(require.resolve('ol/package.json')));
const html='<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}#map{width:390px;height:844px}</style><div id="map"></div><script type="importmap">{"imports":{"ol/":"/modules/ol/","proj4":"/proj4-esm.js","rbush":"/modules/rbush/index.js","quickselect":"/modules/quickselect/index.js"}}</script>';
const before=require('node:child_process').execFileSync('git',['show','df06d95:src/map/layers/clip.js'],{cwd:ROOT});
const server=http.createServer((req,res)=>{const rel=new URL(req.url,'http://localhost').pathname;
 if(rel==='/src/map/layers/clip-before.js'){res.setHeader('Content-Type','application/javascript');return res.end(before)}
 if(rel==='/'){res.setHeader('Content-Type','text/html');return res.end(html)}
 if(rel==='/proj4-esm.js'){res.setHeader('Content-Type','application/javascript');return res.end("import '/modules/proj4/dist/proj4.js';export default globalThis.proj4;")}
 const file=rel.startsWith('/modules/')?path.join(NODE,rel.slice(9)):path.join(ROOT,rel);
 try{res.setHeader('Content-Type',file.endsWith('.js')?'application/javascript':'text/plain');res.end(fs.readFileSync(file))}catch{res.statusCode=404;res.end()}
});

(async()=>{await new Promise(r=>server.listen(8770,'127.0.0.1',r));const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH||'/usr/bin/chromium',headless:true,args:['--no-sandbox']});try{
 const page=await browser.newPage({viewport:{width:1920,height:1080},deviceScaleFactor:2});page.on('pageerror',e=>console.error(e.message));await page.goto('http://127.0.0.1:8770/');
 for(const cached of [false,true])for(const code of ['EPSG:3857','FROST:TRIPTYCHIAL']){
  console.log(JSON.stringify(await page.evaluate(async({code,cached})=>{
   await import('/src/map/projections/index.js');
   const [{default:Map},{default:View},{default:XYZ},{default:TileLayer},{transform},{clipLayer},{guardReprojection},{attachScale}]=await Promise.all([import('ol/Map.js'),import('ol/View.js'),import('ol/source/XYZ.js'),import('ol/layer/Tile.js'),import('ol/proj.js'),import('/src/map/layers/'+(cached?'clip.js':'clip-before.js')),import('/src/map/layers/reprojection-budget.js'),import('/src/map/controls/scale.js')]);
   document.querySelector('#map').style.cssText='width:1920px;height:1080px';
   if(!document.querySelector('#scale-label'))document.body.insertAdjacentHTML('beforeend','<div id="scale-label"></div><div id="scale-bar"></div>');
   const source=new XYZ({url:'https://synthetic/{z}/{x}/{y}',maxZoom:18,tileLoadFunction(tile){const c=document.createElement('canvas');c.width=c.height=256;c.getContext('2d').fillRect(0,0,256,256);tile.setImage(c)}});guardReprojection(source);
   const layer=new TileLayer({source,transition:0,preload:0}),view=new View({projection:code,center:transform([7,62],'EPSG:4326',code),resolution:300}),map=new Map({target:'map',layers:[layer],view});
   let clipMs=0,scaleMs=0,createMs=0,created=0,reprojMs=0,reprojInDraw=0,inDraw=false,frameMs=[];
   const on=layer.on.bind(layer);layer.on=(type,fn)=>on(type,type==='prerender'?event=>{const t=performance.now();try{return fn(event)}finally{clipMs+=performance.now()-t}}:fn);
   await clipLayer(map,layer,'/data/no.geojson');
   const mapOn=map.on.bind(map);map.on=(type,fn)=>mapOn(type,type==='postrender'?event=>{const t=performance.now();try{return fn(event)}finally{scaleMs+=performance.now()-t}}:fn);attachScale(map);
   const original=source.getTile.bind(source);source.getTile=(...args)=>{const t=performance.now(),tile=original(...args);createMs+=performance.now()-t;created++;if(tile.reproject_){const reproj=tile.reproject_.bind(tile);tile.reproject_=()=>{const start=performance.now();if(inDraw)reprojInDraw++;try{return reproj()}finally{reprojMs+=performance.now()-start}}}return tile};
   const renderer=map.renderer_,render=renderer.renderFrame.bind(renderer);renderer.renderFrame=(...args)=>{const t=performance.now();inDraw=true;try{return render(...args)}finally{inDraw=false;frameMs.push(performance.now()-t)}};
   source.setKey('cold-profile');map.renderSync();await new Promise(r=>setTimeout(r,1200));
   const cold={frames:frameMs.length,maxFrameMs:Math.max(...frameMs),createMs,created,reprojMs,reprojInDraw};
   frameMs=[];clipMs=scaleMs=createMs=created=0;
   for(let i=0;i<60;i++){view.setCenter([view.getCenter()[0]+view.getResolution()*(i%2?1:-1),view.getCenter()[1]]);map.renderSync()}
   const sorted=frameMs.slice().sort((a,b)=>a-b),warm={frames:frameMs.length,meanFrameMs:frameMs.reduce((a,b)=>a+b,0)/frameMs.length,p95FrameMs:sorted[Math.floor(sorted.length*.95)],clipMsPerFrame:clipMs/frameMs.length,scaleMsPerFrame:scaleMs/frameMs.length,createMs,created};map.dispose();source.dispose();return {code,cached,cold,warm};
  },{code,cached})));
 }
}finally{await browser.close();await new Promise(r=>server.close(r))}})().catch(e=>{console.error(e);server.close();process.exitCode=1});
