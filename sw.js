// Offline start and offline tiles. Every request of the app goes through one
// loader (src/offline/loader-core.js): local storage and the network race, by
// rules instead of timers, within budgets of requests in flight. See that file
// for the rules; this one wires up the sources.
//
// - The app's files (code, styles, bundled data, the pinned library modules
//   and the OpenLayers stylesheet): Cache Storage ('frostmapper-app-v2'),
//   stored as they come from the network. The index page changes only once
//   every file of its version is stored (src/offline/release-core.js), so a
//   start never needs the network for a version stored in part. The files of
//   the stored version and the one before are kept (a page can still run it:
//   pool jobs are swapped in it, not the page, src/workers/hot-swap.js), and
//   of each same-origin file the newest other version.
// - Map tiles: the offline tiles in IndexedDB ('frostmapper-offline', filled
//   by explicit downloads from the storage overview, src/offline/tile-store.js),
//   else the network. Viewing alone does not store tiles.
//
// Nothing here waits for storage: a storage that does not answer fills its
// slots and requests go to the network. Writes do not keep this worker alive,
// so they cannot keep an update of it waiting (a waiting worker activates only
// once the active one has no unfinished work); a write cut short is made again
// on a later start. Every other cache is deleted on activation, in the
// background.
//
// Both are imported with a version tag: change the tag when they change,
// so this file changes too and browsers install the new worker.
importScripts('./src/offline/loader-core.js?v=loader-v4','./src/offline/release-core.js?v=release-v1')
const {createLoader,PRIORITY}=self.FrostLoader

const APP_CACHE='frostmapper-app-v2',TILE_DB='frostmapper-offline'
const CDNS=new Set(['https://esm.sh','https://cdn.jsdelivr.net'])
const TILE_HOSTS=new Set(['tile.opentopomap.org','backup.opentopomap.org','cache.kartverket.no','data.geopf.fr','wmts.geo.admin.ch','tiles.mapterhorn.com','tiles.arcgis.com'])
const scope=new URL(self.registration.scope)

// Startup timings (epoch ms) for the page's startup report (src/map/debug/startup-report.js).
const timings={boot:Date.now(),navigations:[]}

// The same steps, also written to IndexedDB ('frostmapper-startup'): Safari
// stops a worker that has not answered a navigation in 70 s, and that
// worker's timings go with it; the log survives it. One record per worker
// instance, the latest ten kept; writes are best effort.
const LOG_DB='frostmapper-startup',LOG_KEEP=10
const instance={id:`${timings.boot}-${Math.random().toString(36).slice(2,6)}`,boot:timings.boot,steps:[]}
let logDatabase=null,logWrite=Promise.resolve()
function step(name){
 instance.steps.push([name,Date.now()])
 const record=structuredClone(instance)
 logDatabase??=new Promise((resolve,reject)=>{
  const request=indexedDB.open(LOG_DB,1)
  request.onupgradeneeded=()=>request.result.createObjectStore('workers',{keyPath:'id'})
  request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)
 })
 logWrite=logWrite.then(async()=>{
  const db=await logDatabase
  await new Promise(resolve=>{
   const tx=db.transaction('workers','readwrite'),store=tx.objectStore('workers')
   store.put(record)
   if(record.steps.length===1)store.getAllKeys().onsuccess=({target})=>{for(const key of target.result.slice(0,-LOG_KEEP))store.delete(key)}
   tx.oncomplete=tx.onerror=tx.onabort=resolve
  })
 }).catch(()=>{})
}
step('script')

self.addEventListener('install',()=>{timings.install=Date.now();step('install');self.skipWaiting()})
self.addEventListener('activate',event=>{
 timings.activate={start:Date.now()};step('activate')
 caches.keys().then(names=>Promise.all(names.filter(name=>name!==APP_CACHE).map(name=>caches.delete(name)))).then(deleted=>step(`old caches deleted: ${deleted.length}`),()=>step('old caches not deleted'))
 event.waitUntil(self.clients.claim().then(()=>{timings.activate.end=Date.now()}))
})

