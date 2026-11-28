const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const ROOT=path.resolve(__dirname,'..'),NODE=process.env.OL_NODE_MODULES||path.dirname(path.dirname(require.resolve('ol/package.json')));
const fixture=fs.readFileSync(path.join(ROOT,'tests/fixtures/cadastre/oslo-parcel.gml'),'utf8'),empty=fixture.replace(/<wfs:member>[\s\S]*?<\/wfs:member>/g,'');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==','base64');
const server=http.createServer((req,res)=>{
 const rel=new URL(req.url,'http://localhost').pathname;
 if(rel==='/proj4-esm.js'){res.setHeader('Content-Type','application/javascript');res.end("import '/modules/proj4/dist/proj4.js';export default globalThis.proj4;");return}
 const file=rel.startsWith('/modules/')?path.join(NODE,rel.slice(9)):path.join(ROOT,rel);
 try{let body=fs.readFileSync(file);if(file.endsWith('cadastre.html'))body=Buffer.from(body.toString().replace('https://esm.sh/ol@10.6.1/','/modules/ol/').replace('https://esm.sh/proj4@2.19.10','/proj4-esm.js').replace('"proj4":"/proj4-esm.js"','"proj4":"/proj4-esm.js","rbush":"/modules/rbush/index.js","quickselect":"/modules/quickselect/index.js"'));
 res.setHeader('Content-Type',file.endsWith('.js')?'application/javascript':file.endsWith('.html')?'text/html':file.endsWith('.css')?'text/css':'application/xml');res.end(body)}catch{res.statusCode=404;res.end()}
});
(async()=>{
 await new Promise(r=>server.listen(8774,'127.0.0.1',r));const browser=await chromium.launch({...(process.env.CHROMIUM_PATH?{executablePath:process.env.CHROMIUM_PATH}:{}),headless:true,args:['--no-sandbox']});
 try{
  const context=await browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:1,hasTouch:true,isMobile:true}),page=await context.newPage(),errors=[],queries=[],tiles=[];page.on('pageerror',e=>errors.push(e.message));
  let mode='normal';
  await context.route('https://wms.geonorge.no/**',route=>{tiles.push(route.request().url());return route.fulfill({contentType:'image/png',headers:{'Access-Control-Allow-Origin':'*'},body:png})});
  await context.route('https://wfs.geonorge.no/**',async route=>{
   const url=new URL(route.request().url());queries.push(url);const current=mode;
   if(current==='slow')await new Promise(r=>setTimeout(r,300));
   const body=current==='empty'?empty:current==='error'?'<ows:ExceptionReport xmlns:ows="http://www.opengis.net/ows/1.1"><ows:Exception><ows:ExceptionText>error</ows:ExceptionText></ows:Exception></ows:ExceptionReport>':fixture;
   try{await route.fulfill({contentType:'application/gml+xml',headers:{'Access-Control-Allow-Origin':'*'},body})}catch{}
  });
  await page.goto('http://127.0.0.1:8774/tests/cadastre.html');await page.waitForFunction(()=>window.cadastre);await page.waitForTimeout(100);
  assert.equal(tiles.length,0);assert.equal(queries.length,0);
  await page.locator('#cadastre-toggle').check();await page.waitForFunction(()=>window.cadastre.layer.getVisible());
  for(let i=0;i<30&&!tiles.length;i++)await page.waitForTimeout(50);assert.ok(tiles.length);assert.equal(queries.length,0);
  assert.equal(new URL(tiles[0]).searchParams.get('LAYERS'),'eiendomsgrense,teig');
  await page.touchscreen.tap(195,422);await page.waitForFunction(()=>document.querySelector('.parcel-panel h2')?.textContent==='208/898');
  const text=await page.locator('.parcel-panel').innerText();assert.match(text,/OSLO/);assert.match(text,/4[,.\s]046[,.]6/);
  assert.equal(queries.length,1);assert.match(queries[0].searchParams.get('filter'),/app:område/);
  assert.equal(await page.evaluate(()=>cadastre.selection.getFeatures()[0].getGeometry().getType()),'Polygon');
  await page.evaluate(()=>cadastre.inspect(map.getView().getCenter()));assert.equal(queries.length,1,'selected parcel cache reused');
  for(const code of ['EPSG:25833','EPSG:3035','FROST:TRIPTYCHIAL','EPSG:3857']){
   await page.evaluate(code=>changeProjection(code),code);
   assert.equal(await page.evaluate(()=>cadastre.selection.getFeatures()[0].getGeometry().intersectsCoordinate(map.getView().getCenter())),true,code);
  }
  // A new query must not be replaced by a late old response after a rapid click.
  mode='slow';await page.evaluate(()=>{cadastre.inspect([0,0]);cadastre.inspect(map.getView().getCenter().map((v,i)=>v+(i?0:500)))});await page.waitForTimeout(50);mode='empty';
  await page.evaluate(()=>cadastre.inspect(map.getView().getCenter().map((v,i)=>v+(i?0:1000))));
  await page.waitForFunction(()=>document.querySelector('.parcel-panel')?.textContent.includes('No registered parcel'));await page.waitForTimeout(400);
  assert.match(await page.locator('.parcel-panel').innerText(),/No registered parcel/);assert.equal(await page.evaluate(()=>cadastre.selection.getFeatures().length),0);
  mode='error';await page.evaluate(()=>cadastre.inspect(map.getView().getCenter().map((v,i)=>v+(i?0:2000))));assert.match(await page.locator('.parcel-panel').innerText(),/lookup failed/);
  mode='normal';await page.evaluate(()=>{cadastre.service.cache.clear();return cadastre.inspect(map.getView().getCenter())});
  await page.locator('[aria-label="Close parcel details"]').click();assert.equal(await page.locator('.parcel-panel').isVisible(),false);assert.equal(await page.evaluate(()=>cadastre.selection.getFeatures().length),0);
  await page.evaluate(()=>cadastre.inspect(map.getView().getCenter()));await page.locator('#cadastre-toggle').uncheck();assert.equal(await page.locator('.parcel-panel').isVisible(),false);assert.equal(await page.evaluate(()=>cadastre.selection.getFeatures().length),0);
  assert.deepEqual(errors,[]);console.log(JSON.stringify({rasterRequests:tiles.length,vectorRequests:queries.length,noBackgroundVectors:true,clickable:true,cacheReused:true,projectionChanges:4,lateResponseIgnored:true,serviceErrorsHandled:true,errors}));
 }finally{await browser.close();await new Promise(r=>server.close(r))}
})().catch(e=>{console.error(e);server.close();process.exitCode=1});
