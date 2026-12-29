// "Go to my location" button in the map controls bar: centres the map on the
// browser's position fix, zooms in, marks it, follows projection switches, and
// reports a location the projection can't show.
// Usage: OL_NODE_MODULES=<tests/node-deps/node_modules> node tests/geolocate-browser.cjs
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const ROOT=path.resolve(__dirname,'..'),NODE=process.env.OL_NODE_MODULES||path.join(ROOT,'tests/node-deps/node_modules'),PORT=Number(process.env.PORT||8794);
const LIT='"lit":"/modules/lit/index.js","lit/":"/modules/lit/","lit-html":"/modules/lit-html/lit-html.js","lit-html/":"/modules/lit-html/","lit-element/":"/modules/lit-element/","@lit/reactive-element":"/modules/@lit/reactive-element/reactive-element.js","@lit/reactive-element/":"/modules/@lit/reactive-element/"';
const rewrite=text=>text.replaceAll('https://esm.sh/ol@10.6.1/','/modules/ol/').replaceAll('https://esm.sh/proj4@2.19.10','/proj4-esm.js').replace('"proj4":"/proj4-esm.js"','"proj4":"/proj4-esm.js","rbush":"/modules/rbush/index.js","quickselect":"/modules/quickselect/index.js"').replace('"lit":"https://esm.sh/lit@3.3.1","lit/":"https://esm.sh/lit@3.3.1/"',LIT);
const server=http.createServer((req,res)=>{const rel=new URL(req.url,'http://localhost').pathname;
 if(rel==='/proj4-esm.js'){res.setHeader('Content-Type','application/javascript');return res.end("import '/modules/proj4/dist/proj4.js';export default globalThis.proj4;")}
 const file=rel.startsWith('/modules/')?path.join(NODE,rel.slice(9)):path.join(ROOT,rel==='/'?'index.html':rel);
 try{let body=fs.readFileSync(file);if(/\.(js|html)$/.test(file))body=Buffer.from(rewrite(body.toString()));if(rel==='/src/app.js')body=Buffer.concat([body,Buffer.from('\nwindow.__frost={map}\n')]);
  res.setHeader('Content-Type',file.endsWith('.js')?'application/javascript':file.endsWith('.html')?'text/html':file.endsWith('.css')?'text/css':'application/json');res.end(body)}catch{res.statusCode=404;res.end()}});
