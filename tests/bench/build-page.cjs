// Builds the benchmark as a self-contained static page (for hosting where no
// server can run, e.g. a claude.ai artifact opened in Safari on a phone):
// the app's modules with OpenLayers, proj4 and Lit from jsDelivr (pinned),
// tiles drawn on the device (tests/bench/tiles.js), other hosts left to fail,
// and the benchmark driver in hosted mode (no reloads).
// Usage: node tests/bench/build-page.cjs <out-dir> [git-rev]
// Writes <out-dir>/index.html and the files it loads, plus files.json (the
// list of published paths).
const fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process')
const ROOT=path.resolve(__dirname,'../..'),NODE=path.join(ROOT,'tests/node-deps/node_modules')
const read=(rev,rel)=>rev?execFileSync('git',['show',`${rev}:${rel}`],{cwd:ROOT,maxBuffer:1<<28}).toString():fs.readFileSync(path.join(ROOT,rel),'utf8')
const list=(rev,dir)=>rev?execFileSync('git',['ls-tree','-r','--name-only',rev,dir],{cwd:ROOT}).toString().trim().split('\n'):execFileSync('git',['ls-files','--cached','--others','--exclude-standard',dir],{cwd:ROOT}).toString().trim().split('\n')
const version=name=>require(path.join(NODE,name,'package.json')).version
const CDN='https://cdn.jsdelivr.net/npm/'
const OL=`${CDN}ol@${version('ol')}/`,PROJ4=`${CDN}proj4@${version('proj4')}/+esm`
const IMPORTS={
 'ol/':OL,proj4:PROJ4,
 rbush:`${CDN}rbush@${version('rbush')}/index.js`,quickselect:`${CDN}quickselect@${version('quickselect')}/index.js`,earcut:`${CDN}earcut@${version('earcut')}/src/earcut.js`,
 lit:`${CDN}lit@${version('lit')}/index.js`,'lit/':`${CDN}lit@${version('lit')}/`,
 'lit-html':`${CDN}lit-html@${version('lit-html')}/lit-html.js`,'lit-html/':`${CDN}lit-html@${version('lit-html')}/`,
 'lit-element/':`${CDN}lit-element@${version('lit-element')}/`,
 '@lit/reactive-element':`${CDN}@lit/reactive-element@${version('@lit/reactive-element')}/reactive-element.js`,'@lit/reactive-element/':`${CDN}@lit/reactive-element@${version('@lit/reactive-element')}/`
}
const TILE_HOSTS={'https://tile.opentopomap.org':'bench-tile:otm','https://backup.opentopomap.org':'bench-tile:otm','https://cache.kartverket.no':'bench-tile:kartverket','https://data.geopf.fr':'bench-tile:geopf','https://tiles.mapterhorn.com':'bench-tile:terrain'}
function rewrite(text){
 text=text.replaceAll('https://esm.sh/ol@10.6.1/',OL).replaceAll('https://esm.sh/proj4@2.19.10',PROJ4)
 for(const [host,local] of Object.entries(TILE_HOSTS))text=text.replaceAll(host,local)
 // Static hosts may not serve a path with a query: drop the version tags of
 // relative module paths (each module has one tag, so instances stay unique).
 return text.replace(/(['"`])(\.{1,2}\/[^'"`?\s]+\.js)\?v=[^'"`]*\1/g,'$1$2$1')
}
/**
 * Writes the app at `rev` (else the working tree) with the benchmark driver
 * into `out`/`prefix`; returns the paths written (relative to `out`).
 * framed: a variant page for the runner (build-variants.cjs), a document
 * of its own.
 */
function buildApp(out,rev,{prefix='',title=process.env.TITLE||'Grieger Responsiveness Bench',framed=false}={}){
let appRev='working tree'
try{appRev=execFileSync('git',['rev-parse','--short',rev||'HEAD'],{cwd:ROOT}).toString().trim()+(rev?'':'+working tree')}catch{}
const files=[]
const write=(rel,body)=>{const file=path.join(out,prefix,rel);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,body);files.push(path.posix.join(prefix,rel))}
// The app's own modules, and the modules it imports from the repository root (the band worker loads spline/, geo/ and core/).
for(const rel of ['src','spline','geo','core'].flatMap(dir=>list(rev,dir)).filter(f=>f.endsWith('.js'))){
 let body=rewrite(read(rev,rel))
 if(rel==='src/app.js')body+=`\nwindow.__frost={map,contourReprojection,baseSource,load:specifier=>import(specifier)}\nimport('../bench/driver.js').then(m=>m.start(window.__frost)).catch(e=>console.error('bench driver',e))\n`
 write(rel,body)
}
for(const rel of list(rev,'data').filter(f=>/^data\/([a-z]{2}|(arctic|antarctica)\/mask)\.geojson$/.test(f)))write(rel,read(rev,rel))
for(const name of ['driver.js','tiles.js','tile-worker.js','tile-check.js','log.js'])write(`bench/${name}`,fs.readFileSync(path.join(__dirname,name)))
const html=read(rev,'index.html'),body=html.slice(html.indexOf('<body>')+6,html.lastIndexOf('</body>')).replace(/<script[\s\S]*?<\/script>/g,'')
const css=fs.readFileSync(path.join(NODE,'ol/ol.css'),'utf8')+'\n'+read(rev,'src/styles/main.css')
write('index.html',`${framed?'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">':''}<title>${title}</title>
<meta name="description" content="Frostmapper benchmark: Grieger Triptychial against Web Mercator">
<script>performance.setResourceTimingBufferSize?.(100000);window.__benchEnv={hosted:true,${framed?'framed:true,':''}latency:60,app:${JSON.stringify(appRev)}}</script>
<script type="importmap">${JSON.stringify({imports:IMPORTS})}</script>
<style>${css}
html,body{height:100%;background:#fff}
</style>
${body}
<script type="module">import './bench/tiles.js';import './src/app.js'</script>
`)
return {files,appRev}
}
module.exports={buildApp}
if(require.main===module){
 const [out,rev]=process.argv.slice(2)
 if(!out){console.error('usage: build-page.cjs <out-dir> [git-rev]');process.exit(1)}
 fs.rmSync(out,{recursive:true,force:true})
 const {files,appRev}=buildApp(out,rev)
 fs.writeFileSync(path.join(out,'files.json'),JSON.stringify(files.filter(f=>f!=='index.html')))
 console.log(`${files.length} files in ${out} (app ${appRev})`)
}
