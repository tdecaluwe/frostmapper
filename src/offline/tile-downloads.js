import {TokenBucket} from './token-bucket.js?v=offline-maps-v1'
import {tileProvider} from './tile-providers.js?v=offline-maps-v1'
import {retryAfterMs} from '../map/snow-season/download-gate.js'

// Offline tiles live in one Cache Storage cache per layer; the service worker
// answers tile requests from these caches before the network. Each stored
// response records its size, so the storage overview can report it.
const PREFIX='frostmapper-tiles:'
const SIZE_HEADER='X-Frostmapper-Bytes'
export const tileCacheName=layerId=>PREFIX+layerId

export async function cachedTileUrls(layerId){
 if(!globalThis.caches)return new Set()
 const cache=await caches.open(tileCacheName(layerId))
 return new Set((await cache.keys()).map(request=>request.url))
}
export async function cachedTileBytes(layerId){
 if(!globalThis.caches||!(await caches.has(tileCacheName(layerId))))return {bytes:0,count:0}
 const responses=await (await caches.open(tileCacheName(layerId))).matchAll()
 return {bytes:responses.reduce((sum,response)=>sum+Number(response.headers.get(SIZE_HEADER)||0),0),count:responses.length}
}

/** Downloads a layer's planned tiles through per-host token buckets, a few
 * requests at a time, skipping tiles already stored. Emits `progress` events
 * ({detail:{layerId}}); `state(layerId)` gives {done,total,failed,active}. */
export class TileDownloads extends EventTarget{
 constructor({concurrency=4,timeoutMs=20000,fetchImpl=(...args)=>fetch(...args)}={}){
  super();Object.assign(this,{concurrency,timeoutMs,fetchImpl});this.buckets=new Map();this.states=new Map()
 }
 state(layerId){return this.states.get(layerId)??null}
 bucket(url){
  const provider=tileProvider(url),host=new URL(url).host
  if(!this.buckets.has(host))this.buckets.set(host,new TokenBucket({rate:provider.rate,burst:provider.burst}))
  return this.buckets.get(host)
 }
 async start(layerId,plan){
  if(this.state(layerId)?.active||!plan?.urls||plan.tooLarge)return
  const stored=await cachedTileUrls(layerId),pending=plan.urls.filter(url=>!stored.has(url))
  const state={active:true,total:plan.total,done:plan.total-pending.length,failed:0}
  this.states.set(layerId,state);this.emit(layerId)
  const cache=await caches.open(tileCacheName(layerId))
  let next=0
  const worker=async()=>{
   while(next<pending.length){
    const url=pending[next++]
    if(await this.fetchTile(url,cache))state.done++;else state.failed++
    this.emit(layerId)
   }
  }
  try{await Promise.all(Array.from({length:Math.min(this.concurrency,pending.length)},worker))}
  finally{state.active=false;this.emit(layerId)}
 }
 async fetchTile(url,cache,attempts=3){
  const bucket=this.bucket(url)
  for(let attempt=0;attempt<attempts;attempt++){
   await bucket.take()
   const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),this.timeoutMs)
   try{
    const response=await this.fetchImpl(url,{mode:'cors',credentials:'omit',signal:controller.signal})
    if(response.status===429||response.status===503){bucket.pause(retryAfterMs(response.headers.get('Retry-After'))??30000);continue}
    if(!response.ok)return false
    const blob=await response.blob()
    await cache.put(url,new Response(blob,{headers:{'Content-Type':response.headers.get('Content-Type')||blob.type,[SIZE_HEADER]:String(blob.size)}}))
    return true
   }catch{/* network error or timeout: retry */}
   finally{clearTimeout(timer)}
  }
  return false
 }
 emit(layerId){this.dispatchEvent(new CustomEvent('progress',{detail:{layerId}}))}
}

export const tileDownloads=new TileDownloads()
