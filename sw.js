// Offline start and offline tiles. Every request of the app goes through one
// loader (src/offline/loader-core.js): local storage first, the network for
// what it lacks, within budgets of requests in flight. See that file for the
// rules; this one wires up the sources.
//
// - The app's files (code, styles, bundled data, the pinned library modules
//   and the OpenLayers stylesheet): Cache Storage ('frostmapper-app-v2'),
//   stored as they come from the network. A newer index page is used only once
//   all files of its version are stored (src/offline/app-update.js), so a start
//   never waits for the network when a complete version is on the device.
// - Map tiles: the offline tiles in IndexedDB ('frostmapper-offline', filled
//   by explicit downloads from the storage overview, src/offline/tile-store.js),
//   else the network. Viewing alone does not store tiles.
//
// Nothing here waits long for storage: requests to one that does not answer
// go to the network. Writes do not keep this worker alive,
// so they cannot keep an update of it waiting (a waiting worker activates only
// once the active one has no unfinished work); a write cut short is made again
// on a later start. Every other cache is deleted on activation, in the
// background.
//
// The scripts are imported with a version tag: change the tag when one changes,
// so this file changes too and browsers install the new worker.
importScripts('./src/offline/loader-core.js?v=storage-first-v1','./src/offline/app-update.js?v=storage-first-v1')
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
  if(key===scope.href){updater.offer(response);return}
  await (await openApp()).put(key,response)
 }
}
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
// A navigation request cannot be fetched again with options: its URL is.
// `cache` is the loader's cache mode ('force-cache': the HTTP cache answers if it can).
// Offline the HTTP cache is asked without a way to the network where the
// browser allows that (same-origin files); for the library modules, missing
// from storage only if something went wrong, it may lead there.
const fetchSource=(request,{signal,cache})=>{
 if(cache&&!online()){const url=typeof request==='string'?request:request.url;if(new URL(url).origin===scope.origin)return fetch(url,{signal,cache:'only-if-cached',mode:'same-origin',credentials:'same-origin'})}
 const options=cache?{signal,cache}:{signal}
 return typeof request==='string'||request.mode==='navigate'?fetch(typeof request==='string'?request:request.url,{credentials:'same-origin',...options}):fetch(request,options)
}
// False only when the device is certainly offline: by this worker's own
// navigator.onLine or by what a page reports of its (src/offline/register.js),
// as a worker's may lag behind.
let pageOnline=null
const online=()=>self.navigator.onLine!==false&&pageOnline!==false
self.addEventListener('online',()=>{pageOnline=null})
// A worker started again under an open page asks for it.
self.clients.matchAll().then(pages=>pages.forEach(page=>page.postMessage({type:'report-online'}))).catch(()=>{})
const loader=createLoader({stores:{app:appStore,tiles:tileStore},fetch:fetchSource,online,log:(...args)=>console.warn(...args)})
const updater=self.FrostAppUpdate.createUpdater({index:scope.href,accepts:cacheable,open:openApp,log:(...args)=>console.warn(...args),
 fetch:(url,{fresh}={})=>online()?fetch(url,{credentials:'same-origin',signal:AbortSignal.timeout(60000),...fresh?{cache:'no-cache'}:{},...url.endsWith('.css')&&new URL(url).origin!==scope.origin?{mode:'no-cors'}:{}}):Promise.reject(new TypeError('offline'))})
// How long storage may take before the network is asked too. App files: a start
// makes many requests one after another, and the HTTP cache is a second local
// copy. Tiles: storage is all there is to a tile on a weak connection.
const APP_PATIENCE=400,TILE_PATIENCE=2000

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
  event.respondWith(loader.load({key:request.url,request,backend:'tiles',versioned:true,priority:PRIORITY.FRAME_VISUAL,store:false,patience:TILE_PATIENCE,newestFirst:true,signal:request.signal}))
  return
 }
 if(!cacheable(url))return direct()
 if(request.mode==='navigate'){
  // A new page: what an earlier one reported may be out of date.
  pageOnline=null
  // In place of the only page (a reload, the app opened again): what that one
  // still waits for would keep the network busy, on a weak connection for a minute.
  self.clients.matchAll({type:'window',includeUncontrolled:true}).then(pages=>{if(pages.length<=1)loader.giveUpAll('tiles')}).catch(()=>{})
  const navigation={fetch:Date.now()};timings.navigations=[navigation,...timings.navigations].slice(0,5);step('navigation')
  const answer=loader.load({key:scope.href,request,priority:PRIORITY.FRAME,race:true,preferStorage:true})
  answer.then(()=>{navigation.cached=Date.now();step('answered')},()=>step('failed'))
  event.respondWith(answer)
  return
 }
 // App files. The index page also comes here when read as data (src/workers/hot-swap.js).
 const fixed=versioned(url),key=keyOf(url)
 event.respondWith(loader.load({key,request,versioned:fixed,priority:priorityOf(request),race:!fixed,preferStorage:key===scope.href,...fixed?{patience:APP_PATIENCE,networkCache:'force-cache'}:{}}))
})

// The page reports the files it loaded before this worker controlled it:
// stored when missing, in the background.
self.addEventListener('message',event=>{
 if(event.data?.type==='startup-timings'){event.ports[0]?.postMessage({...timings,loader:loader.state()});return}
 if(event.data?.type==='online'){pageOnline=event.data.online;return}
 if(event.data?.type!=='precache'||!Array.isArray(event.data.urls))return
 for(const href of event.data.urls){
  let url;try{url=new URL(href)}catch{continue}
  if(!cacheable(url))continue
  loader.load({key:keyOf(url),request:url.href,versioned:true,priority:PRIORITY.BACKGROUND,awaited:false}).catch(()=>{})
 }
})
