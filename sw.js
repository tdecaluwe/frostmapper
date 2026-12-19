// Offline start. Keeps the app's own files (code, styles, bundled data), the
// pinned library modules from esm.sh and the OpenLayers stylesheet, so the app
// starts without a network. Live data is not handled here.
//
// Map tiles: requests to the tile hosts below are answered from the offline
// tiles in IndexedDB ('frostmapper-offline', filled by explicit downloads from
// the storage overview, src/offline/tile-store.js) and otherwise go to the
// network. Viewing alone does not store tiles. Tiles of earlier versions in
// Cache Storage ('frostmapper-tiles:<layer>') are still looked up, within
// LOOKUP_LIMIT, until the page has copied them (Cache Storage stopped
// answering on an iPhone with ~1 GB of them).
//
// Versioned files (a ?v= query, pinned CDN URLs) never change: cache first.
// Everything else (index, data, unversioned modules): the cached copy at
// once, refreshed from the network in the background for the next start
// (stale-while-revalidate); the network only for files not cached yet. Waiting
// for the network first held a start on a weak connection for a timeout per
// file, one after another along the import chain (16 s on a stalled one).
// A deploy reaches a device one start late: that start's stale index loads
// the matching versioned files, and the refreshed copies serve the next one.
// No request waits more than LOOKUP_LIMIT for Cache Storage while the network
// can answer (see lookup()).
// Of each same-origin file the latest two versions are kept: a page still
// running the previous version (pool jobs are swapped in it, not the page,
// src/workers/hot-swap.js) can load its files while the next one is stored.
const CACHE='frostmapper-app-v1'
const CDNS=new Set(['https://esm.sh','https://cdn.jsdelivr.net'])
const TILE_HOSTS=new Set(['tile.opentopomap.org','backup.opentopomap.org','cache.kartverket.no','data.geopf.fr','wmts.geo.admin.ch','tiles.mapterhorn.com','tiles.arcgis.com'])
const scope=new URL(self.registration.scope)

// Startup timings (epoch ms) for the page's startup report (src/map/debug/startup-report.js): when this worker's
// script ran, its install and activation, and the last few navigations (arrival, cache lookup, response).
const timings={boot:Date.now(),navigations:[]}

// The same steps, also written to IndexedDB ('frostmapper-startup'): Safari
// stops a worker that has not answered a navigation in 70 s and loads the page
// from the network, and that worker's timings go with it. The log survives it,
// so the report shows how far the stopped worker got. One record per worker
// instance, the latest ten kept; writes are best effort.
const LOG_DB='frostmapper-startup',LOG_KEEP=10
const instance={id:`${timings.boot}-${Math.random().toString(36).slice(2,6)}`,boot:timings.boot,steps:[]}
let logDatabase=null,logWrite=Promise.resolve()
function openLog(){
 return logDatabase??=new Promise((resolve,reject)=>{
  const request=indexedDB.open(LOG_DB,1)
  request.onupgradeneeded=()=>request.result.createObjectStore('workers',{keyPath:'id'})
  request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)
 })
}
function step(name){
 instance.steps.push([name,Date.now()])
 const record=structuredClone(instance)
 logWrite=logWrite.then(async()=>{
  const db=await openLog()
  await new Promise(resolve=>{
   const tx=db.transaction('workers','readwrite'),store=tx.objectStore('workers')
   store.put(record)
   if(record.steps.length===1)store.getAllKeys().onsuccess=({target})=>{for(const key of target.result.slice(0,-LOG_KEEP))store.delete(key)}
   tx.oncomplete=tx.onerror=tx.onabort=resolve
  })
 }).catch(()=>{})
 return logWrite
}
step('script')

// Probe: does Cache Storage answer at all in this worker? The list of caches,
// a new empty cache, and the app cache (whose lookups were seen not to answer
// on an iPhone), each logged when it answers.
;(async()=>{
 const probe=async(name,work)=>{try{const result=await work();step(`probe ${name} ${result??''}`.trim())}catch(error){step(`probe ${name} failed ${error?.name??''}`.trim())}}
 probe('cache list',async()=>`${(await caches.keys()).length} caches`)
 probe('new cache',async()=>{const cache=await caches.open('frostmapper-probe');await cache.match(scope.href);return 'opened'})
 probe('app cache',async()=>{const cache=await caches.open(CACHE);return `opened ${(await cache.keys()).length} files`})
})()

