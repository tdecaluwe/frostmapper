// Collection of snow winters (main thread): which chunk-winter to collect
// next, as background pool jobs (collect-job.js), into the winter level
// (levels.js).
//
// - Chunks are those seen in the viewport; each is ranked by its missing
//   winters and its distance from the view, as the snow worker ranked them.
// - Each chunk's winters are collected in the same shuffled order, so a
//   chunk is evenly sampled early and neighbours have the same winters.
// - Downloads are paced across tabs (rate-limit.js). A failed winter stays
//   missing and collection pauses for a while.
// - resume() cancels jobs whose downloads have stalled (e.g. after the tab
//   slept) and collects their winters again.
// - Tabs announce stored winters to each other (BroadcastChannel), so each
//   draws them at once and doesn't collect them again.
import {workerPool} from '../../workers/pool.js?v=worker-pool-v1'
import {chunksForExtent,CHUNK_METRES} from './chunk-grid.js?v=snow-serial-v6'
import {SNOW_EXTENT} from './grid.js?v=snow-serial-v6'
import {SnowRateLimit} from './rate-limit.js?v=snow-levels-v1'

const COLLECT_JOB=new URL('./collect-job.js?v=snow-levels-v1',import.meta.url).href
const PAUSE_MS=30000,STALL_MS=15000,CHANNEL='frostmapper-snow-winters'

/** The winters of a window [first, first+count) in collection order. */
export function winterOrder(first,count){
 const order=Array.from({length:count},(_,i)=>i)
 let seed=first
 for(let i=count-1;i>0;i--){
  seed=(Math.imul(seed,1664525)+1013904223)>>>0
  const j=Math.floor(seed/2**32*(i+1))
  ;[order[i],order[j]]=[order[j],order[i]]
 }
 return order.map(i=>first+i)
}

