// App state across starts: the view (projection included) and every layer's
// settings are restored when the app opens without a ?loc link; a property
// snow filter loads snow data without turning the snow layer on.
// Usage: OL_NODE_MODULES=<tests/node-deps/node_modules> node tests/app-state-browser.cjs
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const ROOT=path.resolve(__dirname,'..'),NODE=process.env.OL_NODE_MODULES||path.join(ROOT,'tests/node-deps/node_modules'),PORT=Number(process.env.PORT||8792);
const LIT='"lit":"/modules/lit/index.js","lit/":"/modules/lit/","lit-html":"/modules/lit-html/lit-html.js","lit-html/":"/modules/lit-html/","lit-element/":"/modules/lit-element/","@lit/reactive-element":"/modules/@lit/reactive-element/reactive-element.js","@lit/reactive-element/":"/modules/@lit/reactive-element/"';
const rewrite=text=>text.replaceAll('https://esm.sh/ol@10.6.1/','/modules/ol/').replaceAll('https://esm.sh/proj4@2.19.10','/proj4-esm.js').replace('"proj4":"/proj4-esm.js"','"proj4":"/proj4-esm.js","rbush":"/modules/rbush/index.js","quickselect":"/modules/quickselect/index.js"').replace('"lit":"https://esm.sh/lit@3.3.1","lit/":"https://esm.sh/lit@3.3.1/"',LIT);
const server=http.createServer((req,res)=>{const rel=new URL(req.url,'http://localhost').pathname;
 if(rel==='/proj4-esm.js'){res.setHeader('Content-Type','application/javascript');return res.end("import '/modules/proj4/dist/proj4.js';export default globalThis.proj4;")}
 const file=rel.startsWith('/modules/')?path.join(NODE,rel.slice(9)):path.join(ROOT,rel==='/'?'index.html':rel);
 try{let body=fs.readFileSync(file);if(/\.(js|html)$/.test(file))body=Buffer.from(rewrite(body.toString()));if(rel==='/src/app.js')body=Buffer.concat([body,Buffer.from('\nwindow.__frost={map,snowSeasons}\n')]);
  res.setHeader('Content-Type',file.endsWith('.js')?'application/javascript':file.endsWith('.html')?'text/html':file.endsWith('.css')?'text/css':'application/json');res.end(body)}catch{res.statusCode=404;res.end()}});
