// Offline maps: download the OpenTopoMap tiles of a small view from the cache
// overview, then take everything offline and reload: the map must draw the
// downloaded tiles from the service worker's tile cache.
// Usage: PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS=1 OL_NODE_MODULES=<dir with ol, proj4, rbush, quickselect> node tests/offline-maps-browser.cjs
process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS ??= '1';
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict'),zlib=require('node:zlib');
const ROOT=path.resolve(__dirname,'..'),NODE=process.env.OL_NODE_MODULES||path.dirname(path.dirname(require.resolve('ol/package.json'))),PORT=Number(process.env.PORT||8791);
const rewrite=text=>text.replaceAll('https://esm.sh/ol@10.6.1/','/modules/ol/').replaceAll('https://esm.sh/proj4@2.19.10','/proj4-esm.js').replace('"proj4":"/proj4-esm.js"','"proj4":"/proj4-esm.js","rbush":"/modules/rbush/index.js","quickselect":"/modules/quickselect/index.js"');
// A solid 256×256 PNG in a recognisable colour.
function png([r,g,b]){const row=Buffer.alloc(1+256*3);for(let i=0;i<256;i++)row.set([r,g,b],1+i*3);const raw=Buffer.concat(Array(256).fill(row)),crc=b=>{let c=~0;for(const x of b){c^=x;for(let k=0;k<8;k++)c=c>>>1^(0xEDB88320&-(c&1))}return ~c>>>0},chunk=(t,d)=>{const l=Buffer.alloc(4);l.writeUInt32BE(d.length);const td=Buffer.concat([Buffer.from(t),d]),c=Buffer.alloc(4);c.writeUInt32BE(crc(td));return Buffer.concat([l,td,c])},ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(256,0);ihdr.writeUInt32BE(256,4);ihdr.set([8,2,0,0,0],8);return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),chunk('IDAT',zlib.deflateSync(raw)),chunk('IEND',Buffer.alloc(0))])}
const TILE=png([200,40,40]);
let down=false;
const server=http.createServer((req,res)=>{if(down){req.socket.destroy();return}const rel=new URL(req.url,'http://localhost').pathname;
 if(rel==='/proj4-esm.js'){res.setHeader('Content-Type','application/javascript');return res.end("import '/modules/proj4/dist/proj4.js';export default globalThis.proj4;")}
 const file=rel.startsWith('/modules/')?path.join(NODE,rel.slice(9)):path.join(ROOT,rel==='/'?'index.html':rel);
 try{let body=fs.readFileSync(file);if(/\.(js|html)$/.test(file))body=Buffer.from(rewrite(body.toString()));if(rel==='/src/app.js')body=Buffer.concat([body,Buffer.from('\nwindow.__frost={map}\n')]);
  res.setHeader('Content-Type',file.endsWith('.js')?'application/javascript':file.endsWith('.html')?'text/html':file.endsWith('.css')?'text/css':'application/json');res.end(body)}catch{res.statusCode=404;res.end()}});
