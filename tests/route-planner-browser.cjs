// Route overview: a new browser starts without routes; saved routes
// (tests/fixtures/planner-routes.json) load, and routes can be created, renamed, styled, duplicated, reversed, deleted and restored;
// everything is kept across starts. Terrain requests are blocked, so routes
// edited here fall back to direct legs.
// Usage: node tests/route-planner-browser.cjs (after npm install --prefix tests/node-deps)
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const ROOT=path.resolve(__dirname,'..'),NODE=process.env.OL_NODE_MODULES||path.join(ROOT,'tests/node-deps/node_modules'),PORT=Number(process.env.PORT||8793);
const LIT='"lit":"/modules/lit/index.js","lit/":"/modules/lit/","lit-html":"/modules/lit-html/lit-html.js","lit-html/":"/modules/lit-html/","lit-element/":"/modules/lit-element/","@lit/reactive-element":"/modules/@lit/reactive-element/reactive-element.js","@lit/reactive-element/":"/modules/@lit/reactive-element/"';
const rewrite=text=>text.replaceAll('https://esm.sh/ol@10.6.1/','/modules/ol/').replaceAll('https://esm.sh/proj4@2.19.10','/proj4-esm.js').replace('"proj4":"/proj4-esm.js"','"proj4":"/proj4-esm.js","rbush":"/modules/rbush/index.js","quickselect":"/modules/quickselect/index.js"').replace('"lit":"https://esm.sh/lit@3.3.1","lit/":"https://esm.sh/lit@3.3.1/"',LIT);
const server=http.createServer((req,res)=>{const rel=new URL(req.url,'http://localhost').pathname;
 if(rel==='/proj4-esm.js'){res.setHeader('Content-Type','application/javascript');return res.end("import '/modules/proj4/dist/proj4.js';export default globalThis.proj4;")}
 const file=rel.startsWith('/modules/')?path.join(NODE,rel.slice(9)):path.join(ROOT,rel==='/'?'index.html':rel);
 try{let body=fs.readFileSync(file);if(/\.(js|html)$/.test(file))body=Buffer.from(rewrite(body.toString()));if(rel==='/src/app.js')body=Buffer.concat([body,Buffer.from('\nwindow.__frost={map,planner}\n')]);
  res.setHeader('Content-Type',file.endsWith('.js')?'application/javascript':file.endsWith('.html')?'text/html':file.endsWith('.css')?'text/css':'application/json');res.end(body)}catch{res.statusCode=404;res.end()}});
