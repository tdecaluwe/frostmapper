// Summarise benchmark results: one file (Grieger against Mercator) or two
// (before against after). Accepts device result files (tests/bench/results/)
// and headless harness output ({runs:[…]}, one entry per CPU throttle).
// Usage: node tests/bench/compare.cjs <results.json> [<after.json>]
const fs=require('node:fs')
const load=file=>{const data=JSON.parse(fs.readFileSync(file,'utf8'));return data.runs??[data]}
const median=v=>{const s=v.filter(Number.isFinite).sort((a,b)=>a-b);return s.length?s[s.length>>1]:NaN}
const METRICS={
 complete:p=>p.completeMs,covered:p=>p.coveredMs,
 'gesture p95':p=>p.framesGesture.p95,'after p95':p=>p.framesAfter.p95,
 dropped:p=>p.framesGesture.dropped+p.framesAfter.dropped,
 stalls:p=>p.stalls?.totalMs??p.longTasks?.totalMs,'max stall':p=>p.stalls?.maxMs??p.longTasks?.maxMs
}
function table(results){
 const groups=new Map()
 for(const r of results)for(const p of r.phases){const k=`${r.projection}|${r.place}|${p.phase}`;if(!groups.has(k))groups.set(k,[]);groups.get(k).push(p)}
 const out=new Map()
 for(const [k,list] of groups)out.set(k,Object.fromEntries(Object.entries(METRICS).map(([m,f])=>[m,median(list.map(f))])))
 return out
}
const pad=(s,n)=>String(s).padStart(n),fmt=v=>Number.isFinite(v)?v:'–'
function print(title,left,right,leftName,rightName,keys){
 console.log(`\n${title}\n${'place/phase'.padEnd(26)}${Object.keys(METRICS).map(m=>pad(m,22)).join('')}`)
 for(const key of keys){
  const a=left(key),b=right(key);if(!a&&!b)continue
  console.log(key.padEnd(26)+Object.keys(METRICS).map(m=>pad(`${fmt(a?.[m])} → ${fmt(b?.[m])}`,22)).join(''))
 }
 console.log(`(${leftName} → ${rightName}; medians over runs, ms except dropped frames)`)
}
const [first,second]=process.argv.slice(2)
if(!first){console.error('usage: compare.cjs <results.json> [<after.json>]');process.exit(1)}
const before=load(first),after=second?load(second):null
before.forEach((data,i)=>{
 const label=`${data.meta?.device?.slice(0,60)??''} DPR ${data.meta?.dpr}${data.meta?.throttle?` · CPU ×${data.meta.throttle}`:''} · app ${data.meta?.app}`
 const a=table(data.results),keys=[...new Set([...a.keys()].map(k=>k.split('|').slice(1).join('|')))]
 if(!after)print(label,k=>a.get(`mercator|${k}`),k=>a.get(`grieger|${k}`),'mercator','grieger',keys)
 else{
  const b=table(after[i].results)
  for(const proj of ['grieger','mercator'])print(`${label} · ${proj}`,k=>a.get(`${proj}|${k}`),k=>b.get(`${proj}|${k}`),'before','after',keys)
 }
})
