// Offline tiles on a bad connection: the device is online, but every request
// to a tile server stalls. The stored tiles of the view must be drawn, however
// many tiles that are not stored are waiting for the network: Norway's map, the
// base map, and the base map under a Norway layer that is not stored.
// Usage: OL_NODE_MODULES=<dir with ol, proj4, rbush, quickselect, lit> node tests/bad-link-tiles-browser.cjs
process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS??='1';
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const ROOT=path.resolve(__dirname,'..'),NODE=process.env.OL_NODE_MODULES||path.dirname(path.dirname(require.resolve('ol/package.json'))),PORT=Number(process.env.PORT||8792);
const rewrite=text=>text.replaceAll('https://esm.sh/ol@10.6.1/','/modules/ol/').replace('"proj4":"https://esm.sh/proj4@2.19.10"','"proj4":"/proj4-esm.js","rbush":"/modules/rbush/index.js","quickselect":"/modules/quickselect/index.js"').replaceAll('https://esm.sh/proj4@2.19.10','/proj4-esm.js').replace('"lit":"https://esm.sh/lit@3.3.1","lit/":"https://esm.sh/lit@3.3.1/"','"lit":"/modules/lit/index.js","lit/":"/modules/lit/","lit-html":"/modules/lit-html/lit-html.js","lit-html/":"/modules/lit-html/","lit-element/":"/modules/lit-element/","@lit/reactive-element":"/modules/@lit/reactive-element/reactive-element.js","@lit/reactive-element/":"/modules/@lit/reactive-element/"').replace(/<link rel="stylesheet" href="https:\/\/cdn[^>]*>/,'<link rel="stylesheet" href="/modules/ol/ol.css">');
const server=http.createServer((req,res)=>{const rel=new URL(req.url,'http://localhost').pathname;
 if(rel==='/proj4-esm.js'){res.setHeader('Content-Type','application/javascript');return res.end("import '/modules/proj4/dist/proj4.js';export default globalThis.proj4;")}
 const file=rel.startsWith('/modules/')?path.join(NODE,rel.slice(9)):path.join(ROOT,rel==='/'?'index.html':rel);
 try{let body=fs.readFileSync(file);if(/\.(js|html)$/.test(file))body=rewrite(body.toString());if(rel==='/src/app.js')body+='\nwindow.__frost={map}\n';
  res.setHeader('Content-Type',file.endsWith('.js')?'application/javascript':file.endsWith('.html')?'text/html':file.endsWith('.css')?'text/css':'application/json');res.end(body)}catch{res.statusCode=404;res.end()}});
const NORWAY=(z,x,y)=>`https://cache.kartverket.no/v1/wmts/1.0.0/topo/default/webmercator/${z}/${y}/${x}.png`,BASE=(z,x,y)=>`https://tile.opentopomap.org/${z}/${x}/${y}.png`;
const LAT=62.2,LON=7.2,Z=14,n=2**Z,X=Math.floor((LON+180)/360*n),Y=Math.floor((1-Math.asinh(Math.tan(LAT*Math.PI/180))/Math.PI)/2*n);
(async()=>{await new Promise(r=>server.listen(PORT,'127.0.0.1',r));const browser=await chromium.launch({headless:true,args:['--no-sandbox']});try{
 const run=async(name,tileUrl,norway)=>{const context=await browser.newContext({viewport:{width:1200,height:852}}),url=`http://127.0.0.1:${PORT}/?loc=@${LAT},${LON},${Z}.00z`;
 let stalled=0;await context.route(/^https:/,()=>{stalled++});
 await context.addInitScript(norway=>{localStorage.setItem('frostmapper.projection','EPSG:3857');localStorage.setItem('frostmapper.state.v1',JSON.stringify({'layer:Norway':{visible:norway},'layer:steepness':{visible:true}}))},norway);
 let page=await context.newPage();await page.goto(url,{waitUntil:'commit'});await page.waitForFunction(()=>window.__frost&&navigator.serviceWorker.controller);
 // The view's Norway tiles, as a download stores them.
 const urls=[];for(let x=X-5;x<=X+5;x++)for(let y=Y-4;y<=Y+4;y++)urls.push(tileUrl(Z,x,y));
 await page.evaluate(async urls=>{
  const canvas=new OffscreenCanvas(256,256),c=canvas.getContext('2d');c.fillStyle='rgb(200,40,40)';c.fillRect(0,0,256,256);
  const body=await (await canvas.convertToBlob()).arrayBuffer(),db=await new Promise(r=>{const q=indexedDB.open('frostmapper-offline',1);q.onupgradeneeded=()=>{q.result.createObjectStore('tiles',{keyPath:'id'});q.result.createObjectStore('bodies',{keyPath:'url'})};q.onsuccess=()=>r(q.result)});
  const tx=db.transaction('bodies','readwrite');for(const url of urls)tx.objectStore('bodies').put({url,body,type:'image/png',layers:[]});
  await new Promise(r=>{tx.oncomplete=r});db.close()},urls);
 await page.close();page=await context.newPage();await page.goto(url,{waitUntil:'commit'});await page.waitForFunction(()=>window.__frost);
 // The share of the map drawn in the stored tiles' colour.
 const share=()=>page.evaluate(()=>{let hit=0,all=0;const out=new OffscreenCanvas(40,80),c=out.getContext('2d');for(const canvas of document.querySelectorAll('#map .ol-layer canvas'))c.drawImage(canvas,0,0,40,80);const d=c.getImageData(0,0,40,80).data;for(let i=0;i<d.length;i+=4){all++;if(d[i]>150&&d[i+1]<90)hit++}return hit/all});
 const t=Date.now();let drawn=0;while(Date.now()-t<12000&&(drawn=await share())<.95)await page.waitForTimeout(250);
 const queue=await page.evaluate(()=>{const q=window.__frost.map.tileQueue_;return {loading:q.getTilesLoading(),waiting:q.getCount()}});
 console.log(name,JSON.stringify({drawn:+drawn.toFixed(2),ms:Date.now()-t,stalled,queue}));
 assert.ok(drawn>=.95,`${name}: the stored tiles are drawn`)};
 await Promise.all([run('Norway',NORWAY,true),run('base map',BASE,false),run('base map under Norway',BASE,true)]);
}finally{await browser.close();server.closeAllConnections();server.close()}})().catch(e=>{console.error(e);server.closeAllConnections();server.close();process.exitCode=1});
