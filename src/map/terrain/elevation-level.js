// Mapterhorn elevation tiles as a tile level (src/tiles/graph.js), shared by
// everything that needs terrain: steepness tiles, sun layers, route planning.
// Tiles are the WebP files as served (about 50 KB), keyed by source tile
// (elevation.js), kept in IndexedDB up to a limit (they can always be fetched
// again) and counted by the storage overview. A tile the server does not have
// is stored as {png: null}, so the walk up to an existing ancestor needs no
// request next time. Pool jobs get tiles through the 'elevation-tile'
// request (elevation.js), and decode and cache heights on their worker.
import {TileGraph} from '../../tiles/graph.js?v=responsive-v7'
import {IndexedDBStore} from '../../tiles/stores.js?v=terrain-cache-reads-v1'
import {elevationTilesOf,fetchSourceTile,sourceKeyOf,sourceParent} from './elevation.js?v=route-compulsory-cut-resample-aligned-release-v1'

const MAX_DOWNLOADS=16
const MAX_ROUTE_WARM_DOWNLOADS=8
const MAX_TERMINAL_DOWNLOADS=4
const TERMINAL_QUEUE_LIMIT=12
const TERMINAL_HEADROOM=4
const TERMINAL_GRACE_MS=60
const TERMINAL_LIFETIME_MS=3500
const TERMINAL_SLOW_MS=120
const TERMINAL_DELIVERY_SAMPLES=6
const TERMINAL_NETWORK_SAMPLES=64
const TERMINAL_NETWORK_MAX_AGE_MS=8000
const DATABASE='frostmapper-terrain'