(async()=>{await new Promise(r=>server.listen(PORT,'127.0.0.1',r));const browser=await chromium.launch({headless:true,args:['--no-sandbox']});try{
 const origin=`http://127.0.0.1:${PORT}`
 const context=await browser.newContext({viewport:{width:900,height:700},serviceWorkers:'block',permissions:['geolocation'],geolocation:{latitude:62.1,longitude:7.2,accuracy:30}}),page=await context.newPage(),errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 await context.route(/^https:\/\//,route=>route.abort());
 await page.goto(`${origin}/?loc=@50.000000,10.000000,5.00z`);await page.waitForFunction(()=>window.__frost);
 const button=page.locator('#map-controls .frost-geolocate button');
 assert.equal(await button.getAttribute('aria-label'),'Go to my location');
 const state=()=>page.evaluate(async()=>{const {transform}=await import('/modules/ol/proj.js');const map=window.__frost.map,v=map.getView();
  const mark=map.getLayers().getArray().find(l=>l.getZIndex?.()===60)?.getSource().getFeatures().map(f=>f.get('kind'))??[];
  return {lonLat:transform(v.getCenter(),v.getProjection(),'EPSG:4326'),zoom:v.getZoom(),mark,status:document.querySelector('.frost-geolocate').dataset.status,title:document.querySelector('.frost-geolocate button').title}});
 const before=await state();
 await button.click();
 await page.waitForFunction(()=>document.querySelector('.frost-geolocate').dataset.status!=='busy'&&!window.__frost.map.getView().getAnimating(),null,{timeout:10000});
 let after=await state();
 assert.equal(after.status,'found',after.title);
 assert.ok(Math.abs(after.lonLat[0]-7.2)<1e-4&&Math.abs(after.lonLat[1]-62.1)<1e-4,`centred: ${after.lonLat}`);
 assert.ok(after.zoom>before.zoom+8,`zoomed in: ${before.zoom} → ${after.zoom}`);
 assert.deepEqual(after.mark.sort(),['accuracy','position']);

 // The mark follows the device; the view stays.
 const position=()=>page.evaluate(async()=>{const {transform}=await import('/modules/ol/proj.js');const map=window.__frost.map;
  return transform(map.getLayers().getArray().find(l=>l.getZIndex?.()===60).getSource().getFeatures().find(f=>f.get('kind')==='position').getGeometry().getCoordinates(),map.getView().getProjection(),'EPSG:4326')});
 await context.setGeolocation({latitude:62.101,longitude:7.2,accuracy:30});
 await page.waitForTimeout(500);
 assert.ok(Math.abs((await position())[1]-62.101)<1e-4,'mark follows');
 assert.ok(Math.abs((await state()).lonLat[1]-62.1)<1e-4,'view stays');

 // The mark follows a projection switch.
 await page.evaluate(()=>{const s=document.querySelector('#projection');s.value='EPSG:3035';s.dispatchEvent(new Event('change'))});
 await page.waitForTimeout(300);
 after=await state();assert.deepEqual(after.mark.sort(),['accuracy','position'],'mark after projection switch');

 // A location ETRS89-LAEA can't show (its antipode).
 await context.setGeolocation({latitude:-52,longitude:-170,accuracy:30});
 await button.click();
 await page.waitForFunction(()=>document.querySelector('.frost-geolocate').dataset.status!=='busy',null,{timeout:10000});
 after=await state();
 assert.equal(after.status,'error');assert.match(after.title,/outside this projection/);assert.deepEqual(after.mark,[]);

 // Offline: the first fix takes longer than any time limit, with a temporary
 // failure on the way. One search goes on, whatever is pressed meanwhile.
 await page.evaluate(()=>{const map=window.__frost.map,control=map.getControls().getArray().find(c=>c.locate);
  control.stopWatch();control.fix=null;control.setStatus('idle');
  const g=window.__geo={watches:0,cleared:0};
  control.geolocation={watchPosition(ok,fail,options){g.watches++;Object.assign(g,{ok,fail,options});return g.watches},clearWatch(){g.cleared++}}});
 const geo=()=>page.evaluate(()=>({watches:__geo.watches,cleared:__geo.cleared,timeout:__geo.options.timeout??null}));
 await button.click();await button.click();
 assert.equal((await state()).status,'busy');assert.deepEqual(await geo(),{watches:1,cleared:0,timeout:null});
 await page.evaluate(()=>__geo.fail({code:2}));
 after=await state();assert.equal(after.status,'error');assert.match(after.title,/Still trying/);
 await button.click();assert.equal((await geo()).watches,1,'the search goes on after a temporary failure');
 await page.evaluate(()=>__geo.ok({coords:{latitude:61,longitude:8,accuracy:20}}));
 await page.waitForFunction(()=>!window.__frost.map.getView().getAnimating());
 after=await state();assert.equal(after.status,'found');assert.ok(Math.abs(after.lonLat[1]-61)<1e-4,'centred on the late fix');

 // Not watched in the background; watched again on return.
 const visibility=value=>page.evaluate(value=>{Object.defineProperty(document,'visibilityState',{configurable:true,value});document.dispatchEvent(new Event('visibilitychange'))},value);
 await visibility('hidden');assert.equal((await geo()).cleared,1);
 await visibility('visible');assert.equal((await geo()).watches,2);

 // Permission denied.
 await page.evaluate(()=>__geo.fail({code:1}));
 after=await state();assert.equal(after.status,'error');assert.match(after.title,/denied/);

 await page.screenshot({path:process.env.SCREENSHOT||'/dev/null'}).catch(()=>{});
 assert.deepEqual(errors,[]);
 console.log('geolocate: ok');
}finally{await browser.close();server.close()}})().catch(e=>{console.error(e);process.exitCode=1});