(async()=>{await new Promise(r=>server.listen(PORT,'127.0.0.1',r));const browser=await chromium.launch({headless:true,args:['--no-sandbox']});try{
 const context=await browser.newContext({viewport:{width:900,height:700},serviceWorkers:'block'}),page=await context.newPage(),errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 await context.route(/^https:\/\//,route=>route.abort());
 await page.goto(`http://127.0.0.1:${PORT}/?loc=@61.500000,9.000000,9.00z`);await page.waitForFunction(()=>window.__frost);
 await page.waitForFunction(()=>!document.querySelector('#layers-map input[type=checkbox]:disabled')||document.querySelectorAll('#layers-map label').length>=4,null,{timeout:20000});
 const click=selector=>page.evaluate(selector=>document.querySelector(selector).click(),selector);
 const checkbox=(menu,text)=>page.evaluate(([menu,text])=>{const label=[...document.querySelectorAll(`#layers-${menu} label`)].find(l=>l.textContent.includes(text));return label?.querySelector('input')},[menu,text]);
 const setChecked=(menu,text,on)=>page.evaluate(([menu,text,on])=>{const input=[...document.querySelectorAll(`#layers-${menu} label`)].find(l=>l.textContent.includes(text)).querySelector('input');if(input.checked!==on)input.click()},[menu,text,on]);
 const isChecked=(menu,text)=>page.evaluate(([menu,text])=>[...document.querySelectorAll(`#layers-${menu} label`)].find(l=>l.textContent.includes(text))?.querySelector('input').checked,[menu,text]);
 await page.waitForFunction(()=>[...document.querySelectorAll('#layers-map label')].find(l=>l.textContent.includes('Norway'))?.querySelector('input').checked,null,{timeout:20000});

 // Change things: projection, layers, snow metric, property filters.
 await page.evaluate(()=>{const s=document.querySelector('#projection');s.value='EPSG:3035';s.dispatchEvent(new Event('change'))});
 await setChecked('map','Norway',false);await setChecked('data','Steepness',true);await setChecked('polar','Antarctica',false);
 const basemap=mode=>click(`#base-map-cards input[value="${mode}"]`);
 const getMapLayers=()=>page.evaluate(()=>Object.fromEntries(window.__frost.map.getLayers().getArray()
  .filter(layer=>layer.get('storageLabel')).map(layer=>[layer.get('storageLabel'),layer.getVisible()])));
 await basemap('aerial');
 assert.equal(await page.locator('#layers-map input:disabled').count(),4,'national cards are disabled in Aerial');
 assert.equal(await page.locator('#layers-polar button').count(),0,'polar cards have layer toggles only');
 assert.equal(await page.locator('#layers-polar input:enabled').count(),2,'both poles can be toggled in Aerial');
 await setChecked('polar','North Pole',false);
 let visibility=await getMapLayers();
 assert.equal(visibility.OpenTopoMap,false,'topographic base is hidden in Aerial');
 for(const name of ['Switzerland','France','Norway','Belgium','Antarctica · BAS'])assert.equal(visibility[name],false);
 assert.equal(await page.evaluate(()=>window.__frost.map.getLayers().getArray().some(layer=>
  layer.getVisible()&&layer.getSource()?.getUrls?.()?.[0]?.includes('World_Imagery'))),true);
 await basemap('topo');
 visibility=await getMapLayers();
 assert.equal(visibility.OpenTopoMap,true,'topographic base is restored');
 assert.equal(await page.locator('#layers-polar label').filter({hasText:'North Pole'}).locator('input').isDisabled(),true);
 assert.equal(visibility.France,true,'selected national overlay returns');
 assert.equal(visibility.Norway,false,'deselected national overlay stays off');
 assert.equal(await isChecked('polar','Antarctica'),false,'deselected BAS overlay stays off');
 await basemap('aerial');
 await setChecked('data','Snow season',true);
 await page.evaluate(()=>{const s=document.querySelector('#snow-season-controls select');s.value='start';s.dispatchEvent(new Event('change'))});
 await setChecked('property','Property listings',true);
 await page.evaluate(()=>{const a=document.querySelector('#properties-area');if(a){a.value='120';a.dispatchEvent(new Event('input'))}});
 await page.evaluate(()=>{const v=window.__frost.map.getView();v.setCenter(v.getCenter().map(c=>c+20000));v.setZoom(v.getZoom()+1)});
 await page.waitForTimeout(800);
 const before=await page.evaluate(()=>{const v=window.__frost.map.getView();return {projection:v.getProjection().getCode(),zoom:v.getZoom(),center:v.getCenter()}});

 // Reopen like a home-screen app: no ?loc.
 await page.goto(`http://127.0.0.1:${PORT}/`);await page.waitForFunction(()=>window.__frost);
 await page.waitForTimeout(300);
 const after=await page.evaluate(()=>{const v=window.__frost.map.getView();return {projection:v.getProjection().getCode(),zoom:v.getZoom(),center:v.getCenter()}});
 assert.equal(after.projection,before.projection,'projection restored');
 assert.ok(Math.abs(after.zoom-before.zoom)<0.05,`zoom restored (${before.zoom} → ${after.zoom})`);
 assert.ok(Math.hypot(after.center[0]-before.center[0],after.center[1]-before.center[1])<50,'centre restored');
 assert.equal(await page.locator('#base-map-cards input:checked').inputValue(),'aerial','Aerial selection restored');
 assert.equal(await page.locator('#layers-map input:disabled').count(),4,'national cards stay disabled after reopening Aerial');
 await basemap('topo');
 await page.waitForFunction(()=>[...document.querySelectorAll('#layers-map label')]
  .find(label=>label.textContent.includes('France'))?.querySelector('input:checked:enabled'));
 assert.equal((await getMapLayers()).France,true,'returning to Topo after reload restores the overlay');
 assert.equal(await isChecked('map','Norway'),false,'Norway stays off');
 assert.equal(await isChecked('polar','Antarctica'),false,'Antarctica stays off');
 assert.equal(await isChecked('polar','North Pole'),false,'North Pole stays off');
 assert.equal(await isChecked('data','Steepness'),true,'steepness stays on');
 assert.equal(await isChecked('data','Snow season'),true,'snow season stays on');
 assert.equal(await page.evaluate(()=>document.querySelector('#snow-season-controls select').value),'start','snow metric restored');
 assert.equal(await isChecked('property','Property listings'),true,'property listings stay on');
 const area=await page.evaluate(()=>document.querySelector('#properties-area')?.value??null);
 if(area!==null)assert.equal(area,'120','property area filter restored');

 // A snow filter on properties: data loads, the snow layer is not shown.
 await setChecked('data','Snow season',false);
 await page.evaluate(()=>{const d=document.querySelector('#properties-days');d.value='60';d.dispatchEvent(new Event('input'))});
 const snow=await page.evaluate(()=>{const s=window.__frost.snowSeasons;return {checked:s.toggle.checked,visible:s.layer.getVisible(),opacity:s.layer.getOpacity(),panelHidden:s.panel.hidden}});
 assert.deepEqual(snow,{checked:false,visible:true,opacity:0,panelHidden:true},'snow data without showing the snow layer');
 await page.evaluate(()=>{const d=document.querySelector('#properties-days');d.value='0';d.dispatchEvent(new Event('input'))});
 assert.equal(await page.evaluate(()=>window.__frost.snowSeasons.layer.getVisible()),false,'snow data released with the filter');
 assert.deepEqual(errors,[]);
 console.log(JSON.stringify({before,after,snow,area,errors}));
}finally{await browser.close();await new Promise(r=>server.close(r))}})().catch(e=>{console.error(e);server.close();process.exitCode=1});
