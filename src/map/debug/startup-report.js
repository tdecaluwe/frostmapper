// Startup report: where a start's time goes on the device it ran on. Recorded on every start (cheap: browser timings
// read once) and kept for the last few starts in localStorage; the bug menu shows them with a button that copies
// them, to paste into a bug report. Times are milliseconds from the start of the navigation.
// index.html's inline script times IndexedDB opens from the very start (window.__startup.idb); app.js marks when
// its module graph has loaded (graph) and when its setup has run (setup).
const KEY='frostmapper.startupReports',KEEP=5,SETTLE_MS=60000,QUIET_MS=3000
const ms=value=>Number.isFinite(value)?Math.round(value):null
const short=url=>{try{const u=new URL(url);return (u.origin===location.origin?'':u.host)+u.pathname.replace(/^.*\/(src|core|geo|spline)\//,'$1/')+(u.search.length>24?u.search.slice(0,24)+'…':u.search)}catch{return url}}

export function readStartupReports(){try{return JSON.parse(localStorage.getItem(KEY))??[]}catch{return []}}

/** Records this start's report once the map has drawn its first loaded tiles (the first rendercomplete after a
 * tile loaded) or after a minute. Tiles are counted from the layers' sources (loaded, failed, load times), which
 * also see tiles loaded in workers, unlike the page's resource timings. */
export function recordStartup(map){
 const marks=globalThis.__startup??{},started=new Date().toISOString()
 let rendered=null,done=false
 const tiles={starts:new Map(),loaded:[],failed:0,firstEnd:null}
 const watch=layer=>{
  let source=null
  const attach=()=>{
   source=layer.getSource?.();if(!source?.on)return
   const name=layer.get('storageLabel')??layer.get('name')??layer.get('title')??source.constructor.name
   source.on('tileloadstart',({tile})=>{if(!tiles.starts.has(tile))tiles.starts.set(tile,performance.now())})
   source.on('tileloadend',({tile})=>{const now=performance.now();tiles.firstEnd??=now;tiles.loaded.push({layer:name,start:tiles.starts.get(tile)??now,end:now});tiles.starts.delete(tile)})
   source.on('tileloaderror',({tile})=>{tiles.failed++;tiles.starts.delete(tile)})
  }
  attach();layer.on?.('change:source',attach)
 }
 for(const layer of map.getAllLayers())watch(layer)
 map.on('rendercomplete',()=>{if(rendered===null&&tiles.firstEnd!==null){rendered=performance.now();setTimeout(finish,QUIET_MS)}})
 setTimeout(finish,SETTLE_MS)
 async function finish(){
  if(done)return;done=true
  const nav=performance.getEntriesByType('navigation')[0]??{},resources=performance.getEntriesByType('resource')
  const scripts=resources.filter(e=>e.initiatorType==='script'||e.initiatorType==='other'&&/\.m?js(\?|$)/.test(e.name))
  const viaWorker=list=>list.filter(e=>e.workerStart>0).length
  const median=list=>{if(!list.length)return null;const sorted=list.map(e=>e.duration).sort((a,b)=>a-b);return ms(sorted[sorted.length>>1])}
  const estimate=await navigator.storage?.estimate?.().catch(()=>null)
  // The service worker's own timings (sw.js), as times from this navigation's start.
  const sw=await new Promise(resolve=>{
   const controller=navigator.serviceWorker?.controller;if(!controller){resolve(null);return}
   const channel=new MessageChannel(),timer=setTimeout(()=>resolve(null),3000)
   channel.port1.onmessage=({data})=>{clearTimeout(timer);resolve(data)}
   controller.postMessage({type:'startup-timings'},[channel.port2])
  })
  // Each database's version now (stores.js upgrades the tile databases to version 2 once).
  const versions=await Promise.race([indexedDB.databases?.().catch(()=>null)??null,new Promise(resolve=>setTimeout(()=>resolve(null),3000))])
  const workerLog=await Promise.race([readWorkerLog(),new Promise(resolve=>setTimeout(()=>resolve(null),3000))])
  const since=epoch=>Number.isFinite(epoch)?ms(epoch-performance.timeOrigin):null
  const navigation=sw?.navigations?.find(n=>n.fetch>=performance.timeOrigin-1000)??sw?.navigations?.[0]
  const report={
   at:started,
   device:{standalone:matchMedia?.('(display-mode: standalone)').matches||navigator.standalone===true,cores:navigator.hardwareConcurrency??null,
    connection:navigator.connection?.effectiveType??null,controlled:!!navigator.serviceWorker?.controller,storedMB:estimate?ms(estimate.usage/1e6):null,
    agent:navigator.userAgent.replace(/^Mozilla\/5\.0 /,'').slice(0,90)},
   page:{workerStart:ms(nav.workerStart),fetchStart:ms(nav.fetchStart),responseStart:ms(nav.responseStart),responseEnd:ms(nav.responseEnd),
    domContentLoaded:ms(nav.domContentLoadedEventEnd),load:ms(nav.loadEventEnd)},
   app:{graph:ms(marks.graph),setup:ms(marks.setup),firstRender:ms(rendered)},
   scripts:{count:scripts.length,viaWorker:viaWorker(scripts),lastEnd:ms(Math.max(0,...scripts.map(e=>e.responseEnd))),median:median(scripts),
    slowest:[...scripts].sort((a,b)=>b.duration-a.duration).slice(0,5).map(e=>({url:short(e.name),start:ms(e.startTime),duration:ms(e.duration)}))},
   tiles:(()=>{
    const loaded=tiles.loaded.map(t=>({...t,duration:t.end-t.start})),byLayer={}
    for(const t of loaded)byLayer[t.layer]=(byLayer[t.layer]??0)+1
    return {loaded:loaded.length,failed:tiles.failed,pending:tiles.starts.size,firstEnd:ms(tiles.firstEnd),median:median(loaded),byLayer,
     slowest:[...loaded].sort((a,b)=>b.duration-a.duration).slice(0,3).map(t=>({url:t.layer,start:ms(t.start),duration:ms(t.duration)}))}
   })(),
   worker:sw&&{boot:since(sw.boot),install:since(sw.install),activate:sw.activate&&{start:since(sw.activate.start),keys:since(sw.activate.keys),caches:sw.activate.caches,end:since(sw.activate.end)},
    navigation:navigation&&{fetch:since(navigation.fetch),cached:since(navigation.cached),hit:navigation.hit}},
   // Worker instances of this start (from 2 min before it), with their steps: also those Safari stopped.
   workerLog:workerLog&&workerLog.filter(w=>w.boot>=performance.timeOrigin-120000).map(w=>w.steps.map(([name,at])=>`${name} ${since(at)}`).join(' · ')),
   databaseTimer:!!marks.idbTimer,
   cacheReset:(()=>{try{return JSON.parse(localStorage.getItem('frostmapper.cacheReset'))}catch{return null}})(),
   versions:versions&&versions.map(({name,version})=>`${name} v${version}`),
   databases:(marks.idb??[]).map(({name,version,start,end,upgrade,blocked,error})=>({name,version,start,end:end??null,...upgrade?{upgrade}:{},...blocked?{blocked}:{},...error?{error}:{}}))
  }
  try{localStorage.setItem(KEY,JSON.stringify([report,...readStartupReports()].slice(0,KEEP)))}catch{}
  globalThis.dispatchEvent(new Event('frostmapper:startup-report'))
 }
}

/** One report as short text lines. */
export function formatStartupReport(r){
 const list=items=>items.map(i=>`${i.url} @${i.start} +${i.duration}`).join('; ')||'-'
 return [
  `${r.at} · ${r.device.standalone?'home screen':'browser'} · ${r.device.controlled?'service worker':'no service worker'} · ${r.device.connection??'?'} · ${r.device.storedMB??'?'} MB stored · ${r.device.cores??'?'} cores`,
  `page: worker ${r.page.workerStart} · fetch ${r.page.fetchStart} · response ${r.page.responseStart}–${r.page.responseEnd} · DOM ${r.page.domContentLoaded} · load ${r.page.load}`,
  r.worker?`service worker: script ran ${r.worker.boot}${r.worker.install!=null?` · installed ${r.worker.install}`:''}${r.worker.activate?` · activation ${r.worker.activate.start}–${r.worker.activate.end} (cache list ${r.worker.activate.keys}, ${r.worker.activate.caches} caches)`:''} · page request ${r.worker.navigation?.fetch??'?'} · cache lookup done ${r.worker.navigation?.cached??'?'}${r.worker.navigation?.hit==null?'':r.worker.navigation.hit?' (hit)':' (miss)'}`:'service worker: no timings',
  `app: code loaded ${r.app.graph} · set up ${r.app.setup} · tiles drawn ${r.app.firstRender??'not in 60 s'}`,
  `scripts: ${r.scripts.count} (${r.scripts.viaWorker} via worker) · last ${r.scripts.lastEnd} · median ${r.scripts.median} · slowest ${list(r.scripts.slowest)}`,
  `tiles: ${r.tiles.loaded} loaded, ${r.tiles.failed} failed, ${r.tiles.pending} pending · first ${r.tiles.firstEnd} · median ${r.tiles.median} · ${Object.entries(r.tiles.byLayer).map(([k,v])=>`${k} ${v}`).join(', ')||'-'} · slowest ${list(r.tiles.slowest)}`,
  `databases${r.databaseTimer===false?' (timer not installed)':''}: ${r.databases.map(d=>`${d.name} v${d.version??'-'} ${d.start}–${d.end??'open'}${d.upgrade?' upgrade':''}${d.blocked?' blocked':''}${d.error?' error':''}`).join('; ')||'-'}`,
  `worker log: ${r.workerLog?r.workerLog.length?r.workerLog.map((w,i)=>`#${i+1} ${w}`).join(' | '):'none this start':'unavailable'}`,
  `cache reset: ${formatCacheReset(r.cacheReset)}`,
  `database versions: ${r.versions?r.versions.join(', ')||'none':'unavailable'}`,
  r.device.agent
 ].join('\n')
}

/** The bug menu's readout of the last reports, with a copy button. Returns a function that removes it. */
export function attachStartupReadout(after){
 const box=document.createElement('div'),text=Object.assign(document.createElement('pre'),{className:'debug-readout'}),copy=Object.assign(document.createElement('button'),{type:'button',textContent:'Copy startup reports'})
 box.id='debug-startup';box.append(copy,text);after.after(box)
 const all=()=>readStartupReports().map(formatStartupReport).join('\n\n')
 const show=()=>{text.textContent=all()||'No startup report yet (one is written once the map has drawn).'}
 copy.addEventListener('click',async()=>{try{await navigator.clipboard.writeText(all());copy.textContent='Copied'}catch{const range=document.createRange();range.selectNodeContents(text);getSelection().removeAllRanges();getSelection().addRange(range);copy.textContent='Selected: copy it'}setTimeout(()=>{copy.textContent='Copy startup reports'},2000)})
 show();globalThis.addEventListener('frostmapper:startup-report',show)
 return ()=>{globalThis.removeEventListener('frostmapper:startup-report',show);box.remove()}
}

// The service worker's step log (sw.js, IndexedDB 'frostmapper-startup'), oldest instance first.
function readWorkerLog(){
 return new Promise(resolve=>{
  const request=indexedDB.open('frostmapper-startup',1)
  request.onupgradeneeded=()=>request.result.createObjectStore('workers',{keyPath:'id'})
  request.onerror=()=>resolve(null)
  request.onsuccess=()=>{
   const db=request.result,get=db.transaction('workers').objectStore('workers').getAll()
   get.onsuccess=()=>{db.close();resolve(get.result.sort((a,b)=>a.boot-b.boot))};get.onerror=()=>{db.close();resolve(null)}
  }
 })
}

// The one-time emptying of Cache Storage (src/offline/cache-reset.js): how far each attempt got.
function formatCacheReset(record){
 if(!record)return 'not started'
 const time=at=>at?.slice(11,19)??'?',deleted=Object.keys(record.deleted??{}).length
 if(record.done)return `done ${time(record.done)} · ${deleted} caches deleted · ${record.attempts} attempts`
 if(record.error)return `failed ${time(record.started)}: ${record.error}`
 if(!record.listed)return `attempt ${record.attempts} at ${time(record.started)}: the list of caches did not answer`
 return `attempt ${record.attempts} at ${time(record.started)}: ${deleted} of ${record.listed.caches} caches deleted, a delete did not answer`
}
