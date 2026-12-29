// Offline start: load the app once online (including a Grieger switch, so the
// spline job runs), let the service worker fill its cache, then go offline
// and reload. The app must start, switch projection and render without errors.
// Usage: OL_NODE_MODULES=<dir with ol, proj4, rbush, quickselect> node tests/offline-start-browser.cjs
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const ROOT=path.resolve(__dirname,'..'),NODE=process.env.OL_NODE_MODULES||path.dirname(path.dirname(require.resolve('ol/package.json'))),PORT=Number(process.env.PORT||8790);
const rewrite=text=>text.replaceAll('https://esm.sh/ol@10.6.1/','/modules/ol/').replaceAll('https://esm.sh/proj4@2.19.10','/proj4-esm.js').replace('"proj4":"/proj4-esm.js"','"proj4":"/proj4-esm.js","rbush":"/modules/rbush/index.js","quickselect":"/modules/quickselect/index.js"').replace('"lit":"https://esm.sh/lit@3.3.1","lit/":"https://esm.sh/lit@3.3.1/"','"lit":"/modules/lit/index.js","lit/":"/modules/lit/","lit-html":"/modules/lit-html/lit-html.js","lit-html/":"/modules/lit-html/","lit-element/":"/modules/lit-element/","@lit/reactive-element":"/modules/@lit/reactive-element/reactive-element.js","@lit/reactive-element/":"/modules/@lit/reactive-element/"');
// Playwright's offline mode does not cover the service worker's own fetches,
// so the server also drops every connection while 'down'.
let down=false;
const server=http.createServer((req,res)=>{if(down){req.socket.destroy();return}const rel=new URL(req.url,'http://localhost').pathname;
 if(rel==='/proj4-esm.js'){res.setHeader('Content-Type','application/javascript');return res.end("import '/modules/proj4/dist/proj4.js';export default globalThis.proj4;")}
 const file=rel.startsWith('/modules/')?path.join(NODE,rel.slice(9)):path.join(ROOT,rel==='/'?'index.html':rel);
 try{let body=fs.readFileSync(file);if(/\.(js|html)$/.test(file))body=Buffer.from(rewrite(body.toString()));if(rel==='/src/app.js')body=Buffer.concat([body,Buffer.from('\nwindow.__frost={map,contourReprojection}\n')]);
  res.setHeader('Content-Type',file.endsWith('.js')?'application/javascript':file.endsWith('.html')?'text/html':file.endsWith('.css')?'text/css':file.endsWith('.webmanifest')?'application/manifest+json':'application/json');res.end(body)}catch{res.statusCode=404;res.end()}});
(async()=>{await new Promise(r=>server.listen(PORT,'127.0.0.1',r));const browser=await chromium.launch({headless:true,args:['--no-sandbox']});try{
 const context=await browser.newContext({viewport:{width:900,height:700}}),page=await context.newPage(),errors=[];
 page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error'&&!/Failed to load resource|net::ERR|tile/i.test(m.text()))errors.push(m.text())});
 await context.addInitScript(()=>{localStorage.setItem('frostmapper.projection','EPSG:3857')});
 await page.goto(`http://127.0.0.1:${PORT}/?loc=@61.5,9.0,6.00z`);await page.waitForFunction(()=>window.__frost);
 const switchToGrieger=()=>page.evaluate(async()=>{const s=document.querySelector('#projection');s.value='FROST:TRIPTYCHIAL';s.dispatchEvent(new Event('change'));const m=window.__frost.contourReprojection,t=performance.now();while(m.signature!=='FROST:TRIPTYCHIAL'&&performance.now()-t<60000)await new Promise(r=>setTimeout(r,100));return m.signature});
 assert.equal(await switchToGrieger(),'FROST:TRIPTYCHIAL');
 // Wait until the worker controls the page and its cache stops growing.
 await page.waitForFunction(()=>navigator.serviceWorker.controller);
 const cacheSize=()=>page.evaluate(async()=>(await (await caches.open('frostmapper-app-v2')).keys()).length);
 // The page reports what it loaded once the worker is active; precaching
 // then runs in the worker. Wait for it to start before waiting for it to settle.
 for(let i=0;i<120&&!await page.evaluate(async()=>(await (await caches.open('frostmapper-app-v2')).keys()).some(r=>new URL(r.url).pathname==='/src/app.js'));i++)await page.waitForTimeout(250);
 let last=-1,now=await cacheSize();for(let i=0;i<40&&now!==last;i++){await page.waitForTimeout(500);last=now;now=await cacheSize()}
 const cached=await page.evaluate(async()=>(await (await caches.open('frostmapper-app-v2')).keys()).map(r=>new URL(r.url).pathname+new URL(r.url).search));
 assert.ok(cached.some(u=>u.startsWith('/src/app.js')),'app entry cached');assert.ok(cached.includes('/'),'index cached');
 // Offline: reload, start, switch projection again (spline from IndexedDB, job module from cache).
 await context.setOffline(true);down=true;errors.length=0;
 const failed=[];page.on('requestfailed',r=>failed.push(r.url()+' '+(r.failure()?.errorText||'')));page.on('console',m=>failed.push('console '+m.type()+': '+m.text().slice(0,200)));
 await page.reload();try{await page.waitForFunction(()=>window.__frost,null,{timeout:20000})}catch(error){console.error('OFFLINE START FAILED',JSON.stringify({errors,failed:failed.slice(0,25),cachedCount:cached.length,cachedSample:cached.filter(u=>/app|offline|register|proj/.test(u)).slice(0,20)},null,1));throw error}
 await switchToGrieger();
 const offline=await page.evaluate(()=>({projection:window.__frost.map.getView().getProjection().getCode(),signature:window.__frost.contourReprojection.signature,layers:window.__frost.map.getLayers().getLength()}));
 if(offline.signature!=='FROST:TRIPTYCHIAL')console.error('OFFLINE SPLINE',JSON.stringify({offline,failed:failed.filter(f=>!/opentopomap|kartverket|geopf|thredds|arcgis|amazonaws|geonorge|geo.admin|xgeo|nve|jsdelivr/.test(f)).slice(0,30)},null,1))
 assert.equal(offline.signature,'FROST:TRIPTYCHIAL','distortion spline ready offline');
 // Requests the worker does not handle fail in it, without reaching the network.
 const direct=await page.evaluate(async()=>{const url='https://server.arcgisonline.com/offline-check';return {online:navigator.onLine,controlled:!!navigator.serviceWorker.controller,failed:await fetch(url).then(()=>false,()=>true)}});
 assert.deepEqual(direct,{online:false,controlled:true,failed:true});
 // The Swiss layer reads its WMTS capabilities from swisstopo at startup; offline it is
 // reported unavailable and disabled (tile caching is not part of offline start).
 assert.deepEqual(errors.filter(e=>!/^Switzerland TypeError: Failed to fetch/.test(e)),[]);
 console.log(JSON.stringify({cachedFiles:cached.length,offline,errors}));
}finally{await browser.close();await new Promise(r=>server.close(r))}})().catch(e=>{console.error(e);server.close();process.exitCode=1});
