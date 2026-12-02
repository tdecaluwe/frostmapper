// Tiles hidden under an opaque national layer: OpenTopoMap tiles fully inside
// Norway's border (while Kartverket's tiles there are loaded and opaque) are
// neither requested nor drawn, in Web Mercator and reprojected views; no blank
// flash while Kartverket loads, fails or is transparent; toggling brings
// OpenTopoMap back; offline downloads skip hidden tiles. Synthetic tiles.
// Usage: PLAYWRIGHT_MODULE=… OL_NODE_MODULES=<dir with ol, proj4, rbush, quickselect, lit> node tests/occlusion-browser.cjs
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict'),zlib=require('node:zlib');
const ROOT=path.resolve(__dirname,'..'),NODE=process.env.OL_NODE_MODULES||path.dirname(path.dirname(require.resolve('ol/package.json'))),PORT=Number(process.env.PORT||8793);
const rewrite=text=>text.replaceAll('https://esm.sh/ol@10.6.1/','/modules/ol/').replaceAll('https://esm.sh/proj4@2.19.10','/proj4-esm.js').replace('"proj4":"/proj4-esm.js"','"proj4":"/proj4-esm.js","rbush":"/modules/rbush/index.js","quickselect":"/modules/quickselect/index.js"').replace('"lit":"https://esm.sh/lit@3.3.1","lit/":"https://esm.sh/lit@3.3.1/"','"lit":"/modules/lit/index.js","lit/":"/modules/lit/","lit-html":"/modules/lit-html/lit-html.js","lit-html/":"/modules/lit-html/","lit-element/":"/modules/lit-element/","@lit/reactive-element":"/modules/@lit/reactive-element/reactive-element.js","@lit/reactive-element/":"/modules/@lit/reactive-element/"');
function png([r,g,b,a=255]){const row=Buffer.alloc(1+256*4);for(let i=0;i<256;i++)row.set([r,g,b,a],1+i*4);const raw=Buffer.concat(Array(256).fill(row)),crc=b=>{let c=~0;for(const x of b){c^=x;for(let k=0;k<8;k++)c=c>>>1^(0xEDB88320&-(c&1))}return ~c>>>0},chunk=(t,d)=>{const l=Buffer.alloc(4);l.writeUInt32BE(d.length);const td=Buffer.concat([Buffer.from(t),d]),c=Buffer.alloc(4);c.writeUInt32BE(crc(td));return Buffer.concat([l,td,c])},ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(256,0);ihdr.writeUInt32BE(256,4);ihdr.set([8,6,0,0,0],8);return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),chunk('IDAT',zlib.deflateSync(raw)),chunk('IEND',Buffer.alloc(0))])}
const RED=png([200,40,40]),BLUE=png([40,60,200]),CLEAR=png([0,0,0,0]);
const server=http.createServer((req,res)=>{const rel=new URL(req.url,'http://localhost').pathname;
 if(rel==='/proj4-esm.js'){res.setHeader('Content-Type','application/javascript');return res.end("import '/modules/proj4/dist/proj4.js';export default globalThis.proj4;")}
 const file=rel.startsWith('/modules/')?path.join(NODE,rel.slice(9)):path.join(ROOT,rel==='/'?'index.html':rel);
 try{let body=fs.readFileSync(file);if(/\.(js|html)$/.test(file))body=Buffer.from(rewrite(body.toString()));if(rel==='/src/app.js')body=Buffer.concat([body,Buffer.from('\nwindow.__frost={map}\n')]);
  res.setHeader('Content-Type',file.endsWith('.js')?'application/javascript':file.endsWith('.html')?'text/html':file.endsWith('.css')?'text/css':'application/json');res.end(body)}catch{res.statusCode=404;res.end()}});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const results={};