self.addEventListener('install',()=>{timings.install=Date.now();step('install');self.skipWaiting()})
// Activation does not wait for Cache Storage (which may not answer): caches of
// earlier app versions are deleted in the background.
self.addEventListener('activate',event=>event.waitUntil((async()=>{
 timings.activate={start:Date.now()};step('activate')
 caches.keys().then(keys=>{for(const key of keys)if(key.startsWith('frostmapper-app-')&&key!==CACHE)caches.delete(key).catch(()=>{})},()=>{})
 await self.clients.claim();timings.activate.end=Date.now()
})()))

// Keeps the worker alive for `promise`, but not past KEEP_ALIVE_MS. A waiting
// new version of this worker activates only once the active one has no
// unfinished work: on an iPhone, saving to a Cache Storage that never answered
// kept every update waiting.
const KEEP_ALIVE_MS=30000
const keepAlive=(event,promise)=>event.waitUntil(Promise.race([promise.catch(()=>{}),new Promise(resolve=>setTimeout(resolve,KEEP_ALIVE_MS))]))

const own=url=>url.origin===scope.origin&&url.pathname.startsWith(scope.pathname)
const cacheable=url=>(own(url)&&url.pathname!==new URL('sw.js',scope).pathname)||CDNS.has(url.origin)
const immutable=url=>CDNS.has(url.origin)||url.searchParams.has('v')

self.addEventListener('fetch',event=>{
 const request=event.request,url=new URL(request.url)
 if(request.method!=='GET')return
 // Card thumbnails load directly and do not use the offline tile caches.
 if(request.destination==='image'&&url.searchParams.get('frostmapper-preview')==='1')return
 if(TILE_HOSTS.has(url.host)||url.host.endsWith('.geo.admin.ch')){event.respondWith(tile(request));return}
 if(!cacheable(url))return
 // All navigations within the app share one cached index page.
 if(request.mode==='navigate'){
  const navigation={fetch:Date.now()};timings.navigations=[navigation,...timings.navigations].slice(0,5);step('navigation')
  event.respondWith(navigate(event,request,navigation));return
 }
 event.respondWith(immutable(url)?cacheFirst(event,request):staleWhileRevalidate(event,request,request))
})

// The page reports the files it loaded before this worker controlled it.
self.addEventListener('message',event=>{
 if(event.data?.type==='startup-timings'){event.ports[0]?.postMessage(timings);return}
 if(event.data?.type!=='precache'||!Array.isArray(event.data.urls))return
 keepAlive(event,precache(event.data.urls))
})

async function precache(urls){
 const cache=await caches.open(CACHE)
 for(const href of urls){
  let url;try{url=new URL(href)}catch{continue}
  if(!cacheable(url))continue
  const key=url.href===scope.href||url.pathname===scope.pathname?scope.href:url.href
  if(await cache.match(key))continue
  try{const response=await fetch(url.href,{credentials:'same-origin'});await store(key,response)}catch{}
 }
}

async function store(key,response){
 if(!response.ok&&response.type!=='opaque')return
 const cache=await caches.open(CACHE),request=typeof key==='string'?new Request(key):key,url=new URL(request.url)
 if(own(url)){
  // Other versions of the file, oldest first (keys are in storage order): all but the newest go.
  const others=(await cache.keys(request,{ignoreSearch:true})).filter(old=>old.url!==request.url&&new URL(old.url).pathname===url.pathname)
  for(const old of others.slice(0,-1))await cache.delete(old)
 }
 await cache.put(request,response)
}

async function cached(key,log=false){
 const cache=await caches.open(CACHE)
 if(log)step('cache opened')
 return await cache.match(key)??await cache.match(key,{ignoreSearch:true})
}