(async()=>{await new Promise(r=>server.listen(PORT,'127.0.0.1',r));const browser=await chromium.launch({headless:true,args:['--no-sandbox']});try{
 const context=await browser.newContext({viewport:{width:400,height:300}}),page=await context.newPage(),log=[];page.on('pageerror',e=>log.push('pageerror '+e.message));page.on('requestfailed',r=>{if(r.url().includes('127.0.0.1'))log.push('failed '+r.url())});process.on('exit',()=>{if(process.exitCode)console.error(JSON.stringify(log.slice(0,15),null,1))});
 let tileRequests=0;
 await context.route(/^https:\/\/(tile|backup)\.opentopomap\.org\//,route=>{tileRequests++;return route.fulfill({contentType:'image/png',headers:{'Access-Control-Allow-Origin':'*'},body:TILE})});
 await context.route(/^https:\/\/(?!(tile|backup)\.opentopomap\.org)/,route=>route.abort());
 await context.addInitScript(()=>{localStorage.setItem('frostmapper.projection','EPSG:3857')});
 await page.goto(`http://127.0.0.1:${PORT}/?loc=@61.5,9.0,15.50z`);await page.waitForFunction(()=>window.__frost);
 await page.waitForFunction(()=>navigator.serviceWorker.controller,null,{timeout:20000}).catch(()=>{});
 // Large plans are estimated and generate tiles lazily: for the same view, the
 // generator must yield exactly the listed tiles, and the estimate stay close.
 const lazy=await page.evaluate(async()=>{const {tilePlan}=await import('/src/map/offline/../../offline/tile-plan.js?v=offline-maps-v3'.replace('/src/map/offline/../..','/src'));const map=window.__frost.map,layer=map.getLayers().item(0),exact=tilePlan(layer,map),estimated=tilePlan(layer,map,{exactLimit:10});return {exact:exact.exact,estimatedFlag:estimated.exact,total:exact.total,estimate:estimated.total,same:JSON.stringify([...exact.entries()].map(e=>e.url).sort())===JSON.stringify([...estimated.entries()].map(e=>e.url).sort())}});
 assert.deepEqual([lazy.exact,lazy.estimatedFlag,lazy.same],[true,false,true],JSON.stringify(lazy));
 assert.ok(lazy.estimate>=lazy.total*0.5&&lazy.estimate<=lazy.total*2,`estimate ${lazy.estimate} vs ${lazy.total} tiles`);
 await page.click('#storage-usage-toggle');
 const cell='tr[data-layer="OpenTopoMap"] .storage-usage-offline',button='tr[data-layer="OpenTopoMap"] button';
 await page.waitForFunction(c=>/%$/.test(document.querySelector(c)?.firstChild?.textContent||''),cell,{timeout:20000});
 const before=await page.$eval(cell,el=>({text:el.firstChild.textContent,size:el.querySelector('small')?.textContent,title:el.title}));
 assert.match(before.size||'',/^of [\d.]+ (B|KiB|MiB)$/,'estimated size shown in the cell');
 assert.equal(before.text,'0 %',`nothing stored yet (${before.title})`);
 await page.click(button);
 await page.waitForFunction(b=>document.querySelector(b)?.textContent==='Downloading…',button,{timeout:5000});
 const started=Date.now();
 await page.waitForFunction(c=>document.querySelector(c)?.firstChild?.textContent==='100 %',cell,{timeout:240000});
 const after=await page.$eval(cell,el=>el.title),total=Number(after.match(/of ([\d,]+) tiles/)[1].replace(/,/g,''));
 const seconds=(Date.now()-started)/1000;
 assert.ok(total/seconds<=2.6,`OpenTopoMap downloads respect ~2 tiles/s (${total} tiles in ${seconds.toFixed(1)} s)`);
 assert.equal(await page.$eval(button,el=>el.disabled),true,'nothing left to download');
 // Offline: the tile hosts and the app server are unreachable.
 await context.unroute(/^https:\/\/(tile|backup)\.opentopomap\.org\//);
 await context.route(/^https:\/\/(tile|backup)\.opentopomap\.org\//,route=>{tileRequests++;return route.abort()});
 await context.setOffline(true);down=true;const offlineStart=tileRequests;
 await page.reload();await page.waitForFunction(()=>window.__frost,null,{timeout:20000});
 const pixel=await page.waitForFunction(()=>{const canvas=document.querySelector('#map canvas');if(!canvas)return null;const ctx=canvas.getContext('2d'),w=canvas.width,h=canvas.height,d=ctx.getImageData(w/2|0,h/2|0,1,1).data;return d[0]>150&&d[1]<90&&d[2]<90?[...d]:null},null,{timeout:20000}).then(h=>h.jsonValue());
 console.log(JSON.stringify({lazy,downloaded:total,seconds:+seconds.toFixed(1),title:after,offlineCentrePixel:pixel,networkTileRequestsOffline:tileRequests-offlineStart}));
}finally{await browser.close();await new Promise(r=>server.close(r))}})().catch(e=>{console.error(e);server.close();process.exitCode=1});