export class SnowCollection{
 constructor({levels,window=20,lastEndYear,pool=workerPool(),rate=new SnowRateLimit(),concurrency=2,job=COLLECT_JOB,onStatus=()=>{},now=Date.now,
  channel=globalThis.BroadcastChannel?new BroadcastChannel(CHANNEL):null}){
  Object.assign(this,{levels,window,lastEndYear,pool,rate,concurrency,job,onStatus,now,channel})
  this.order=winterOrder(lastEndYear-window+1,window)
  this.chunks=new Map();this.jobs=new Map();this.extent=null;this.distances=null
  this.pausedUntil=0;this.error=null;this.timer=null;this.disposed=false
  pool.provide('snow-slot',()=>rate.slot())
  pool.provide('snow-download',outcome=>rate.record(outcome))
  pool.provide('snow-progress',({cx,cy,year})=>{const job=this.jobs.get(`${cx}/${cy}/${year}`);if(job)job.activity=this.now()})
  // Another tab may have collected the winter: then it is in the store.
  pool.provide('snow-winter-stored',async({cx,cy,year})=>{
   const stored=Boolean(await levels.years.graph.store?.get(`${cx}/${cy}/${year}`))
   if(stored)await this.stored(cx,cy,year)
   return stored
  })
  if(channel)channel.onmessage=({data})=>{if(Number.isInteger(data?.cx)&&Number.isInteger(data?.cy)&&Number.isInteger(data?.year))this.stored(data.cx,data.cy,data.year).catch(error=>this.report(error))}
 }
 // A winter another tab stored: drawn from the store, not collected here.
 async stored(cx,cy,year){
  await this.levels.years.noteStored(cx,cy,year)
  const chunk=this.chunks.get(`${cx}/${cy}`)
  if(chunk?.missing)chunk.missing=chunk.missing.filter(missing=>missing!==year)
  this.status()
 }
 /** The view (in the snow grid's coordinates) and optional per-chunk
  * distances in view sigmas (squared), as the layer computes them. */
 setViewport(extent,distances=null){
  this.extent=extent?.every(Number.isFinite)&&extent[0]<extent[2]&&extent[1]<extent[3]?[...extent]:null
  this.distances=distances
  for(const {cx,cy,key} of chunksForExtent(this.extent))if(!this.chunks.has(key)){
   const chunk={cx,cy,key,missing:null,reserved:false}
   this.chunks.set(key,chunk)
   this.levels.years.availableYears(cx,cy).then(years=>{
    const have=new Set(years);chunk.missing=this.order.filter(year=>!have.has(year));this.pump()
   },error=>{this.chunks.delete(key);this.report(error)})
  }
  this.pump()
 }
 distance({cx,cy,key}){
  const known=this.distances?.[key]
  if(Number.isFinite(known))return known
  if(!this.extent)return 0
  const [left,bottom,right,top]=this.extent,sigma=Math.min(right-left,top-bottom)/2
  const x=SNOW_EXTENT[0]+(cx+.5)*CHUNK_METRES,y=SNOW_EXTENT[3]-(cy+.5)*CHUNK_METRES
  return (Math.hypot(x-(left+right)/2,y-(bottom+top)/2)/sigma)**2
 }
 // The chunk to collect next: most winters missing, nearest the view (log
 // scores keep the order where Gaussian weights would underflow).
 next(){
  let best=null,score=-Infinity
  for(const chunk of this.chunks.values()){
   if(chunk.reserved||!chunk.missing?.length)continue
   const value=Math.log(chunk.missing.length)-this.distance(chunk)/2
   if(value>score){best=chunk;score=value}
  }
  return best
 }
 pump(){
  if(this.disposed)return
  const wait=this.pausedUntil-this.now()
  if(wait>0){this.later(wait);this.status();return}
  while(this.jobs.size<this.concurrency){
   const chunk=this.next();if(!chunk)break
   this.start(chunk,chunk.missing[0])
  }
  this.status()
 }
 later(ms){if(!this.timer)this.timer=setTimeout(()=>{this.timer=null;this.pump()},ms)}
 start(chunk,year){
  const key=`${chunk.cx}/${chunk.cy}/${year}`
  chunk.reserved=true
  const submitted=this.pool.submit({module:this.job,payload:{cx:chunk.cx,cy:chunk.cy,year},priority:'background'})
  const job={chunk,year,submitted,activity:this.now()}
  this.jobs.set(key,job)
  submitted.promise.then(async result=>{
   if(result?.error){
    this.error=result.error;this.pausedUntil=this.now()+Math.max(PAUSE_MS,this.rate.cooldown())
    return
   }
   if(!result?.stored){
    await this.levels.years.putWinter(chunk.cx,chunk.cy,year,result)
    this.channel?.postMessage({cx:chunk.cx,cy:chunk.cy,year})
   }
   chunk.missing=chunk.missing.filter(missing=>missing!==year);this.error=null
  },error=>{
   // Cancelled (stalled, or disposed): the winter stays missing.
   if(error?.name!=='AbortError'){this.error=error.message||String(error);this.pausedUntil=this.now()+PAUSE_MS}
  }).finally(()=>{
   this.jobs.delete(key);chunk.reserved=false;this.pump()
  })
 }
 /** After the tab returns (or comes online): retry now, and collect again
  * the winters whose downloads stalled (all in flight with force). */
 resume({force=false}={}){
  this.pausedUntil=0;clearTimeout(this.timer);this.timer=null
  let interrupted=0
  for(const job of this.jobs.values())if(force||this.now()-job.activity>=STALL_MS){job.submitted.cancel();interrupted++}
  this.pump()
  return interrupted
 }
 report(error){this.error=error?.message||String(error);this.status()}
 /** {winters, collected, active, paused, error}: over the chunks seen. */
 status(){
  let winters=0,missing=0
  for(const chunk of this.chunks.values())if(chunk.missing){winters+=this.window;missing+=chunk.missing.length}
  const status={winters,collected:winters-missing,active:this.jobs.size,paused:this.pausedUntil>this.now(),error:this.error}
  this.onStatus(status)
  return status
 }
 dispose(){
  this.disposed=true;clearTimeout(this.timer);this.channel?.close()
  for(const job of this.jobs.values())job.submitted.cancel()
 }
}
