import {downloadWakeLock} from './screen-wake-lock.js?v=download-wake-status-v1'
import {TileCompression} from './tile-compression.js?v=route-compulsory-cut-terminal-idle-release-active-v1'
import {supportsTileCompression} from './tile-providers.js?v=aventi-7a5b2e9e'
import {TokenBucket} from './token-bucket.js?v=offline-v4'
import {regionTiles,storedTiles} from './tile-walk.js?v=tags-aligned-v1'
import {retryAfterMs} from '../map/snow-season/download-gate.js?v=snow-serial-v6'

// Downloading and clearing the tiles of a region, one job per layer at a
// time. Jobs report {kind,done,total,failed,active} through `progress`
// events ({detail:{layerId}}) and can be cancelled.
//
// Downloads go through per-host token buckets, a few requests at a time,
// and skip stored tiles. Tiles the map already loaded this session (seen in
// the page's resource timings) are requested from the browser's HTTP cache
// for hosts that allow caching: they need no server request (and work while
// offline), without waiting for a token; a token is charged afterwards, as
// a cache hit cannot be told from a network response across origins.
// OpenLayers' own tile cache holds decoded images, not the files, so it
// cannot be stored as is (re-encoding would change size and quality).

/** Tile URLs loaded by the page recently (bounded, oldest dropped first). */
export class RecentTiles{
 constructor(limit=50000){
  this.limit=limit;this.urls=new Set()
  try{new PerformanceObserver(list=>{for(const entry of list.getEntries())this.add(entry.name)}).observe({type:'resource',buffered:true})}catch{/* no resource timing */}
 }
 add(url){this.urls.delete(url);this.urls.add(url);if(this.urls.size>this.limit)this.urls.delete(this.urls.values().next().value)}
 has(url){return this.urls.has(url)}
}

const MAX_OFFLINE_ZOOM=16
export const offlineDownloadRegion=region=>({...region,maxZoom:Math.min(region.maxZoom,MAX_OFFLINE_ZOOM)})
const PROGRESS_MS=100

export class TileJobs extends EventTarget{
 constructor({concurrency=4,timeoutMs=20000,fetchImpl=(...args)=>fetch(...args),recent=new RecentTiles(),compression=new TileCompression(),wakeLock=downloadWakeLock()}={}){
  super();Object.assign(this,{concurrency,timeoutMs,fetchImpl,recent,compression,wakeLock});this.buckets=new Map();this.jobs=new Map();this.timers=new Map()
 }
 job(layerId){return this.jobs.get(layerId)??null}
 bucket(url,provider){
  const host=new URL(url).host
  if(!this.buckets.has(host))this.buckets.set(host,new TokenBucket({rate:provider.rate,burst:provider.burst}))
  return this.buckets.get(host)
 }
 cancel(layerId){this.jobs.get(layerId)?.controller.abort()}
 /** Stores every tile of `region` (tile-region.js) for `tiles` (layer-tiles.js). */
 download(layerId,{tiles,region,store,total}){
  return this.run(layerId,'download',total,store,async(job,signal)=>{
   await store.load()
   for(const url of tiles.extraUrls)if(!(await store.hasFile(url)))await this.fetchInto(store,url,null,tiles.provider,signal)
   const entries=regionTiles(offlineDownloadRegion(region),{signal})
   const worker=async()=>{
    for(;;){
     const next=await entries.next();if(next.done||signal.aborted)return
     const coord=next.value,url=tiles.url(...coord);job.seen++
     if(!url||store.has(...coord)||(await store.adopt(url,coord))||(await this.fetchInto(store,url,coord,tiles.provider,signal)))job.done++
     else if(!signal.aborted)job.failed++
     if(job.seen>job.total)job.total=job.seen
     this.progress(layerId)
    }
   }
   await Promise.all(Array.from({length:this.concurrency},worker))
   if(!signal.aborted)job.total=job.seen
  })
 }
 /** Removes the stored tiles of `region`; all of them at once when the
  * region holds every stored tile. */
 clear(layerId,{tiles,region,store,total}){
  return this.run(layerId,'clear',total,store,async(job,signal)=>{
   await store.load()
   if(total>=store.count){await store.clear();job.done=job.total;return}
   for await (const coord of storedTiles(region,store.index,{signal})){
    const url=tiles.url(...coord);if(url)await store.delete(url,coord)
    job.done++;this.progress(layerId)
   }
  })
 }
 async run(layerId,kind,total,store,body){
  if(this.job(layerId)?.active)return
  const controller=new AbortController(),job={kind,total:Math.max(0,total|0),done:0,failed:0,seen:0,active:true,cancelled:false,controller}
  const release=kind==='download'?this.wakeLock.hold():null
  if(release)controller.signal.addEventListener('abort',release,{once:true})
  this.jobs.set(layerId,job);this.progress(layerId,true)
  try{await body(job,controller.signal)}
  catch(error){if(!controller.signal.aborted)throw error}
  finally{
   if(release){
    controller.signal.removeEventListener('abort',release)
    release()
   }
   job.active=false;job.cancelled=controller.signal.aborted
   await store.flush().catch(()=>{})
   this.progress(layerId,true)
  }
 }
 progress(layerId,now=false){
  if(now){clearTimeout(this.timers.get(layerId));this.timers.delete(layerId);this.dispatchEvent(new CustomEvent('progress',{detail:{layerId}}));return}
  if(this.timers.has(layerId))return
  this.timers.set(layerId,setTimeout(()=>{this.timers.delete(layerId);this.dispatchEvent(new CustomEvent('progress',{detail:{layerId}}))},PROGRESS_MS))
 }
 async fetchInto(store,url,coord,provider,signal,attempts=3){
  const warm=provider.httpCache&&this.recent.has(url),bucket=this.bucket(url,provider)
  for(let attempt=0;attempt<attempts&&!signal.aborted;attempt++){
   if(!warm||attempt)await bucket.take()
   if(signal.aborted)return false
   const controller=new AbortController(),abort=()=>controller.abort(),timer=setTimeout(abort,this.timeoutMs)
   signal.addEventListener('abort',abort)
   try{
    const fromCache=warm&&!attempt
    const response=await this.fetchImpl(url,{mode:'cors',credentials:'omit',signal:controller.signal,cache:fromCache?'force-cache':'default'})
    // Whether it came from the cache is not observable across origins, so
    // it is paid for afterwards: the host's average rate holds either way.
    if(fromCache)bucket.charge()
    if(response.status===429||response.status===503){bucket.pause(retryAfterMs(response.headers.get('Retry-After'))??30000);continue}
    // A store that accepts it records a tile the server does not have.
    if(response.status===404&&store.acceptsMissing){await store.put(url,null,null,coord);return true}
    if(!response.ok)return false
    const source=await response.blob()
    const compressed=coord&&supportsTileCompression(provider,url)?await this.compression.encode(source,provider,signal):null
    if(signal.aborted)return false
    await store.put(url,compressed??source,compressed?.type??response.headers.get('Content-Type'),coord)
    return true
   }catch{/* network error, timeout or cancel: retry unless cancelled */}
   finally{clearTimeout(timer);signal.removeEventListener('abort',abort)}
  }
  return false
 }
}
