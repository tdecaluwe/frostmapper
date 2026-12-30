// A weak connection: online, but requests hang. The app must start from the
// stored version although a newer one is deployed, and draw the tiles stored
// on the device although others (and a layer above) wait for the network.
// Usage: OL_NODE_MODULES=<dir with ol, proj4, rbush, quickselect, lit> node tests/weak-connection-browser.cjs
process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS ??= '1';
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict'),zlib=require('node:zlib');
const ROOT=path.resolve(process.env.APP_ROOT||path.join(__dirname,'..')),NODE=process.env.OL_NODE_MODULES||path.dirname(path.dirname(require.resolve('ol/package.json'))),PORT=Number(process.env.PORT||8793);
const lit={'lit':'lit/index.js','lit/':'lit/','lit-html':'lit-html/lit-html.js','lit-html/':'lit-html/','lit-element/':'lit-element/','@lit/reactive-element':'@lit/reactive-element/reactive-element.js','@lit/reactive-element/':'@lit/reactive-element/'};
const imports=JSON.stringify({imports:{'ol/':'/modules/ol/',proj4:'/proj4-esm.js',rbush:'/modules/rbush/index.js',quickselect:'/modules/quickselect/index.js',...Object.fromEntries(Object.entries(lit).map(([name,file])=>[name,'/modules/'+file]))}});
const rewrite=text=>text.replace(/^(<!doctype[^]*?<script type="importmap">)[^<]*/,(_,tag)=>tag+imports).replaceAll('https://esm.sh/ol@10.6.1/','/modules/ol/').replaceAll('https://esm.sh/proj4@2.19.10','/proj4-esm.js');
function png([r,g,b]){const row=Buffer.alloc(1+256*3);for(let i=0;i<256;i++)row.set([r,g,b],1+i*3);const raw=Buffer.concat(Array(256).fill(row)),chunk=(t,d)=>{const l=Buffer.alloc(4);l.writeUInt32BE(d.length);const td=Buffer.concat([Buffer.from(t),d]),c=Buffer.alloc(4);c.writeUInt32BE(zlib.crc32(td));return Buffer.concat([l,td,c])},ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(256,0);ihdr.writeUInt32BE(256,4);ihdr.set([8,2,0,0,0],8);return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),chunk('IDAT',zlib.deflateSync(raw)),chunk('IEND',Buffer.alloc(0))])}
const TILE=png([200,40,40]).toString('base64');
// `version` 2: another app.js, with a module of its own. `weak`: only the index is answered.
let version=1,weak=false,tiles=false;const hanging=[];
const server=http.createServer((req,res)=>{const url=new URL(req.url,'http://localhost'),rel=url.pathname;
 if(weak&&rel!=='/'){hanging.push(req.url);return}
 const js=body=>{res.setHeader('Content-Type','application/javascript');res.end(body)};
 if(rel==='/proj4-esm.js')return js("import '/modules/proj4/dist/proj4.js';export default globalThis.proj4;");
 if(rel==='/src/new.js')return js('export const version=2');
 const file=rel.startsWith('/modules/')?path.join(NODE,rel.slice(9)):path.join(ROOT,rel==='/'?'index.html':rel);
 try{let body=fs.readFileSync(file);if(/\.(js|html)$/.test(file))body=rewrite(body.toString());
  if(rel==='/'&&version===2)body=body.replace(/(app\.js\?v=)[\w.-]+/,'$1version-2');
  if(rel==='/src/app.js')body+=version===2?"\nimport {version} from './new.js?v=2'\nwindow.__frost={map,version}\n":'\nwindow.__frost={map,version:1}\n';
  res.setHeader('Content-Type',file.endsWith('.js')?'application/javascript':file.endsWith('.html')?'text/html':file.endsWith('.css')?'text/css':'application/json');res.end(body)}catch{res.statusCode=404;res.end()}});