export class ElevationTiles extends TileGraph(){
 constructor({store=null,fetchImpl=(...args)=>fetch(...args),maxDownloads=MAX_DOWNLOADS}={}){
  super();Object.assign(this,{fetchImpl,maxDownloads});this.active=0;this.waiting=[];this.order=0;this.warming=new Set()
  this.terminalQueued=new Map()
  this.terminalActive=new Set()
  this.terminalWake=null
  this.routeDeliveries=new Map()
  this.networkDeliveries=new Map()
  this.exactWarmQueue=null
  this.exactWarmActive=new Set()
  this.exactWarmReserved=new Set()
  this.routeStreams=new Map()
  this.streamChecks=new Set()
  this.initGraph({name:'elevation (Mapterhorn)',store,memory:64,size:value=>value?.png?.byteLength??0})
 }
 // A root level: a missing tile is downloaded.
 // At most maxDownloads at once; waiting downloads start soonest-needed first
 // (rank: from the jobs asking, reprojection/tile-demand.js), then oldest.
 async computeTile(key,values,{signal,rank=()=>0}={}){
  this.exactWarmReserved.delete(key)
  return this.downloadInSlot(rank,async()=>{
   signal?.throwIfAborted()
   const start=performance.now()
   const png=await fetchSourceTile(key,{fetchImpl:this.fetchImpl,signal})
   if(png){
    const end=performance.now()
    this.networkDeliveries.delete(key)
    if(this.networkDeliveries.size>=TERMINAL_NETWORK_SAMPLES)
     this.networkDeliveries.delete(this.networkDeliveries.keys().next().value)
    this.networkDeliveries.set(key,{elapsed:end-start,end})
   }
   return {png}
  })
 }
 async downloadInSlot(rank,download){
  if(this.active<this.maxDownloads)this.active++
  else await new Promise(resolve=>this.waiting.push({resolve,rank,order:++this.order}))
  try{
   return await download()
  }finally{
   let next=-1,best=Infinity
   for(let i=0;i<this.waiting.length;i++){const w=this.waiting[i],r=w.rank();if(next<0||r<best||r===best&&w.order<this.waiting[next].order){best=r;next=i}}
   if(next>=0)this.waiting.splice(next,1)[0].resolve();else this.active--
   this.pumpTerminal()
   this.pumpExactWarm()
  }
 }
 async openRouteStream(key,{rank=()=>0,isCurrent=()=>true,group}={},shallow=false){
  const unsampled=(this.routeDeliveries.get(group)?.size??0)<3
  if(!this.hasSlowRouteDelivery(group)&&!(shallow&&unsampled))return null
  if(this.streamChecks.has(key)||!isCurrent())return null
  const {memory,pending,store}=this.graph
  if(memory.has(key)||pending.has(key))return null
  this.streamChecks.add(key)
  let queued=false
  try {
   if(await store?.get(key)||!isCurrent()||memory.has(key)||pending.has(key))return null
   const token=++this.order
   queued=true
   return await new Promise(resolve=>{
    void this.downloadInSlot(rank,async()=>{
     if(!isCurrent()||memory.has(key)||pending.has(key))return resolve(null)
     // The worker owns the partial response. Reserve this download slot
     // until it reports completion, or release it if the worker is gone.
     return new Promise(release=>{
      const close=()=>{
       if(!this.routeStreams.delete(token))return
       clearTimeout(timer)
       release()
      }
      const timer=setTimeout(close,15000)
      this.routeStreams.set(token,close)
      resolve({token})
     })
    }).catch(()=>resolve(null)).finally(()=>this.streamChecks.delete(key))
   })
  }finally{
   if(!queued)this.streamChecks.delete(key)
  }
 }
 closeRouteStream(token){this.routeStreams.get(token)?.()}
 // Queue only current-pass native keys. A normal demand joins the pending
 // graph entry and raises its rank with no second download.
 warmExactPlan(keys,limit,phase,{rank=()=>0,isCurrent=()=>true,group}={},readyPort){
  if(!isCurrent()||!this.hasSlowRouteDelivery(group)){readyPort?.close();return}
  const previous=this.exactWarmQueue
  if(previous?.group===group&&previous.phase>=phase){readyPort?.close();return}
  previous?.readyPort?.close()
  this.exactWarmQueue={group,phase,rank,isCurrent,limit:Math.min(12,limit),keys:keys.slice(0,64),readyPort,inFlight:0}
  this.pumpExactWarm()
 }
 pumpExactWarm(){
  const work=this.exactWarmQueue
  if(!work)return
  if(!work.isCurrent()){work.readyPort?.close();this.exactWarmQueue=null;return}
  while(work.keys.length&&!this.waiting.length&&this.active+this.exactWarmReserved.size<this.maxDownloads-2&&this.exactWarmActive.size<work.limit){
   const key=work.keys.shift()
   if(this.graph.memory.has(key)){
    if(this.graph.memory.get(key)?.value?.png)work.readyPort?.postMessage(key)
    continue
   }
   if(this.graph.pending.has(key)||this.streamChecks.has(key))continue
   this.exactWarmActive.add(key)
   work.inFlight++
   this.exactWarmReserved.add(key)
   this.fetchTile(key,{owner:'routing',rank:()=>work.rank()+750000}).then(value=>{
    if(value?.png&&work.isCurrent()&&work===this.exactWarmQueue)work.readyPort?.postMessage(key)
   }).catch(()=>{}).finally(()=>{
    work.inFlight--
    this.exactWarmActive.delete(key)
    this.exactWarmReserved.delete(key)
    this.pumpExactWarm()
   })
  }
  if(!work.keys.length&&!work.inFlight&&work.readyPort){
   work.readyPort.postMessage(null)
   work.readyPort=null
  }
 }
 // Admit a few raw sources early while keeping download slots for demand.
 // The normal resolver still selects ancestors and the pool decodes them.
 warmRouteSources(z, tiles, rank, signal) {
  const admitted=[]
  if(signal?.aborted)return admitted
  for (const [x,y] of tiles) {
   if (this.warming.size>=MAX_ROUTE_WARM_DOWNLOADS) break
   const key=sourceKeyOf(z,x,y)
   if(this.graph.memory.has(key)||this.graph.pending.has(key)||this.warming.has(key))continue
   this.warming.add(key)
   admitted.push(key)
   this.fetchTile(key,{owner:'routing',rank:()=>rank()+1000000,signal}).catch(()=>{}).finally(()=>this.warming.delete(key))
  }
  return admitted
 }
 // Terminal hints expire and use the same queue and store as demand.
 // Give the current pass time to submit demand, then start a bounded number
 // only when the download queue is empty and several slots are free.
 warmTerminalSources(z,tiles,{rank=()=>0,isCurrent=()=>true,group}={},readyPort){
  if(!isCurrent()||!this.hasSlowRouteDelivery(group)){readyPort?.close();return}
  const now=performance.now()
  let outstanding=0
  const settle=readyPort ? key=>{
   if(key&&isCurrent())readyPort.postMessage(key)
   if(--outstanding===0)readyPort.close()
  } : undefined
  for(const [x,y] of tiles){
   if(this.terminalQueued.size>=TERMINAL_QUEUE_LIMIT)break
   const key=sourceKeyOf(z,x,y)
   if(this.graph.memory.has(key)||this.graph.pending.has(key)||this.terminalQueued.has(key))continue
   this.terminalQueued.set(key,{ready:now+TERMINAL_GRACE_MS,expires:now+TERMINAL_LIFETIME_MS,rank,isCurrent,settle})
   outstanding++
  }
  if(!outstanding)readyPort?.close()
  this.pumpTerminal()
 }
 pumpTerminal(){
  if(!this.terminalQueued.size)return
  const now=performance.now()
  const canStart=()=>!this.waiting.length&&this.terminalActive.size<MAX_TERMINAL_DOWNLOADS&&
   this.active+this.terminalActive.size<this.maxDownloads-TERMINAL_HEADROOM
  let nextWake=Infinity
  for(const [key,hint] of this.terminalQueued){
   if(hint.expires<=now||!hint.isCurrent()||this.graph.memory.has(key)||this.graph.pending.has(key)){
    this.terminalQueued.delete(key)
    hint.settle?.()
    continue
   }
   if(hint.ready>now||!canStart()){
    nextWake=Math.min(nextWake,hint.ready>now?hint.ready:hint.expires)
    continue
   }
   this.terminalQueued.delete(key)
   this.terminalActive.add(key)
   let ready
   this.fetchTile(key,{owner:'routing',rank:()=>hint.rank()+1000000})
    .then(value=>{if(value?.png)ready=key})
    .catch(()=>{}).finally(()=>{
     this.terminalActive.delete(key)
     hint.settle?.(ready)
     this.pumpTerminal()
    })
  }
  clearTimeout(this.terminalWake)
  this.terminalWake=Number.isFinite(nextWake)?setTimeout(()=>this.pumpTerminal(),Math.max(0,nextWake-now)):null
 }
 hasSlowRouteDelivery(group){
  const recent=this.routeDeliveries.get(group)
  if(!recent||recent.size<3)return false
  let slow=0
  for(const elapsed of recent.values())if(elapsed>=TERMINAL_SLOW_MS)slow++
  return slow>recent.size/2
 }
 rememberRouteDelivery(group,key,elapsed){
  if(!this.routeDeliveries.has(group)&&this.routeDeliveries.size>=16)
   this.routeDeliveries.delete(this.routeDeliveries.keys().next().value)
  const recent=this.routeDeliveries.get(group)??new Map()
  recent.delete(key)
  recent.set(key,elapsed)
  if(recent.size>TERMINAL_DELIVERY_SAMPLES)recent.delete(recent.keys().next().value)
  this.routeDeliveries.set(group,recent)
 }
 async routedSource(z,x,y,owner,{rank,group,isCurrent}={}){
  const result=await this.source(z,x,y,{owner,rank})
  if(owner==='routing'&&group!==undefined&&isCurrent?.()){
   const delivery=this.networkDeliveries.get(result.key)
   if(delivery&&performance.now()-delivery.end<=TERMINAL_NETWORK_MAX_AGE_MS)
    this.rememberRouteDelivery(group,result.key,delivery.elapsed)
  }
  return result
 }
 /** The source tile serving elevation tile z/x/y (x wraps, y clamps): its
  * own, or the nearest ancestor the server has: {png, key}. Options:
  * {owner, signal, rank}; the owner claims every tile on the way. */
 async source(z,x,y,options){
  for(let key=sourceKeyOf(z,x,y);key;key=sourceParent(key)){
   const {png}=await this.fetchTile(key,options)
   if(png)return {png,key}
  }
  throw Error('Elevation tile: no data')
 }
 // Offline downloads (src/offline/level-tile-store.js) index elevation tiles.
 keyOfUrl(url){return /tiles\.mapterhorn\.com\/(\d+\/\d+\/\d+)\.webp(?:$|\?)/.exec(url)?.[1]??null}
 coordsOf(key){return elevationTilesOf(key)}
}

