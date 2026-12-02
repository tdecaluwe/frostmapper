// Builds a benchmark page that runs several variants one after the other on
// the device, in one go: different commits, different run-time options
// (URL parameters such as occlusion=0, progressive=0, warp=canvas), or both.
// For a hosted page (a claude.ai artifact): each commit's app is built into
// v/<rev>/ (build-page.cjs); the runner (index.html) opens each variant in a
// full-screen iframe, which runs the benchmark with the variant's options and
// posts its results back; the runner saves them to the page's database
// (collection benchRuns, field `variant`) and shows a summary.
//
// Usage: node tests/bench/build-variants.cjs <out-dir> <variants.json>
// variants.json: {"options":"layers=steepness,sun&places=norway&runs=1&shots=1",
//   "repeats":2,"variants":[{"name":"main","rev":"main"},
//   {"name":"no occlusion","rev":"main","query":"occlusion=0"}, …]}
// rev: a git revision, or omitted for the working tree. Writes files.json.
const fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process')
const {buildApp}=require('./build-page.cjs')
const ROOT=path.resolve(__dirname,'../..')
const [out,specFile]=process.argv.slice(2)
if(!out||!specFile){console.error('usage: build-variants.cjs <out-dir> <variants.json>');process.exit(1)}
const spec=JSON.parse(fs.readFileSync(specFile,'utf8'))
fs.rmSync(out,{recursive:true,force:true})
const files=[],builds=new Map()
for(const variant of spec.variants){
 const rev=variant.rev??null,key=rev?execFileSync('git',['rev-parse','--short',rev],{cwd:ROOT}).toString().trim():'worktree'
 if(!builds.has(key)){
  const built=buildApp(out,rev,{prefix:`v/${key}`,title:`Bench ${key}`,framed:true})
  files.push(...built.files);builds.set(key,built.appRev)
 }
 variant.dir=`v/${key}`;variant.app=builds.get(key)
}
const config={options:spec.options??'',repeats:spec.repeats??1,cold:spec.cold!==false,variants:spec.variants.map(({name,dir,app,query})=>({name,dir,app,query:query??''}))}
fs.writeFileSync(path.join(out,'index.html'),`<title>${spec.title??'Grieger Bench Variants'}</title>
<meta name="description" content="Frostmapper benchmark: several builds and options, one after the other">
<style>
:root{--bg:#fff;--fg:#111;--muted:#555;--line:#ddd;--accent:#2f6fde}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#121418;--fg:#e8eaee;--muted:#9aa3ae;--line:#2a2f37;--accent:#6b9bf0}}
:root[data-theme="dark"]{--bg:#121418;--fg:#e8eaee;--muted:#9aa3ae;--line:#2a2f37;--accent:#6b9bf0}
html,body{background:var(--bg);color:var(--fg);margin:0;font:14px/1.4 system-ui,sans-serif}
main{padding:16px;max-width:720px}
h1{font-size:18px;margin:0 0 6px}
p{color:var(--muted);margin:4px 0 10px}
label{display:block;padding:4px 0}
button{font:inherit;padding:10px 14px;border-radius:8px;border:0;background:var(--accent);color:#fff;margin-top:8px}
#status{position:fixed;left:0;right:0;top:0;z-index:3;background:#000c;color:#fff;font:12px/1.3 system-ui,sans-serif;padding:4px 8px;pointer-events:none;display:none}
iframe{position:fixed;inset:0;width:100%;height:100%;border:0;z-index:2;background:#fff}
.table{overflow-x:auto}
table{border-collapse:collapse;font-variant-numeric:tabular-nums;font-size:12px;margin-top:10px}
th,td{padding:4px 8px;border-bottom:1px solid var(--line);text-align:right;white-space:nowrap}
th:first-child,td:first-child,th:nth-child(2),td:nth-child(2){text-align:left}
</style>
<main>
<h1>Frostmapper benchmark: variants</h1>
<p>Runs each variant in turn, full screen, and saves all results for Claude. Options: <code id="options"></code>. Keep the screen on and the page in front; each variant takes a few minutes.</p>
<div id="variants"></div>
<label>Repeats (order alternates): <input id="repeats" type="number" min="1" max="4" style="width:3em"></label>
<label><input id="cold" type="checkbox"> Clear stored tiles before each variant</label>
<button id="run" type="button">Run all</button>
<div class="table" id="summary"></div>
</main>
<div id="status"></div>
<script>
const CONFIG=${JSON.stringify(config).replace(/</g,'\\u003c')}
const $=s=>document.querySelector(s),status=$('#status')
$('#options').textContent=CONFIG.options||'(defaults)';$('#repeats').value=CONFIG.repeats;$('#cold').checked=CONFIG.cold
for(const [i,v] of CONFIG.variants.entries()){const l=document.createElement('label'),b=document.createElement('input');b.type='checkbox';b.checked=true;b.dataset.index=i;l.append(b,' '+v.name+' ('+v.app+(v.query?' · '+v.query:'')+')');$('#variants').append(l)}
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
async function clearStorage(){
 try{for(const k of Object.keys(localStorage))if(/^frostmapper/.test(k))localStorage.removeItem(k)}catch{}
 try{for(const {name} of await indexedDB.databases?.()??[])await new Promise(r=>{const q=indexedDB.deleteDatabase(name);q.onsuccess=q.onerror=q.onblocked=()=>r()})}catch{}
 try{for(const key of await caches.keys())await caches.delete(key)}catch{}
}
function runVariant(v){
 return new Promise(resolve=>{
  const frame=document.createElement('iframe'),url=v.dir+'/index.html?bench=1&'+CONFIG.options+(v.query?'&'+v.query:'')
  let timer=setTimeout(()=>finish({error:'timed out'}),40*60*1000)
  function finish(result){clearTimeout(timer);removeEventListener('message',onMessage);frame.remove();resolve(result)}
  function onMessage(e){if(e.source!==frame.contentWindow||e.data?.source!=='frost-bench')return
   if(e.data.type==='progress')status.textContent=v.name+': '+e.data.text
   if(e.data.type==='done')finish({data:e.data.data})}
  addEventListener('message',onMessage);frame.src=url;document.body.append(frame)
 })
}
$('#run').onclick=async()=>{
 const chosen=[...document.querySelectorAll('#variants input')].filter(b=>b.checked).map(b=>CONFIG.variants[+b.dataset.index])
 const repeats=Math.max(1,+$('#repeats').value||1),cold=$('#cold').checked
 let wake=null;try{wake=await navigator.wakeLock?.request('screen')}catch{}
 status.style.display='block'
 let db=null;try{db=await window.claude?.use?.('db')}catch{}
 const session=new Date().toISOString().replace(/[^0-9]/g,'').slice(0,14),all=[]
 for(let r=0;r<repeats;r++){
  const order=r%2?[...chosen].reverse():chosen
  for(const v of order){
   status.textContent=v.name+': starting (repeat '+(r+1)+'/'+repeats+')'
   if(cold)await clearStorage()
   const result=await runVariant(v)
   all.push({variant:v,repeat:r,...result})
   if(db)try{let n=0;for(const res of result.data?.results??[{error:result.error}])await db.collection('benchRuns').doc(session+'-'+v.name.replace(/[^a-z0-9]+/gi,'_')+'-r'+r+'-'+String(n++).padStart(2,'0')).set({session,variant:{name:v.name,app:v.app,query:v.query},repeat:r,meta:result.data?.meta??null,result:JSON.parse(JSON.stringify(res))})}catch(e){console.error(e)}
   await sleep(3000)
  }
 }
 wake?.release?.().catch(()=>{})
 status.textContent=db?'Done: results saved for Claude.':'Done (results could not be saved).'
 setTimeout(()=>{status.style.display='none'},4000)
 summary(all)
}
function summary(all){
 const rows=[]
 for(const run of all)for(const r of run.data?.results??[])for(const p of r.phases)rows.push([run.variant.name+' #'+(run.repeat+1),r.projection+' '+p.phase,p.completeMs,p.sharpMs??'',p.framesGesture.dropped+p.framesAfter.dropped,p.finalCoverage])
 const t=document.createElement('table'),head=t.insertRow()
 for(const h of ['Variant','Phase','Complete ms','Sharp ms','Dropped','Coverage']){const th=document.createElement('th');th.textContent=h;head.append(th)}
 for(const row of rows){const tr=t.insertRow();for(const v of row)tr.insertCell().textContent=v}
 $('#summary').replaceChildren(t)
}
</script>
`)
fs.writeFileSync(path.join(out,'files.json'),JSON.stringify(files))
console.log(`${files.length+1} files in ${out}: ${[...builds].map(([k,v])=>k+' ('+v+')').join(', ')}`)