(async()=>{await new Promise(r=>server.listen(PORT,'127.0.0.1',r));const browser=await chromium.launch({headless:true,args:['--no-sandbox']});try{
 const context=await browser.newContext({viewport:{width:390,height:844}}),page=await context.newPage();
 // Every other host: no answer at all once the connection is weak, before that a refusal.
 const asked=[],held=[];
 await context.route(/^https:/,route=>{const url=route.request().url();asked.push(url);if(weak){held.push(route);return}if(tiles&&/opentopomap|kartverket/.test(url))return route.fulfill({contentType:'image/png',headers:{'Access-Control-Allow-Origin':'*'},body:Buffer.from(TILE,'base64')});return url.endsWith('/ol.css')?route.fulfill({contentType:'text/css',headers:{'Access-Control-Allow-Origin':'*'},body:''}):route.abort()});
 await context.addInitScript(()=>{localStorage.setItem('frostmapper.projection','EPSG:3857')});
 await page.goto(`http://127.0.0.1:${PORT}/?loc=@61.5,9.0,14.00z`);await page.waitForFunction(()=>window.__frost);
 await page.waitForFunction(()=>navigator.serviceWorker.controller);
 const cached=()=>page.evaluate(async()=>(await (await caches.open('frostmapper-app-v2')).keys()).map(request=>request.url));
 for(let i=0,last=-1;i<60;i++){const now=(await cached()).length;if(now===last&&now>200)break;last=now;await page.waitForTimeout(700)}
 // OpenTopoMap tiles of zoom 14 around the centre, stored as a download does.
 await page.evaluate(async data=>{
  const bytes=Uint8Array.from(atob(data),c=>c.charCodeAt(0)).buffer
  const db=await new Promise((resolve,reject)=>{const request=indexedDB.open('frostmapper-offline',1);request.onupgradeneeded=()=>{request.result.createObjectStore('tiles',{keyPath:'id'});request.result.createObjectStore('bodies',{keyPath:'url'})};request.onsuccess=()=>resolve(request.result);request.onerror=reject})
  const n=2**14,x=Math.floor((9/360+.5)*n),lat=61.5*Math.PI/180,y=Math.floor((1-Math.asinh(Math.tan(lat))/Math.PI)/2*n),tx=db.transaction(['tiles','bodies'],'readwrite')
  for(let i=-3;i<=3;i++)for(let j=-3;j<=3;j++){const url=`https://tile.opentopomap.org/14/${x+i}/${y+j}.png`;tx.objectStore('tiles').put({id:`OpenTopoMap\n${url}`,layer:'OpenTopoMap',url,coord:[14,x+i,y+j],bytes:bytes.byteLength});tx.objectStore('bodies').put({url,body:bytes,type:'image/png',layers:['OpenTopoMap']})}
  await new Promise(resolve=>{tx.oncomplete=resolve});db.close()
 },TILE);
 // The layers above (Norway) and unstored zoom levels hang.
 const start=async()=>{const from=Date.now();await page.reload({waitUntil:'commit'});await page.waitForFunction(()=>window.__frost,null,{timeout:15000});const app=Date.now()-from;
  await page.waitForFunction(()=>{const canvas=document.querySelector('#map canvas');if(!canvas?.width)return false;const d=canvas.getContext('2d').getImageData(canvas.width/2|0,canvas.height/2|0,1,1).data;return d[0]>150&&d[1]<90},null,{timeout:15000});return {app,tiles:Date.now()-from,version:await page.evaluate(()=>window.__frost.version)}};
 version=2;weak=true;asked.length=0;
 const first=await start(),second=await start();
 assert.equal(first.version,1);assert.equal(second.version,1,'the new index alone is not used');
 assert.ok(asked.some(url=>url.includes('cache.kartverket.no')),'the layer above waits for the network');
 assert.equal(asked.filter(url=>/tile\.opentopomap\.org\/14\//.test(url)).length,0,'stored tiles make no request');
 // Panning keeps drawing stored tiles while requests hang.
 await page.evaluate(()=>{const view=window.__frost.map.getView(),[x,y]=view.getCenter();view.setCenter([x+300,y+300])});await page.waitForTimeout(500);
 // A good connection again: the new version is stored, then used.
 weak=false;server.closeAllConnections();for(const route of held)route.abort().catch(()=>{});
 for(let i=0;i<8;i++){await page.reload({waitUntil:'commit'});await page.waitForFunction(()=>window.__frost);if(await page.evaluate(()=>window.__frost.version)===2)break;await page.waitForTimeout(3000)}
 assert.equal(await page.evaluate(()=>window.__frost.version),2,'the new version is used once stored');
 // Tiles that failed are loaded again once the device is online again.
 const red=()=>page.evaluate(()=>{const canvas=document.querySelector('#map canvas'),d=canvas.getContext('2d').getImageData(canvas.width/2|0,canvas.height/2|0,1,1).data;return d[0]>150&&d[1]<90});
 await page.evaluate(()=>window.__frost.map.getView().setZoom(12));await page.waitForTimeout(2500);
 tiles=true;await page.waitForTimeout(500);assert.equal(await red(),false,'failed tiles stay failed');
 await page.evaluate(()=>dispatchEvent(new Event('online')));await page.waitForTimeout(2000);assert.equal(await red(),true,'and load once online');
 console.log(JSON.stringify({first,second,hangingApp:hanging.length,hangingTiles:asked.length}));
}finally{await browser.close();server.closeAllConnections();await new Promise(r=>server.close(r))}})().catch(e=>{console.error(e);process.exit(1)});