// Cache Storage on an iPhone with ~2 GB stored was seen not to answer a
// lookup before Safari's 70 s limit for a navigation. A lookup slower than
// LOOKUP_LIMIT does not hold a request: then whichever comes first, the cached
// copy or a good network response. After one slow lookup the next requests
// of the same kind (app files, offline tiles) do not wait for the cache at
// all, until a lookup of that kind answers again.
const LOOKUP_LIMIT=3000,SLOW=Symbol('slow'),stalled={app:false,tiles:false}
function lookup(kind,find){
 const found=find()
 found.then(()=>{if(stalled[kind]){stalled[kind]=false;step(`${kind} cache answered`)}},()=>{})
 found.kind=kind
 return found
}
async function inTime(found){
 const kind=found.kind;let timer
 const first=await Promise.race([found.catch(()=>null),new Promise(resolve=>{timer=setTimeout(resolve,stalled[kind]?0:LOOKUP_LIMIT,SLOW)})])
 clearTimeout(timer)
 if(first===SLOW&&!stalled[kind]){stalled[kind]=true;step(`${kind} cache slow`)}
 return first
}
// The cached copy or a good network response, whichever comes first; else the network's answer.
const firstOf=(found,network)=>Promise.any([found.then(hit=>hit??Promise.reject()),network.then(response=>response.ok||response.type==='opaque'?response:Promise.reject())]).catch(()=>network)

async function cacheFirst(event,request){
 const found=lookup('app',async()=>(await caches.open(CACHE)).match(request)),first=await inTime(found)
 if(first&&first!==SLOW)return first
 const network=fetch(request)
 keepAlive(event,network.then(response=>store(request,response.clone())))
 if(first===SLOW)return firstOf(found,network)
 try{return await network}
 catch(error){const older=await inTime(lookup('app',()=>cached(request)));if(older&&older!==SLOW)return older;throw error}
}

// The offline tile database (as src/offline/tile-store.js creates it).
let offlineDatabase=null
function openOffline(){
 offlineDatabase??=new Promise((resolve,reject)=>{
  const request=indexedDB.open('frostmapper-offline',1)
  request.onupgradeneeded=()=>{const db=request.result;if(!db.objectStoreNames.contains('tiles'))db.createObjectStore('tiles',{keyPath:'id'});if(!db.objectStoreNames.contains('bodies'))db.createObjectStore('bodies',{keyPath:'url'})}
  request.onsuccess=()=>{const db=request.result;db.onversionchange=()=>{db.close();offlineDatabase=null};resolve(db)}
  request.onerror=()=>{offlineDatabase=null;reject(request.error)}
 })
 return offlineDatabase
}
async function offlineTile(url){
 const db=await openOffline()
 const stored=await new Promise((resolve,reject)=>{const request=db.transaction('bodies').objectStore('bodies').get(url);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)})
 return stored?.body?new Response(stored.body,{headers:{'Content-Type':stored.type||'application/octet-stream'}}):null
}

async function storedTile(request){
 for(const name of await caches.keys()){
  if(!name.startsWith('frostmapper-tiles:'))continue
  const hit=await (await caches.open(name)).match(request.url)
  if(hit)return hit
 }
 return null
}
// An offline tile, a tile from the legacy caches, or the network; a slow
// legacy lookup does not hold the tile (lookup()).
async function tile(request){
 const offline=await offlineTile(request.url).catch(()=>null)
 if(offline)return offline
 const found=lookup('tiles',()=>storedTile(request)),first=await inTime(found)
 return first===SLOW?firstOf(found,fetch(request)):first??fetch(request)
}

// The network response, stored for the next start in the background (the
// worker is kept alive for that). Storing is not waited for: the response
// must not depend on Cache Storage answering.
function refresh(event,request,key){
 const network=fetch(request)
 keepAlive(event,network.then(response=>response.ok?store(key,response.clone()):null))
 return network
}

// The cached copy if there is one, while the network refreshes it; else the network.
async function staleWhileRevalidate(event,request,key){
 const network=refresh(event,request,key),found=lookup('app',()=>cached(key)),first=await inTime(found)
 return first===SLOW?firstOf(found,network):first??network
}

// The app's page, as staleWhileRevalidate, with its steps logged.
async function navigate(event,request,timing){
 const network=refresh(event,request,scope.href),found=lookup('app',()=>cached(scope.href,true))
 found.then(hit=>{timing.cached=Date.now();timing.hit=!!hit;step(hit?'cache hit':'cache miss')},()=>step('cache failed'))
 network.then(response=>step(`network ${response.status}`),()=>step('network failed'))
 const first=await inTime(found)
 return first===SLOW?firstOf(found,network):first??network
}
