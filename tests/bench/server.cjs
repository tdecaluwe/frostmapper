// Benchmark server for real devices (Safari on iPhone/iPad/Mac) and for the
// headless harness. It serves the app with OpenLayers, proj4 and Lit from
// tests/node-deps (no CDN), and synthetic, deterministic map tiles (unique per
// z/x/y, one hue per zoom) with a fixed latency from its own origin: no real
// tile provider is contacted. Every other external host the app names is
// blocked. The service worker is not served, so the browser cache never
// carries tiles between runs.
//
// Usage (repository root, after `npm install --prefix tests/node-deps`):
//   node tests/bench/server.cjs                 # serves the working tree on :8795
//   REV=main node tests/bench/server.cjs        # serves the app as of a git revision
//   PORT=8796 REV=<branch> node tests/bench/server.cjs   # a second one for A/B
// Then open http://<this computer's LAN address>:8795/?bench on the device and
// press Run. Results are shown on the page and saved to tests/bench/results/.
// The benchmark files themselves (tests/bench/) always come from the working
// tree, so A/B runs measure the app with the same driver.
// Environment: PORT (8795), HOST (0.0.0.0), LATENCY (ms per tile, 60), REV.
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),os=require('node:os'),{execFileSync}=require('node:child_process')
const ROOT=path.resolve(__dirname,'../..')
const NODE=process.env.OL_NODE_MODULES||path.join(ROOT,'tests/node-deps/node_modules')

const LIT='"lit":"/modules/lit/index.js","lit/":"/modules/lit/","lit-html":"/modules/lit-html/lit-html.js","lit-html/":"/modules/lit-html/","lit-element/":"/modules/lit-element/","@lit/reactive-element":"/modules/@lit/reactive-element/reactive-element.js","@lit/reactive-element/":"/modules/@lit/reactive-element/"'
const TILE_HOSTS={'https://tile.opentopomap.org':'/bench-tiles/otm','https://backup.opentopomap.org':'/bench-tiles/otm','https://cache.kartverket.no':'/bench-tiles/kartverket','https://data.geopf.fr':'/bench-tiles/geopf'}
function rewrite(text){
 text=text.replaceAll('https://esm.sh/ol@10.6.1/','/modules/ol/').replaceAll('https://esm.sh/proj4@2.19.10','/proj4-esm.js')
  .replaceAll('https://cdn.jsdelivr.net/npm/ol@10.6.1/ol.css','/modules/ol/ol.css')
  .replace('"proj4":"/proj4-esm.js"','"proj4":"/proj4-esm.js","rbush":"/modules/rbush/index.js","quickselect":"/modules/quickselect/index.js"')
  .replace('"lit":"https://esm.sh/lit@3.3.1","lit/":"https://esm.sh/lit@3.3.1/"',LIT)
 for(const [host,local] of Object.entries(TILE_HOSTS))text=text.replaceAll(host,local)
 // Anything else external (terrain, snow archive, WMS, …) is blocked.
 return text.replace(/https:\/\/(?!www\.w3\.org)([a-z0-9.-]+\.[a-z]{2,})/gi,'/bench-blocked/$1')
}
// Appended to src/app.js: expose the map and a module loader in the app's
// realm (same module instances), and start the driver with ?bench.
const APP_SUFFIX=`
window.__frost={map,contourReprojection,baseSource,load:specifier=>import(specifier)}
if(new URLSearchParams(location.search).has('bench'))import('/tests/bench/driver.js').then(m=>m.start(window.__frost)).catch(e=>console.error('bench driver',e))
`

// Synthetic tiles: hue per zoom (bands visible), per-tile seeded rectangles,
// a grid and the tile coordinate, so misplacement shows in pixel diffs.
let createCanvas=null
const tileCache=new Map()
function tilePng(layer,z,x,y){
 createCanvas??=require(path.join(NODE,'@napi-rs/canvas')).createCanvas
 const key=`${layer}/${z}/${x}/${y}`;let png=tileCache.get(key);if(png)return png
 const canvas=createCanvas(256,256),ctx=canvas.getContext('2d')
 let s=(((z*73856093)^(x*19349663)^(y*83492791)^(layer.length*2654435761))>>>0)%2147483646+1;const rnd=()=>(s=(s*16807)%2147483647)/2147483647
 const hue=(z*67+(layer==='otm'?0:180))%360
 ctx.fillStyle=`hsl(${hue},45%,${layer==='otm'?72:60}%)`;ctx.fillRect(0,0,256,256)
 for(let i=0;i<90;i++){ctx.fillStyle=`hsl(${(hue+rnd()*40)%360|0},${50+rnd()*30|0}%,${35+rnd()*35|0}%)`;ctx.fillRect(rnd()*256,rnd()*256,3+rnd()*36,3+rnd()*36)}
 ctx.strokeStyle='rgba(0,0,0,.35)';ctx.lineWidth=1;for(let i=0;i<=256;i+=64){ctx.beginPath();ctx.moveTo(i+.5,0);ctx.lineTo(i+.5,256);ctx.moveTo(0,i+.5);ctx.lineTo(256,i+.5);ctx.stroke()}
 ctx.fillStyle='#000';ctx.font='bold 22px sans-serif';ctx.fillText(`${z}/${x}/${y}`,8,30)
 png=canvas.toBuffer('image/png')
 if(tileCache.size>20000)tileCache.clear()
 tileCache.set(key,png);return png
}
function tileOf(url){
 const [,,layer,...rest]=url.pathname.split('/'),tail=rest.join('/')
 if(layer==='otm'){const m=tail.match(/^(\d+)\/(\d+)\/(\d+)\.png$/);return m&&['otm',+m[1],+m[2],+m[3]]}
 if(layer==='kartverket'){const m=tail.match(/(\d+)\/(\d+)\/(\d+)\.png$/);return m&&['kartverket',+m[1],+m[3],+m[2]]}
 if(layer==='geopf'){const p=url.searchParams,g=k=>p.get(k)??p.get(k.toUpperCase())??p.get(k.toLowerCase());return ['geopf',+g('TileMatrix'),+g('TileCol'),+g('TileRow')]}
 return null
}