const own=url=>url.origin===scope.origin&&url.pathname.startsWith(scope.pathname)
const cacheable=url=>(own(url)&&url.pathname!==new URL('sw.js',scope).pathname)||CDNS.has(url.origin)
const versioned=url=>CDNS.has(url.origin)||url.searchParams.has('v')
const tileHost=url=>TILE_HOSTS.has(url.host)||url.host.endsWith('.geo.admin.ch')
// Code of the app without a tag: it belongs to the stored version, which alone replaces it.
const code=url=>own(url)&&/\.m?js$/.test(url.pathname)
// All navigations within the app share one stored index page.
const keyOf=url=>url.pathname===scope.pathname?scope.href:url.href

// The sources.
let appCache=null
const openApp=()=>appCache??=caches.open(APP_CACHE)
const appStore={
 reads:24,
 async read(key,{anyVersion}){
  const cache=await openApp()
  return (await cache.match(key))??(anyVersion?await cache.match(key,{ignoreSearch:true}):undefined)??null
 },
 async write(key,response){
  const cache=await openApp(),request=new Request(key),url=new URL(key)
  if(own(url)){
   // Other versions of the file, oldest first (keys are in storage order): all but the newest go.
   // The stored version's own files stay, and those of the one before.
   const record=await readRecord(),kept=new Set([...record?.files??[],...record?.previous??[]])
   const others=(await cache.keys(request,{ignoreSearch:true})).filter(old=>old.url!==request.url&&!kept.has(old.url)&&new URL(old.url).pathname===url.pathname)
   for(const old of others.slice(0,-1))await cache.delete(old)
  }
  await cache.put(request,response)
 }
}
// The stored version: {index, files, previous} (release-core.js).
const RECORD=new URL('.stored-version.json',scope).href
let record
async function readRecord(){return record??=await (await (await openApp()).match(RECORD))?.json()??null}
async function writeRecord(next){await (await openApp()).put(RECORD,new Response(JSON.stringify(next),{headers:{'Content-Type':'application/json'}}));record=next}
let tileDatabase=null
function openTiles(){
 tileDatabase??=new Promise((resolve,reject)=>{
  const request=indexedDB.open(TILE_DB,1)
  request.onupgradeneeded=()=>{const db=request.result;if(!db.objectStoreNames.contains('tiles'))db.createObjectStore('tiles',{keyPath:'id'});if(!db.objectStoreNames.contains('bodies'))db.createObjectStore('bodies',{keyPath:'url'})}
  request.onsuccess=()=>{const db=request.result;db.onversionchange=()=>{db.close();tileDatabase=null};resolve(db)}
  request.onerror=()=>{tileDatabase=null;reject(request.error)}
 })
 return tileDatabase
}
const tileStore={
 reads:32,
 async read(url){
  const db=await openTiles()
  const stored=await new Promise((resolve,reject)=>{const request=db.transaction('bodies').objectStore('bodies').get(url);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)})
  return stored?.body?new Response(stored.body,{headers:{'Content-Type':stored.type||'application/octet-stream'}}):null
 }
}
// `cache` is the loader's cache mode ('force-cache': the HTTP cache answers if
// it can). Offline nothing may reach the network, also not a request queued
// before: iOS answers one with its "turn off airplane mode" dialog. That
// includes a 'force-cache' request for a file the HTTP cache has evicted, so
// only 'only-if-cached' is left, which exists for the app's own origin.
const fetchSource=(request,{signal,cache})=>{
 if(!online()){
  const url=new URL(typeof request==='string'?request:request.url)
  if(!cache||url.origin!==scope.origin)return Promise.reject(new TypeError('Offline'))
  return fetch(url.href,{signal,cache:'only-if-cached',mode:'same-origin'})
 }
 const options=cache?{signal,cache}:{signal}
 return typeof request==='string'?fetch(request,{credentials:'same-origin',...options}):fetch(request,options)
}
// False only when the device is certainly offline.
const online=()=>self.navigator.onLine!==false
const loader=createLoader({stores:{app:appStore,tiles:tileStore},fetch:fetchSource,online,log:(...args)=>console.warn(...args)})

