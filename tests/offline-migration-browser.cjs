// Offline tiles of earlier versions: tiles in Cache Storage
// ('frostmapper-tiles:<layer>') are copied to IndexedDB in the background on
// the next start, the cache is deleted, and offline the map draws the copied
// tiles through the service worker (src/offline/tile-store.js, sw.js).
// Usage: OL_NODE_MODULES=<dir with ol, proj4, rbush, quickselect> node tests/offline-migration-browser.cjs
process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS ??= '1';
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict'),zlib=require('node:zlib');
const ROOT=path.resolve(__dirname,'..'),NODE=process.env.OL_NODE_MODULES||path.dirname(path.dirname(require.resolve('ol/package.json'))),PORT=Number(process.env.PORT||8792);
const rewrite=text=>text.replaceAll('https://esm.sh/ol@10.6.1/','/modules/ol/').replaceAll('https://esm.sh/proj4@2.19.10','/proj4-esm.js').replace('"proj4":"/proj4-esm.js"','"proj4":"/proj4-esm.js","rbush":"/modules/rbush/index.js","quickselect":"/modules/quickselect/index.js"').replace('"lit":"https://esm.sh/lit@3.3.1","lit/":"https://esm.sh/lit@3.3.1/"','"lit":"/modules/lit/index.js","lit/":"/modules/lit/","lit-html":"/modules/lit-html/lit-html.js","lit-html/":"/modules/lit-html/","lit-element/":"/modules/lit-element/","@lit/reactive-element":"/modules/@lit/reactive-element/reactive-element.js","@lit/reactive-element/":"/modules/@lit/reactive-element/"');
// A solid 256×256 PNG in a recognisable colour.
function png([r,g,b]){const row=Buffer.alloc(1+256*3);for(let i=0;i<256;i++)row.set([r,g,b],1+i*3);const raw=Buffer.concat(Array(256).fill(row)),crc=b=>{let c=~0;for(const x of b){c^=x;for(let k=0;k<8;k++)c=c>>>1^(0xEDB88320&-(c&1))}return ~c>>>0},chunk=(t,d)=>{const l=Buffer.alloc(4);l.writeUInt32BE(d.length);const td=Buffer.concat([Buffer.from(t),d]),c=Buffer.alloc(4);c.writeUInt32BE(crc(td));return Buffer.concat([l,td,c])},ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(256,0);ihdr.writeUInt32BE(256,4);ihdr.set([8,2,0,0,0],8);return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),chunk('IDAT',zlib.deflateSync(raw)),chunk('IEND',Buffer.alloc(0))])}
const BLUE=png([40,40,200]);
const TILE=png([200,40,40]);
let down=false;
const server=http.createServer((req,res)=>{if(down){req.socket.destroy();return}const rel=new URL(req.url,'http://localhost').pathname;
 if(rel==='/proj4-esm.js'){res.setHeader('Content-Type','application/javascript');return res.end("import '/modules/proj4/dist/proj4.js';export default globalThis.proj4;")}
 const file=rel.startsWith('/modules/')?path.join(NODE,rel.slice(9)):path.join(ROOT,rel==='/'?'index.html':rel);
 try{let body=fs.readFileSync(file);if(/\.(js|html)$/.test(file))body=Buffer.from(rewrite(body.toString()));if(rel==='/src/app.js')body=Buffer.concat([body,Buffer.from('\nwindow.__frost={map}\n')]);
  res.setHeader('Content-Type',file.endsWith('.js')?'application/javascript':file.endsWith('.html')?'text/html':file.endsWith('.css')?'text/css':'application/json');res.end(body)}catch{res.statusCode=404;res.end()}});