let shared=null
const pools=new WeakSet()
/** The app's elevation level, answering pool jobs' 'elevation-tile'
 * requests (and recording their 'elevation-used' reports) on `pool`. Each
 * user sets its own retention policy (setPolicy); tiles stored without an
 * owner keep up to 1024. */
export function elevationTiles(pool){
 if(!shared){
  shared=new ElevationTiles({store:new IndexedDBStore({database:DATABASE,prefix:'mapterhorn',maximum:1024,batchReads:true})})
  // Terrarium tiles stored by earlier versions are no longer used.
  if(globalThis.indexedDB)new IndexedDBStore({database:DATABASE,prefix:'elevation'}).clear().catch(()=>{})
 }
 if(pool&&!pools.has(pool)){
  pools.add(pool)
  pool.provide('elevation-tile',({z,x,y,owner},ctx)=>shared.routedSource(z,x,y,owner,ctx))
  pool.provide('route-warm-raw',({z,tiles},{rank=()=>0}={})=>shared.warmRouteSources(z,tiles,rank))
  pool.provide('route-warm-plan',({keys,limit,phase,readyPort},context)=>shared.warmExactPlan(keys,limit,phase,context,readyPort))
  pool.provide('route-warm-terminal',({z,tiles,readyPort},ctx)=>shared.warmTerminalSources(z,tiles,ctx,readyPort))
  pool.provide('route-terminal-admissible',(_,{isCurrent=()=>true,group}={})=>
   isCurrent()&&shared.hasSlowRouteDelivery(group))
  pool.provide('route-stream-open',(key,ctx)=>shared.openRouteStream(key,ctx))
  pool.provide('route-stream-shallow-open',(key,ctx)=>shared.openRouteStream(key,ctx,true))
  pool.provide('route-stream-close',token=>shared.closeRouteStream(token))
  pool.provide('elevation-used',({key,owner})=>shared.touchTile(key,owner))
 }
 return shared
}
