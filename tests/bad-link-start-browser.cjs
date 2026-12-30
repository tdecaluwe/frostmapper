// Starts on a bad connection after a deployment: a new version's index gets
// through but its files stall. The app must keep starting from the version it
// has complete, and change to the new one once all of its files are stored.
// Usage: OL_NODE_MODULES=<dir with ol, proj4, rbush, quickselect, lit> node tests/bad-link-start-browser.cjs
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const ROOT=path.resolve(__dirname,'..'),NODE=process.env.OL_NODE_MODULES||path.dirname(path.dirname(require.resolve('ol/package.json'))),PORT=Number(process.env.PORT||8791);
const rewrite=text=>text.replaceAll('https://esm.sh/ol@10.6.1/','/modules/ol/').replace('"proj4":"https://esm.sh/proj4@2.19.10"','"proj4":"/proj4-esm.js","rbush":"/modules/rbush/index.js","quickselect":"/modules/quickselect/index.js"').replaceAll('https://esm.sh/proj4@2.19.10','/proj4-esm.js').replace('"lit":"https://esm.sh/lit@3.3.1","lit/":"https://esm.sh/lit@3.3.1/"','"lit":"/modules/lit/index.js","lit/":"/modules/lit/","lit-html":"/modules/lit-html/lit-html.js","lit-html/":"/modules/lit-html/","lit-element/":"/modules/lit-element/","@lit/reactive-element":"/modules/@lit/reactive-element/reactive-element.js","@lit/reactive-element/":"/modules/@lit/reactive-element/"').replace(/<link rel="stylesheet" href="https:\/\/cdn[^>]*>/,'<link rel="stylesheet" href="/modules/ol/ol.css">');
// `version` is the deployed one: the index names app.js, and app.js a module, with its tag.
// `link`: 'good', 'stalled' (only the index and sw.js get through) or 'down'.
let version='one',link='good',requests=[],stalled=[];
const server=http.createServer((req,res)=>{
 const rel=new URL(req.url,'http://localhost').pathname;requests.push(req.url);
 if(link==='down'){req.socket.destroy();return}
 if(link==='stalled'&&rel!=='/'&&rel!=='/sw.js'){stalled.push(req.socket);return}
 const type=body=>{res.setHeader('Content-Type',body);res.setHeader('Cache-Control','max-age=600')};
 if(rel==='/proj4-esm.js'){type('application/javascript');return res.end("import '/modules/proj4/dist/proj4.js';export default globalThis.proj4;")}
 if(rel==='/src/version-check.js'){type('application/javascript');return res.end(`export const version='${version}'`)}
 const file=rel.startsWith('/modules/')?path.join(NODE,rel.slice(9)):path.join(ROOT,rel==='/'?'index.html':rel);
 try{let body=fs.readFileSync(file);if(/\.(js|html)$/.test(file))body=rewrite(body.toString());
  if(rel==='/')body=body.replace(/src\/app\.js\?v=[\w.-]+/,`src/app.js?v=${version}`);
  if(rel==='/src/app.js')body+=`\nimport {version} from './version-check.js?v=${version}'\nwindow.__frost={map,version}\n`;
  type(file.endsWith('.js')?'application/javascript':file.endsWith('.html')?'text/html':file.endsWith('.css')?'text/css':'application/json');if(rel==='/')res.setHeader('Cache-Control','max-age=0');res.end(body)}catch{res.statusCode=404;res.end()}});
(async()=>{await new Promise(r=>server.listen(PORT,'127.0.0.1',r));const browser=await chromium.launch({headless:true,args:['--no-sandbox']});try{
 const context=await browser.newContext({viewport:{width:900,height:700}}),url=`http://127.0.0.1:${PORT}/?loc=@61.5,9.0,6.00z`;
 let page=null;
 // Every start in a new tab: the version it runs, or null if it did not start.
 const start=async name=>{await page?.close();page=await context.newPage();const t=Date.now();requests=[];
  await page.goto(url,{waitUntil:'commit',timeout:15000});
  const running=await page.waitForFunction(()=>window.__frost?.version,null,{timeout:15000}).then(h=>h.jsonValue(),()=>null);
  console.log(`${name}: ${running??'did not start'} in ${Date.now()-t} ms`);return running};
 const cached=()=>page.evaluate(async()=>(await (await caches.open('frostmapper-app-v2')).keys()).map(r=>r.url));
 const settled=async()=>{let last=-1,now=(await cached()).length;while(now!==last||now<50){await page.waitForTimeout(1500);last=now;now=(await cached()).length}};
 assert.equal(await start('first visit'),'one');await page.waitForFunction(()=>navigator.serviceWorker.controller);await settled();
 assert.equal(await start('second visit'),'one');await settled();
 version='two';link='stalled';
 for(const name of ['stalled, first start','stalled, second start','stalled, third start']){assert.equal(await start(name),'one');await page.waitForTimeout(1500)}
 version='three';
 assert.equal(await start('stalled, another deployment'),'one');
 // The link is back: the requests it swallowed fail.
 link='good';for(const socket of stalled.splice(0))socket.destroy();
 assert.equal(await start('good link again'),'one');
 const stored=()=>page.evaluate(async()=>(await (await (await caches.open('frostmapper-app-v2')).match('/')).text()).includes('app.js?v=three'));
 for(let i=0;i<60&&!await stored();i++)await page.waitForTimeout(500);
 assert.ok(await stored(),'the new version is stored on a good link');
 // Airplane mode, with the browser's HTTP cache evicted: nothing may even try the network (iOS shows a dialog).
 // Except the browser's own check for a newer worker (its script and imports), which the app cannot prevent.
 const cdp=await context.newCDPSession(page);await cdp.send('Network.clearBrowserCache');
 await context.setOffline(true);
 assert.equal(await start('airplane mode'),'three');await page.waitForTimeout(1500);
 assert.deepEqual(requests.filter(url=>!/^\/(sw|src\/offline\/(loader|release)-core)\.js/.test(url)),[],'no request reaches the network');
 await context.setOffline(false);link='down';
 assert.equal(await start('no link, new version complete'),'three');
}finally{await browser.close();server.closeAllConnections();server.close()}})().catch(e=>{console.error(e);server.closeAllConnections();server.close();process.exitCode=1});