// A page with synthetic tile hosts. kartverket: {delay, status, body, abort} per request.
async function openPage(browser,{loc,projection='EPSG:3857',occlusion=true,kartverket=()=>({}),viewport={width:400,height:300},serviceWorkers='block'}){
 const context=await browser.newContext({viewport,serviceWorkers}),page=await context.newPage(),errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 const otm=[],kv=[];
 await context.route(/^https:\/\/(tile|backup)\.opentopomap\.org\//,route=>{otm.push(route.request().url().match(/(\d+)\/(\d+)\/(\d+)\.png/).slice(1).map(Number));return route.fulfill({contentType:'image/png',headers:{'Access-Control-Allow-Origin':'*'},body:RED})});
 await context.route(/^https:\/\/cache\.kartverket\.no\//,async route=>{const [z,y,x]=route.request().url().match(/(\d+)\/(\d+)\/(\d+)\.png/).slice(1).map(Number);kv.push([z,x,y]);const r=kartverket(z,x,y)??{};if(r.delay)await sleep(r.delay);if(r.abort)return route.abort().catch(()=>{});return route.fulfill({status:r.status??200,contentType:'image/png',headers:{'Access-Control-Allow-Origin':'*'},body:r.body??BLUE}).catch(()=>{})});
 await context.route(/^https:\/\/(?!(tile|backup)\.opentopomap\.org|cache\.kartverket\.no)/,route=>route.abort());
 await context.addInitScript(p=>{localStorage.setItem('frostmapper.projection',p)},projection);
 await page.goto(`http://127.0.0.1:${PORT}/?loc=@${loc}${occlusion?'':'&occlusion=0'}`);
 await page.waitForFunction(()=>window.__frost);
 await page.evaluate(()=>{
  const map=window.__frost.map,byLabel=label=>map.getAllLayers().find(l=>l.get('storageLabel')===label);
  window.__t={map,byLabel,otm:byLabel('OpenTopoMap'),norway:byLabel('Norway'),
   // The colour drawn at a canvas pixel (topmost layer canvas with alpha).
   pixel(fx=0.5,fy=0.5){let out=null;for(const c of document.querySelectorAll('#map .ol-layer canvas')){if(!c.width)continue;const d=c.getContext('2d').getImageData(c.width*fx|0,c.height*fy|0,1,1).data;if(d[3]>0)out=[...d]}return out},
   // Whether a tile [z,x,y] of OTM's grid lies inside Norway's border with the clip margin.
   inside([z,x,y]){const grid=window.__t.otm.getSource().getTileGrid(),e=grid.getTileCoordExtent([z,x,y]),m=(e[2]-e[0])*2/256;return window.__t.norway.get('tileCoverage').classifyExtent([e[0]-m,e[1]-m,e[2]+m,e[3]+m])===2},
   // Render work of the OpenTopoMap layer: tiles drawn and time in renderFrame.
   instrument(){const r=window.__t.otm.getRenderer();if(r.__counted)return;r.__counted=true;const draw=r.drawTile,frame=r.renderFrame;r.stats={drawn:0,ms:0,frames:0};r.drawTile=function(...a){this.stats.drawn++;return draw.apply(this,a)};r.renderFrame=function(...a){const t=performance.now();try{return frame.apply(this,a)}finally{this.stats.ms+=performance.now()-t;this.stats.frames++}}},
   stats(){return {...window.__t.otm.getRenderer().stats}}
  }
 });
 await page.waitForFunction(()=>window.__t.norway.getSource()&&window.__t.norway.getVisible(),null,{timeout:20000});
 return {context,page,otm,kv,errors};
}
// Waits until no tile request has started for `quiet` ms.
async function settle(t,quiet=800,timeout=30000){const start=Date.now();let n=-1,since=Date.now();while(Date.now()-start<timeout){const m=t.otm.length+t.kv.length;if(m!==n){n=m;since=Date.now()}else if(Date.now()-since>=quiet)return;await sleep(100)}}
// A short programmatic pan: render work per frame.
async function pan(page,steps=24){return page.evaluate(async steps=>{const t=window.__t,view=t.map.getView();t.instrument();const before=t.stats();const c=view.getCenter(),r=view.getResolution();for(let i=0;i<steps;i++){view.setCenter([c[0]+r*8*Math.sin(i/steps*2*Math.PI),c[1]+r*8*(1-Math.cos(i/steps*2*Math.PI))]);t.map.renderSync();await new Promise(r=>requestAnimationFrame(r))}view.setCenter(c);const after=t.stats();return {drawn:after.drawn-before.drawn,ms:+(after.ms-before.ms).toFixed(2),frames:after.frames-before.frames}},steps)}

(async()=>{await new Promise(r=>server.listen(PORT,'127.0.0.1',r));const browser=await chromium.launch({headless:true,args:['--no-sandbox'],executablePath:process.env.CHROMIUM_PATH||undefined});try{
 // 1. Inland Norway, Web Mercator and reprojected: requests and render work, before and after.
 for(const [name,projection,loc] of [['mercator','EPSG:3857','61.0,8.5,11.00z'],['laea','EPSG:3035','61.0,8.5,11.00z']]){
  const runs={};
  for(const occlusion of [false,true]){
   const t=await openPage(browser,{loc,projection,occlusion});await settle(t,1500,60000);
   const hidden=await t.page.evaluate(coords=>coords.filter(c=>window.__t.inside(c)).length,t.otm);
   const centre=await t.page.evaluate(()=>window.__t.pixel());
   const work=await pan(t.page);await settle(t,800);
   runs[occlusion?'after':'before']={otmRequests:t.otm.length,otmInsideBorder:hidden,kartverketRequests:t.kv.length,panFrames:work.frames,otmTilesDrawnWhilePanning:work.drawn,otmRenderMs:work.ms,errors:t.errors.length};
   assert.deepEqual(centre?.slice(0,3),[40,60,200],`${name}: Kartverket drawn at the centre`);
   await t.context.close();
  }
  results[name]=runs;
  assert.ok(runs.before.otmInsideBorder>0,`${name}: without occlusion, hidden OTM tiles are requested`);
  if(projection==='EPSG:3857')assert.equal(runs.after.otmInsideBorder,0,`${name}: no OTM request for a tile inside the border`);
  assert.ok(runs.after.otmRequests<runs.before.otmRequests/2,`${name}: OTM requests drop (${runs.before.otmRequests} → ${runs.after.otmRequests})`);
  assert.ok(runs.after.otmTilesDrawnWhilePanning<runs.before.otmTilesDrawnWhilePanning/4,`${name}: OTM draws far fewer tiles`);
 }

 // 2. No blank flash: OTM shown, then Norway (slow tiles) switched on, then off.
 {
  let delay=0;const t=await openPage(browser,{loc:'61.2,9.3,12.00z',kartverket:()=>({delay})}),{page}=t;
  // Hidden, then moved to an area whose Kartverket tiles are not cached.
  await page.evaluate(()=>{const t=window.__t,view=t.map.getView(),c=view.getCenter();t.norway.setVisible(false);view.setCenter([c[0]+60000,c[1]-30000])});
  await page.waitForFunction(()=>{const p=window.__t.pixel();return p&&p[0]===200},null,{timeout:20000});
  await settle(t,800);
  delay=1500;const otmBefore=t.otm.length;
  await page.evaluate(()=>window.__t.norway.setVisible(true));
  const samples=await page.evaluate(async()=>{const out=[];const t0=performance.now();while(performance.now()-t0<3000){out.push(window.__t.pixel()?.slice(0,3)??null);await new Promise(r=>setTimeout(r,25))}return out});
  assert.ok(samples.every(Boolean),'never blank while Kartverket loads');
  assert.deepEqual(samples[0],[200,40,40],'OTM kept until Kartverket arrives');
  assert.deepEqual(samples.at(-1),[40,60,200],'Kartverket drawn once loaded');
  const work=await pan(page);
  // At the view's edge a pan reveals tiles whose Kartverket tile is still
  // loading: the OTM tiles cached there are kept (PENDING), the rest skipped.
  assert.ok(work.drawn<work.frames,`covered OTM tiles are no longer drawn (${work.drawn} in ${work.frames} frames)`);
  // Off again: OTM back at the next frame, from its cache (no requests).
  const back=await page.evaluate(async()=>{window.__t.norway.setVisible(false);const t0=performance.now();while(performance.now()-t0<2000){const p=window.__t.pixel();if(p&&p[0]===200)return performance.now()-t0;await new Promise(r=>requestAnimationFrame(r))}return null});
  assert.ok(back!==null&&back<200,`OTM back promptly (${back} ms)`);
  // Opacity below 1 makes the layer an occluder no more.
  await page.evaluate(()=>{window.__t.norway.setVisible(true)});await settle(t,800);
  const faded=await page.evaluate(async()=>{const t=window.__t;t.norway.setOpacity(0.5);await new Promise(r=>setTimeout(r,300));const s=t.stats(),r=t.otm.getRenderer();t.map.renderSync();return t.stats().drawn-s.drawn});
  assert.ok(faded>0,'OTM drawn under a half-transparent Norway layer');
  results.blankFlash={samples:samples.length,firstKartverketMs:samples.findIndex(p=>p[2]===200)*25,otmBackMs:Math.round(back),otmRequestsDuringToggle:t.otm.length-otmBefore,otmTilesDrawnUnderFadedNorway:faded};
  await t.context.close();
 }

 // 3. Kartverket fails or serves transparent tiles: OTM is loaded after all.
 for(const [name,response] of [['kartverketError',{abort:true}],['kartverketHttpError',{status:500,body:Buffer.from('error')}],['kartverketTransparent',{body:CLEAR}]]){
  const t=await openPage(browser,{loc:'61.0,8.5,11.00z',kartverket:()=>response});
  const ms=await t.page.evaluate(async()=>{const t0=performance.now();while(performance.now()-t0<8000){const p=window.__t.pixel();if(p&&p[0]===200)return performance.now()-t0;await new Promise(r=>setTimeout(r,50))}return null});
  assert.ok(ms!==null,`${name}: OTM drawn`);
  results[name]={otmShownAfterMs:Math.round(ms),otmRequests:t.otm.length};
  await t.context.close();
 }

 // 4. Slow Kartverket on a fresh view: OTM waits for it (no request), however long.
 {
  const t=await openPage(browser,{loc:'61.0,8.5,11.00z',kartverket:()=>({delay:4000})});
  await t.page.waitForFunction(()=>{const p=window.__t.pixel();return p&&p[2]===200},null,{timeout:20000});await settle(t,1500);
  results.slowKartverket={otmRequests:t.otm.length};
  assert.equal(await t.page.evaluate(c=>c.filter(x=>window.__t.inside(x)).length,t.otm),0,'no OTM requests while Kartverket is on its way');
  await t.context.close();
 }

 // 5. Along the border (territorial sea limit west of Norway): partly covered tiles still drawn.
 {
  const t=await openPage(browser,{loc:'61.6707,4.149,13.00z'});await settle(t,1500);
  const [west,east]=await t.page.evaluate(()=>[window.__t.pixel(0.05,0.5),window.__t.pixel(0.95,0.5)]);
  assert.deepEqual(west?.slice(0,3),[200,40,40],'outside the border: OTM');
  assert.deepEqual(east?.slice(0,3),[40,60,200],'inside the border: Kartverket');
  const inside=await t.page.evaluate(c=>c.filter(x=>window.__t.inside(x)).length,t.otm);
  assert.ok(t.otm.length>0&&inside===0,'OTM tiles requested only where not fully covered');
  results.border={otmRequests:t.otm.length,kartverketRequests:t.kv.length};
  await t.context.close();
 }

 // 6. Offline download across the border. OTM tiles count as hidden only
 // where Norway's own tiles are stored: download Norway first (its zoom-16
 // tiles fail), then OTM: hidden tiles are not fetched, except under the
 // failed Norway tiles, where offline the map falls back to OTM.
 {
  let failZ16=false;
  const t=await openPage(browser,{loc:'61.6707,4.149,15.50z',serviceWorkers:'allow',kartverket:z=>failZ16&&z===16?{abort:true}:{}}),{page}=t;await settle(t,1500);
  const rowOf=layer=>`[role=row][data-layer="${layer}"]`,here=layer=>rowOf(layer)+' .here',download=layer=>rowOf(layer)+' frost-progress-button.download';
  const waitFor=(selector,test,timeout=20000)=>page.waitForFunction(([selector,test])=>{const root=document.querySelector('#storage-usage-panel')?.shadowRoot,el=root?.querySelector(selector);return new Function('el','label',`return ${test}`)(el,el?.shadowRoot?.querySelector('button'))},[selector,test],{timeout});
  const needed=()=>page.evaluate(s=>{const m=document.querySelector('#storage-usage-panel').shadowRoot.querySelector(s)?.title.match(/of ~?([\d,]+) tiles/);return m?Number(m[1].replace(/,/g,'')):null},here('OpenTopoMap'));
  const waitNeeded=(test,timeout=15000)=>page.waitForFunction(([s,test])=>{const m=document.querySelector('#storage-usage-panel').shadowRoot.querySelector(s)?.title.match(/of ~?([\d,]+) tiles/);return m&&new Function('n',`return ${test}`)(Number(m[1].replace(/,/g,'')))},[here('OpenTopoMap'),test],{timeout});
  await page.click('#storage-usage-toggle');
  await waitFor(here('OpenTopoMap'),"el&&/ %/.test(el.textContent.trim())");
  const allTiles=await needed();
  // Norway's download, with its zoom-16 tiles failing.
  failZ16=true;const kvStart=t.kv.length;
  await page.click(download('Norway'));
  await waitFor(download('Norway'),"label&&/^Cancel download/.test(label.getAttribute('aria-label'))",5000);
  await waitFor(download('Norway'),"label&&/^Download/.test(label.getAttribute('aria-label'))",240000);
  const kvFailed=t.kv.slice(kvStart).filter(c=>c[0]===16).length;
  await waitNeeded(`n<${allTiles}`);
  const neededAfterNorway=await needed();
  // OTM's download: only tiles not hidden under stored Norway tiles.
  const start=t.otm.length;
  await page.click(download('OpenTopoMap'));
  await waitFor(here('OpenTopoMap'),"el&&/^100 %/.test(el.textContent.trim())",240000);
  const fetched=t.otm.slice(start),inside=await page.evaluate(c=>c.filter(x=>window.__t.inside(x)),fetched);
  // Inside the border: Norway's failed zoom 16, and tiles crossing the view's
  // edge (Norway stored only the view, so its tiles there are incomplete).
  const unexpected=await page.evaluate(c=>{const t=window.__t,grid=t.otm.getSource().getTileGrid(),v=t.map.getView().calculateExtent(t.map.getSize());return c.filter(x=>{if(x[0]===16)return false;const e=grid.getTileCoordExtent(x);return e[0]>=v[0]&&e[1]>=v[1]&&e[2]<=v[2]&&e[3]<=v[3]})},inside);
  assert.ok(inside.some(c=>c[0]===16),'OTM tiles under the failed Norway tiles are fetched');
  assert.deepEqual(unexpected,[],'no other hidden OTM tile is fetched');
  assert.equal(fetched.length,neededAfterNorway,'fetched what the overview counted');
  // Hiding Norway: every OTM tile of the view is needed again.
  await page.evaluate(()=>window.__t.norway.setVisible(false));
  await waitNeeded(`n===${allTiles}`);
  results.offline={otmTilesWithoutNorwayStored:allTiles,kartverketZoom16Failed:kvFailed,otmTilesNeededAfterNorwayDownload:neededAfterNorway,otmFetched:fetched.length,otmFetchedInsideBorder:inside.length,otmFetchedInsideBorderAtZoom16:inside.filter(c=>c[0]===16).length};
  await t.context.close();
 }
 console.log(JSON.stringify(results,null,1));
}finally{await browser.close();await new Promise(r=>server.close(r))}})().catch(e=>{console.error(e);console.error(JSON.stringify(results,null,1));server.close();process.exitCode=1});
