// Offline start. Keeps the app's own files (code, styles, bundled data), the
// pinned library modules from esm.sh and the OpenLayers stylesheet, so the app
// starts without a network. Live data is not handled here.
//
// Map tiles: requests to the tile hosts below are answered from the offline
// tile caches ('frostmapper-tiles:<layer>', filled by explicit downloads from
// the storage overview) and otherwise go to the network. Viewing alone does
// not store tiles.
//
// Versioned files (a ?v= query, pinned CDN URLs) never change: cache first.
// Everything else (index, data, unversioned modules): the cached copy at
// once, refreshed from the network in the background for the next start
// (stale-while-revalidate); the network only for files not cached yet. Waiting
// for the network first held a start on a weak connection for a timeout per
// file, one after another along the import chain (16 s on a stalled one).
// A deploy reaches a device one start late: that start's stale index loads
// the matching versioned files, and the refreshed copies serve the next one.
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
self.addEventListener('install',()=>{timings.install=Date.now();self.skipWaiting()})
self.addEventListener('activate',event=>event.waitUntil((async()=>{
 timings.activate={start:Date.now()}
 const keys=await caches.keys();timings.activate.keys=Date.now();timings.activate.caches=keys.length
 for(const key of keys)if(key.startsWith('frostmapper-app-')&&key!==CACHE)await caches.delete(key)
 await self.clients.claim();timings.activate.end=Date.now()
})()))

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
  const navigation={fetch:Date.now()};timings.navigations=[navigation,...timings.navigations].slice(0,5)
  event.respondWith(staleWhileRevalidate(event,request,scope.href,navigation));return
 }
 event.respondWith(immutable(url)?cacheFirst(request):staleWhileRevalidate(event,request,request))
})

// The page reports the files it loaded before this worker controlled it.
self.addEventListener('message',event=>{
 if(event.data?.type==='startup-timings'){event.ports[0]?.postMessage(timings);return}
 if(event.data?.type!=='precache'||!Array.isArray(event.data.urls))return
 event.waitUntil(precache(event.data.urls))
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

async function cached(key){
 const cache=await caches.open(CACHE)
 return await cache.match(key)??await cache.match(key,{ignoreSearch:true})
}

async function cacheFirst(request){
 const cache=await caches.open(CACHE),hit=await cache.match(request)
 if(hit)return hit
 try{const response=await fetch(request);await store(request,response.clone());return response}
 catch(error){const older=await cached(request);if(older)return older;throw error}
}

async function tile(request){
 for(const name of await caches.keys()){
  if(!name.startsWith('frostmapper-tiles:'))continue
  const hit=await (await caches.open(name)).match(request.url)
  if(hit)return hit
 }
 return fetch(request)
}

// The cached copy if there is one, while the network refreshes it (the
// worker is kept alive for that); else the network.
async function staleWhileRevalidate(event,request,key,timing=null){
 const network=fetch(request).then(async response=>{if(response.ok)await store(key,response.clone());return response})
 event.waitUntil(network.catch(()=>{}))
 const hit=await cached(key)
 if(timing){timing.cached=Date.now();timing.hit=!!hit}
 return hit??network
}