function createBenchServer({port=Number(process.env.PORT||8795),host=process.env.HOST||'0.0.0.0',rev=process.env.REV||null,latency=Number(process.env.LATENCY||60),resultsDir=path.join(__dirname,'results'),onResults=null}={}){
 const stats={tiles:0,rev:rev||'working tree',latency}
 const fromRev=new Map()
 const read=rel=>{
  // The driver and tests/bench always come from the working tree.
  if(!rev||rel.startsWith('tests/bench/'))return fs.readFileSync(path.join(ROOT,rel))
  if(!fromRev.has(rel)){try{fromRev.set(rel,execFileSync('git',['show',`${rev}:${rel}`],{cwd:ROOT,maxBuffer:1<<28}))}catch{fromRev.set(rel,null)}}
  const body=fromRev.get(rel);if(!body)throw Error('missing');return body
 }
 const type=file=>({'.js':'application/javascript','.mjs':'application/javascript','.html':'text/html','.css':'text/css','.json':'application/json','.geojson':'application/json','.png':'image/png','.svg':'image/svg+xml','.webmanifest':'application/manifest+json'})[path.extname(file)]||'application/octet-stream'
 const server=http.createServer((req,res)=>{
  const url=new URL(req.url,'http://localhost'),rel=decodeURIComponent(url.pathname)
  res.setHeader('Cache-Control','no-store')
  if(rel.startsWith('/bench-tiles/')){
   const tile=tileOf(url);if(!tile){res.statusCode=404;return res.end()}
   stats.tiles++
   return setTimeout(()=>{try{res.setHeader('Content-Type','image/png');res.setHeader('Access-Control-Allow-Origin','*');res.end(tilePng(...tile))}catch(e){res.statusCode=500;res.end(String(e))}},latency)
  }
  if(rel.startsWith('/bench-blocked/')||rel==='/sw.js'){res.statusCode=404;return res.end()}
  if(rel==='/bench-stats'){res.setHeader('Content-Type','application/json');return res.end(JSON.stringify(stats))}
  if(rel==='/bench-results'&&req.method==='POST'){
   let body='';req.on('data',c=>body+=c);req.on('end',()=>{
    try{
     const data=JSON.parse(body);fs.mkdirSync(resultsDir,{recursive:true})
     const name=`${new Date().toISOString().replace(/[:.]/g,'-')}-${(data.meta?.device||'device').replace(/[^\w-]+/g,'_').slice(0,40)}.json`
     const file=path.join(resultsDir,name);fs.writeFileSync(file,JSON.stringify(data,null,1))
     console.log(`results saved: ${path.relative(ROOT,file)}`);onResults?.(data,file)
     res.end(JSON.stringify({saved:path.relative(ROOT,file)}))
    }catch(e){res.statusCode=400;res.end(String(e))}
   });return
  }
  if(rel==='/proj4-esm.js'){res.setHeader('Content-Type','application/javascript');return res.end("import '/modules/proj4/dist/proj4.js';export default globalThis.proj4;")}
  try{
   let body
   if(rel.startsWith('/modules/')){const file=path.join(NODE,rel.slice(9));if(!file.startsWith(NODE))throw Error('outside');body=fs.readFileSync(file);if(/\.js$/.test(file))body=Buffer.from(rewrite(body.toString()))}
   else{
    const relFile=(rel==='/'?'index.html':rel.slice(1)).replace(/\/$/,'/index.html')
    if(relFile.split('/').includes('..'))throw Error('outside')
    body=read(relFile)
    if(/\.(js|html|css)$/.test(relFile))body=Buffer.from(rewrite(body.toString()))
    if(relFile==='src/app.js')body=Buffer.concat([body,Buffer.from(APP_SUFFIX)])
   }
   res.setHeader('Content-Type',type(rel==='/'?'index.html':rel));res.end(body)
  }catch{res.statusCode=404;res.end()}
 })
 return {server,stats,port,listen:()=>new Promise(r=>server.listen(port,host,()=>r(server))),close:()=>new Promise(r=>server.close(r))}
}
module.exports={createBenchServer,tilePng}

if(require.main===module){
 const bench=createBenchServer()
 bench.listen().then(()=>{
  const addresses=Object.values(os.networkInterfaces()).flat().filter(a=>a&&a.family==='IPv4'&&!a.internal).map(a=>a.address)
  console.log(`Frostmapper benchmark server${process.env.REV?` (app at ${process.env.REV})`:''}, tile latency ${process.env.LATENCY||60} ms`)
  for(const a of ['localhost',...addresses])console.log(`  http://${a}:${bench.port}/?bench`)
 })
}