const releases=self.FrostRelease.createReleases({
 entry:scope.href,accepts:href=>cacheable(new URL(href)),versioned:href=>versioned(new URL(href)),
 load:(href,signal)=>loader.load({key:href,signal,versioned:true,priority:PRIORITY.BACKGROUND,race:true,networkCache:'force-cache'}),
 // 'no-cache': asks the server, so the HTTP cache's older copy does not pass for the deployed one.
 fetch:(href,signal)=>online()?fetch(href,{credentials:'same-origin',cache:'no-cache',signal}):Promise.reject(new TypeError('Offline')),
 read:async href=>await (await (await openApp()).match(href))?.text()??null,
 write:async(href,response)=>(await openApp()).put(href,response),readRecord,writeRecord
})
// The index page: the stored one. Without one, the network's; and while
// storage has not answered, the network's too once all of its files arrived.
function loadIndex(options){
 const run=releases.update(options),fresh=()=>run.index.then(response=>response.clone())
 run.stored.then(changed=>{if(changed)step('new version stored')},()=>{})
 const stored=openApp().then(cache=>cache.match(scope.href)).catch(()=>null)
 return Promise.any([stored.then(response=>response??fresh()),run.complete.then(fresh)]).catch(()=>{throw new TypeError('No source answered for the index')})
}

// Priorities: what the next frame needs first, then tiles, then the rest.
const BLOCKING=new Set(['document','script','style','worker','sharedworker','font','manifest'])
const priorityOf=request=>BLOCKING.has(request.destination)?PRIORITY.FRAME:PRIORITY.RESPONSIVE

self.addEventListener('fetch',event=>{
 const request=event.request,url=new URL(request.url)
 // What the worker leaves to the browser. Offline it fails here: a request
 // that reaches the network makes a phone show its "no connection" message.
 const direct=()=>{if(!online()&&url.origin!==scope.origin&&/^https?:$/.test(url.protocol))event.respondWith(Response.error())}
 if(request.method!=='GET')return direct()
 // Card thumbnails load directly and do not use the offline tiles.
 if(request.destination==='image'&&url.searchParams.get('frostmapper-preview')==='1')return direct()
 if(url.hostname==='tiles.mapterhorn.com'&&url.searchParams.get('frostmapper-route-stream')==='1')return direct()
 if(tileHost(url)){
  event.respondWith(loader.load({key:request.url,request,backend:'tiles',versioned:true,priority:PRIORITY.FRAME_VISUAL,store:false,signal:request.signal}))
  return
 }
 if(!cacheable(url))return direct()
 if(request.mode==='navigate'){
  const navigation={fetch:Date.now()};timings.navigations=[navigation,...timings.navigations].slice(0,5);step('navigation')
  const answer=loadIndex({restart:true})
  answer.then(()=>{navigation.cached=Date.now();step('answered')},()=>step('failed'))
  event.respondWith(answer)
  return
 }
 if(keyOf(url)===scope.href){event.respondWith(loadIndex());return}
 // App files: Cache Storage races the network from the start. A versioned file
 // races the HTTP cache instead ('force-cache'): two local copies, and the
 // network behind the second only when the browser has evicted it.
 const fixed=versioned(url)
 event.respondWith(loader.load({key:url.href,request,versioned:fixed||code(url),priority:priorityOf(request),race:true,networkCache:fixed?'force-cache':null}))
})

// The page reports the files it loaded before this worker controlled it:
// stored when missing, in the background.
self.addEventListener('message',event=>{
 if(event.data?.type==='startup-timings'){event.ports[0]?.postMessage({...timings,loader:loader.state()});return}
 if(event.data?.type!=='precache'||!Array.isArray(event.data.urls))return
 for(const href of event.data.urls){
  let url;try{url=new URL(href)}catch{continue}
  if(!cacheable(url))continue
  // The index is stored with its files.
  if(keyOf(url)===scope.href){releases.update();continue}
  loader.load({key:url.href,request:url.href,versioned:true,priority:PRIORITY.BACKGROUND,awaited:false}).catch(()=>{})
 }
})