// Saved routes with computed results.
const SEEDS=JSON.parse(fs.readFileSync(path.join(ROOT,'tests/fixtures/planner-routes.json'))).routes;
(async()=>{await new Promise(r=>server.listen(PORT,'127.0.0.1',r));const browser=await chromium.launch({headless:true,args:['--no-sandbox']});try{
 const context=await browser.newContext({viewport:{width:900,height:700},serviceWorkers:'block'}),page=await context.newPage(),errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 await context.route(/^https:\/\//,route=>route.abort());
 const open=async()=>{await page.waitForFunction(()=>window.__frost?.planner);await page.waitForFunction(()=>document.querySelectorAll('.route-item').length>0,null,{timeout:20000})};
 // A new browser starts without routes.
 await page.goto(`http://127.0.0.1:${PORT}/?loc=@62.200000,7.650000,10.00z`);await page.waitForFunction(()=>window.__frost?.planner);await page.waitForTimeout(600);
 assert.equal(await page.evaluate(()=>window.__frost.planner.routes.list().length),0);
 assert.ok(await page.$eval('.route-empty',n=>!n.hidden),'the empty list says how to start');
 // A newly committed terrain edit starts without a debounce. Replacements
 // in the same task cancel earlier timers and use only the last revision.
 const changes=await page.evaluate(()=>{
  const p=window.__frost.planner;
  const route=p.routes.add({points:[[7.48,62.101],[7.49,62.111]],preset:'skitour'});
  const finalPoints=[[7.493,62.105],[7.495,62.116]];
  p.edit(route.id);
  const setTimer=window.setTimeout, timers=new Map(), fired=[];
  const schedule=window.queueMicrotask;
  const test=window.__frost.routeDispatchTest={fired,microtasks:0,firstSkipped:false};
  window.queueMicrotask=fn=>schedule(()=>{
   test.microtasks++;
   fn();
   test.firstSkipped=!p.jobs.get(route.id)?.job;
  });
  window.setTimeout=(fn,ms,...args)=>{
   if(typeof fn!=='function')return setTimer(fn,ms,...args);
   const handle=setTimer((...values)=>{fired.push(handle);fn.apply(window,values)},ms,...args);
   timers.set(handle,ms);
   return handle;
  };
  try {
   p.ensureComputed(route,{interactive:true});
   const first=p.jobs.get(route.id).timer;
   p.routes.update(route.id,{points:[[7.491,62.101],[7.492,62.112]]});
   const middle=p.jobs.get(route.id).timer;
   p.routes.update(route.id,{points:finalPoints});
   const last=p.jobs.get(route.id).timer;
   return {id:route.id,first,middle,last,finalPoints,delays:[first,middle,last].map(timer=>timers.get(timer)??null)};
  } finally { window.setTimeout=setTimer; window.queueMicrotask=schedule; }
 });
 assert.deepEqual(changes.delays,[null,150,150],'the first edit starts without a timer');
 await page.waitForFunction(id=>!window.__frost.planner.jobs.has(id),changes.id);
 const settled=await page.evaluate(({id,first,middle,last})=>{
  const route=window.__frost.planner.routes.get(id);
  return {
   timers:window.__frost.routeDispatchTest.fired.filter(timer=>[first,middle,last].includes(timer)),
   firstSkipped:window.__frost.routeDispatchTest.firstSkipped,
   endpoints:[route.paths[0][0],route.paths[0].at(-1)],
  };
 },changes);
 assert.deepEqual(settled.timers,[changes.last],'only the final timer dispatched');
 assert.equal(settled.firstSkipped,true,'the first queued dispatch respected the newer edit');
 assert.deepEqual(settled.endpoints,changes.finalPoints);
 const immediate=await page.evaluate(async id=>{
  const p=window.__frost.planner;
  p.routes.update(id,{points:[[7.494,62.107],[7.497,62.119]]});
  const deferred=!p.jobs.get(id)?.job;
  await Promise.resolve();
  return {deferred,started:Boolean(p.jobs.get(id)?.job)};
 },changes.id);
 assert.deepEqual(immediate,{deferred:true,started:true},'a fresh edit submits in the next microtask');
 await page.waitForFunction(id=>!window.__frost.planner.jobs.has(id),changes.id);
 await page.evaluate(id=>window.__frost.planner.routes.remove(id),changes.id);

 // Then saved routes, written before the next start (the page saves its own
 // state when it unloads, so after that).
 await page.addInitScript(routes=>{
  if(sessionStorage.getItem('fixtures'))return
  sessionStorage.setItem('fixtures','1')
  const key='frostmapper.state.v1',stored=JSON.parse(localStorage.getItem(key)||'{}')
  localStorage.setItem(key,JSON.stringify({...stored,routes}))
 },SEEDS);
 await page.goto(`http://127.0.0.1:${PORT}/?loc=@62.200000,7.650000,10.00z`);await open();
 const names=()=>page.$$eval('.route-item .route-title',nodes=>nodes.map(n=>n.textContent));
 const state=()=>page.evaluate(()=>window.__frost.planner.routes.list().map(r=>({id:r.id,name:r.name,group:r.group,points:r.points,style:r.style,visible:r.visible,pending:window.__frost.planner.isPending(r),computed:Boolean(r.computedFor)})));

 // Every saved route, with its stored terrain result (no job).
 let routes=await state();
 assert.equal(routes.length,SEEDS.length);
 assert.ok(routes.every(r=>r.group==='Example routes'&&r.computed&&!r.pending),'saved results need no recomputation');
 assert.deepEqual(await names(),SEEDS.map(s=>s.name));
 assert.ok(await page.evaluate(()=>window.__frost.planner.lineSource.getFeatures().length)>=SEEDS.length);
 assert.equal(await page.$eval('.route-group-name',n=>n.textContent),'Example routes');

 const menu=async index=>{await page.evaluate(i=>document.querySelectorAll('.route-item-menu')[i].querySelector('summary').click(),index);await page.waitForTimeout(50)};
 const action=async(index,text)=>{await menu(index);await page.evaluate(([i,text])=>[...document.querySelectorAll('.route-item-menu')[i].querySelectorAll('.route-action')].find(b=>b.textContent===text).click(),[index,text])};

 // Rename (in the open routes menu).
 await page.evaluate(()=>{document.querySelector('#menu-routes').open=true});
 await action(0,'Rename');await page.fill('.route-rename','Start day');await page.press('.route-rename','Enter');
 assert.equal((await names())[0],'Start day');
 // Style: a palette colour, width and dash.
 await menu(0);await page.evaluate(()=>document.querySelectorAll('.route-item-menu')[0].querySelectorAll('.route-swatch')[2].click());
 await page.evaluate(()=>{const [w]=document.querySelectorAll('.route-item-menu')[0].querySelectorAll('.route-line-style select');w.value='6';w.dispatchEvent(new Event('change'))});
 await page.evaluate(()=>{const [,d]=document.querySelectorAll('.route-item-menu')[0].querySelectorAll('.route-line-style select');d.value='dotted';d.dispatchEvent(new Event('change'))});
 routes=await state();assert.deepEqual(routes[0].style,{color:'#165dce',width:6,dash:'dotted'});
 assert.ok(await page.evaluate(()=>document.querySelectorAll('.route-item-menu')[0].open),'menu stays open while styling');
 // Duplicate (named copy, renamed at once), then reverse the copy.
 await action(0,'Duplicate');
 assert.equal(await page.inputValue('.route-rename'),'Start day (copy)');await page.press('.route-rename','Escape');
 routes=await state();assert.equal(routes.length,SEEDS.length+1);assert.equal(routes[1].name,'Start day (copy)');
 await action(1,'Reverse');
 const reversed=(await state())[1];
 assert.deepEqual(reversed.points,routes[1].points.slice().reverse());assert.ok(reversed.computed&&!reversed.pending,'reversing keeps the result');
 // Delete needs a confirmation.
 const lastName=(await names()).at(-1);
 await action(SEEDS.length,'Delete');assert.equal((await state()).length,SEEDS.length+1);
 await page.evaluate(i=>[...document.querySelectorAll('.route-item-menu')[i].querySelectorAll('.route-action')].find(b=>b.textContent==='Confirm delete').click(),SEEDS.length);
 assert.equal((await state()).length,SEEDS.length);assert.ok(!(await names()).includes(lastName));
 // Visibility of a group.
 await page.evaluate(()=>document.querySelector('.route-group-heading input').click());
 assert.ok((await state()).every(r=>!r.visible));
 await page.evaluate(()=>document.querySelector('.route-group-heading input').click());

 // A new route: two taps, then Done.
 await page.evaluate(()=>document.querySelector('.route-new').click());
 assert.ok(await page.evaluate(()=>window.__frost.planner.editing));
 const size=await page.evaluate(()=>window.__frost.map.getSize());
 await page.mouse.click(size[0]/2-120,size[1]/2+150);await page.waitForTimeout(400);
 await page.mouse.click(size[0]/2+120,size[1]/2+180);await page.waitForTimeout(400);
 let mine=(await state()).find(r=>!r.group);assert.equal(mine.points.length,2);assert.equal(mine.name,`Route ${SEEDS.length+1}`);
 await page.evaluate(()=>document.querySelector('.route-planner-toolbar button[title=Undo]').click());
 assert.equal((await state()).find(r=>!r.group).points.length,1);
 await page.evaluate(()=>document.querySelector('.route-planner-toolbar button[title=Redo]').click());
 await page.evaluate(()=>document.querySelector('.route-planner-toolbar button[title=Done]').click());
 assert.ok(!(await page.evaluate(()=>window.__frost.planner.editing)));
 assert.equal(await page.$eval('.route-group-name',n=>n.textContent),'My routes');
 // Active costs: changing them recomputes nothing; added segments take them.
 const mineId=(await state()).find(r=>!r.group).id;
 await page.evaluate(id=>window.__frost.planner.edit(id),mineId);
 const costsOf=()=>page.evaluate(id=>window.__frost.planner.ownCosts(window.__frost.planner.routes.get(id)).map(c=>c.preset),mineId);
 const preset=name=>page.evaluate(name=>document.querySelector(`.route-presets button[title="${name}"]`).click(),name);
 await page.waitForFunction(id=>!window.__frost.planner.isPending(window.__frost.planner.routes.get(id)),mineId,{timeout:20000});
 await preset('Crow fly');
 assert.equal(await page.$eval('.route-presets button[title="Crow fly"]',b=>b.getAttribute('aria-pressed')),'true');
 assert.deepEqual(await costsOf(),['hiking']);
 assert.ok(!(await page.evaluate(id=>window.__frost.planner.isPending(window.__frost.planner.routes.get(id)),mineId)),'no recomputation');
 await page.mouse.click(size[0]/2+200,size[1]/2-100);await page.waitForTimeout(300);
 assert.deepEqual(await costsOf(),['hiking','direct']);
 await page.waitForFunction(id=>!window.__frost.planner.isPending(window.__frost.planner.routes.get(id)),mineId,{timeout:20000});
 // Terrain is blocked here: the terrain segment fails, the crow-fly one does not.
 assert.deepEqual(await page.evaluate(id=>window.__frost.planner.routes.get(id).failed,mineId),[true,false]);
 // A waypoint inserted into a segment gives both halves the active costs; undo restores.
 await preset('Crosscountry');
 const split=await page.evaluate(id=>{const p=window.__frost.planner,r=p.routes.get(id),[a,b]=[r.points[1],r.points[2]];return p.map.getPixelFromCoordinate(p.project([(a[0]+b[0])/2,(a[1]+b[1])/2],p.drawCenter))},mineId);
 await page.mouse.click(split[0],split[1]);await page.waitForTimeout(400);
 assert.deepEqual(await costsOf(),['hiking','crosscountry','crosscountry']);
 await page.evaluate(()=>document.querySelector('.route-planner-toolbar button[title=Undo]').click());
 assert.deepEqual(await costsOf(),['hiking','direct']);
 assert.equal(await page.$eval('.route-presets button[title="Crosscountry"]',b=>b.getAttribute('aria-pressed')),'true','undo keeps the active costs');
 await page.evaluate(()=>document.querySelector('.route-planner-toolbar button[title=Done]').click());
 // An empty new route is discarded.
 await page.evaluate(()=>document.querySelector('.route-new').click());
 await page.evaluate(()=>document.querySelector('.route-planner-toolbar button[title=Done]').click());
 assert.equal((await state()).length,SEEDS.length+1);

 await page.evaluate(()=>{document.querySelector('#menu-routes').open=true});
 // Details: tapping a saved route opens its profile.
 await page.evaluate(()=>{const p=window.__frost.planner,r=p.routes.list().find(r=>r.group);p.inspect(r.id)});
 assert.equal(await page.$eval('#route-details-title',n=>n.textContent),'Start day');
 assert.ok(await page.$eval('.route-profile',n=>n.querySelectorAll('path').length)===2,'profile drawn');

 // Everything is kept across starts.
 const before=await state();
 await page.evaluate(()=>dispatchEvent(new Event('pagehide')));
 await page.goto(`http://127.0.0.1:${PORT}/?loc=@62.200000,7.650000,10.00z`);await open();
 const after=await state();
 const plain=list=>list.map(({pending,computed,points,...r})=>({...r,computed:r.group?computed:null,points:points.map(p=>p.map(v=>Math.round(v*1e6)/1e6))}));
 assert.deepEqual(plain(after),plain(before));
 assert.ok(after.filter(r=>r.group).every(r=>!r.pending),'stored results are reused');
 assert.deepEqual(await page.evaluate(()=>window.__frost.planner.routes.list().find(r=>!r.group).legCosts.map(c=>c?.preset??null)),['hiking','direct'],'segment costs kept');
 assert.ok(!(await page.$('.route-restore')),'no seeded routes to add');
 // One-time reset: a browser whose routes were saved before it starts with
 // none, and none are seeded on the following start either.
 assert.ok((await state()).length>0);
 await page.addInitScript(()=>{
  if(sessionStorage.getItem('before-reset'))return
  sessionStorage.setItem('before-reset','1')
  const key='frostmapper.state.v1',stored=JSON.parse(localStorage.getItem(key));delete stored['routes-reset'];localStorage.setItem(key,JSON.stringify(stored))
 });
 for(let start=0;start<2;start++){
  await page.goto(`http://127.0.0.1:${PORT}/?loc=@62.200000,7.650000,10.00z`);await page.waitForFunction(()=>window.__frost?.planner);await page.waitForTimeout(600);
  assert.equal((await state()).length,0,`no routes after the reset (start ${start+1})`);
  assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem('frostmapper.state.v1')).routes),[]);
 }
 assert.deepEqual(errors,[]);
 console.log('route planner browser test passed');
}finally{await browser.close();server.close()}})().catch(error=>{console.error(error);process.exitCode=1});