(async()=>{await new Promise(r=>server.listen(PORT,'127.0.0.1',r));const browser=await chromium.launch({headless:true,args:['--no-sandbox']});try{
 const context=await browser.newContext({viewport:{width:400,height:300}}),page=await context.newPage(),log=[];page.on('pageerror',e=>log.push('pageerror '+e.message));
 const seen=new Set();
 await context.route(/^https:\/\/(tile|backup)\.opentopomap\.org\//,route=>{seen.add(route.request().url());return route.fulfill({contentType:'image/png',headers:{'Access-Control-Allow-Origin':'*'},body:TILE})});
 await context.route(/^https:\/\/(?!(tile|backup)\.opentopomap\.org)/,route=>route.abort());
 await context.addInitScript(()=>{localStorage.setItem('frostmapper.projection','EPSG:3857')});
 const url=`http://127.0.0.1:${PORT}/?loc=@61.5,9.0,15.50z`;
 await page.goto(url);await page.waitForFunction(()=>window.__frost);
 await page.waitForFunction(()=>navigator.serviceWorker.controller,null,{timeout:20000});
 // The tiles of the view, stored as an earlier version did: Cache Storage, with its tile header, in another colour.
 // Tiles load in a worker (not in the page's resource timing): the requests seen by the route.
 for(let i=0;i<80&&seen.size<4;i++)await page.waitForTimeout(250);await page.waitForTimeout(1500);
 const urls=[...seen].filter(n=>/opentopomap\.org\/\d+\/\d+\/\d+\.png/.test(n));assert.ok(urls.length>=4,`tiles seen: ${urls.length}`);
 await page.evaluate(async([urls,blue])=>{
  const cache=await caches.open('frostmapper-tiles:OpenTopoMap'),body=Uint8Array.from(atob(blue),c=>c.charCodeAt(0))
  for(const url of urls){const [z,x,y]=url.match(/(\d+)\/(\d+)\/(\d+)\.png/).slice(1);await cache.put(url,new Response(body,{headers:{'Content-Type':'image/png','X-Frostmapper-Tile':`${z}/${x}/${y}`,'X-Frostmapper-Bytes':String(body.length)}}))}
  await cache.put('https://frostmapper.invalid/index/meta',new Response('{}'))
 },[urls,BLUE.toString('base64')]);
 // The next start copies them to IndexedDB in the background (20 s after setup) and deletes the cache.
 await page.reload();await page.waitForFunction(()=>window.__frost);
 await page.waitForFunction(()=>JSON.parse(localStorage.getItem('frostmapper.tileMigration')||'{}').finished,null,{timeout:60000});
 const migration=await page.evaluate(()=>JSON.parse(localStorage.getItem('frostmapper.tileMigration')));
 assert.equal(migration.OpenTopoMap.copied,urls.length,'every legacy tile copied');
 assert.equal(await page.evaluate(()=>caches.has('frostmapper-tiles:OpenTopoMap')),false,'legacy cache deleted');
 // Offline: the copied tiles come from IndexedDB through the service worker.
 let offlineRequests=0;
 await context.unroute(/^https:\/\/(tile|backup)\.opentopomap\.org\//);
 await context.route(/^https:\/\/(tile|backup)\.opentopomap\.org\//,route=>{offlineRequests++;return route.abort()});
 await context.setOffline(true);down=true;
 await page.reload();await page.waitForFunction(()=>window.__frost,null,{timeout:20000});
 const pixel=await page.waitForFunction(()=>{const canvas=document.querySelector('#map canvas');if(!canvas)return null;const d=canvas.getContext('2d').getImageData(canvas.width/2|0,canvas.height/2|0,1,1).data;return d[2]>150&&d[0]<90?[...d]:null},null,{timeout:20000}).then(h=>h.jsonValue());
 const overview=await page.evaluate(async()=>{const {TileStore}=await import('/src/offline/tile-store.js?v=offline-idb-v1');const store=await TileStore.of('OpenTopoMap').load();return {count:store.count,bytes:store.bytes}});
 assert.equal(overview.count,urls.length,'the overview counts the copied tiles');
 assert.deepEqual(log,[]);
 console.log(JSON.stringify({legacyTiles:urls.length,migration,offlineCentrePixel:pixel,networkTileRequestsOffline:offlineRequests,overview}));
}finally{await browser.close();await new Promise(r=>server.close(r))}})().catch(e=>{console.error(e);server.close();process.exitCode=1});
