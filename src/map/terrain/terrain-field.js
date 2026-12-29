// Smoothed terrain, shared by the steepness layer and route planning: per
// elevation tile its smoothed heights and their slope (slope.js slopeField),
// computed once and kept in IndexedDB, which pool workers and the page can
// all read. Two independent choices decide how a missing tile is computed:
//
// - device: 'gpu' or 'auto' (the same: slope-gpu.js, a hardware WebGPU
//   adapter), or 'cpu' (slope.js), only when asked for explicitly (tests,
//   ?terrainDevice=cpu): JavaScript cannot smooth tiles fast enough for the
//   map. Without a hardware adapter smoothedField fails with
//   TerrainUnavailable (isTerrainUnavailable), and the steepness layer
//   shows it as failed; a tile the GPU cannot do (missing heights, a lost
//   device) fails on its own.
// - context: 'worker' (where the asking job runs) or 'page' (the job asks
//   the page, terrainFields() below). A worker without WebGPU stays a worker,
//   never a silent move to the page.
//
// smoothedField(z, x, y, {ctx, owner, device, context}) → {heights, grades}
// (Float32Arrays, 256²; grades as rise over run): from memory (per context),
// else from the store, else computed under a Web Lock per tile (so two
// workers wanting the same tile compute it once) and stored. Values are
// always the stored (16-bit) ones, so a tile reads the same however it was
// obtained. A neighbour tile that cannot be loaded repeats the tile's edge.
import {FEATURE_SMOOTHING} from './smoothing.js?v=route-normal-rolling64default-v1'
import {SLOPE_HALO,padHeights,slopeFieldSteps} from './slope.js?v=route-normal-rolling64default-v1'
import {createSlopeGpu} from './slope-gpu.js?v=route-normal-rolling64default-v1'
import {elevation as workerElevation} from './elevation.js?v=route-compulsory-cut-compact-prefix-main-v1'
import {IndexedDBStore,MemoryStore} from '../../tiles/stores.js?v=terrain-cache-reads-v1'

// Stored tiles are valid for this smoothing and encoding only.
export const TERRAIN_VERSION=`fps-${FEATURE_SMOOTHING.window}-${FEATURE_SMOOTHING.threshold}-${FEATURE_SMOOTHING.iterations}-${FEATURE_SMOOTHING.maxChange}/u16-1`
export const TERRAIN_DATABASE='frostmapper-terrain'
const MEMORY_TILES=32,STORED_TILES=256
const NEIGHBOURS=[-1,0,1].flatMap(dy=>[-1,0,1].map(dx=>[dx,dy]))

// ── Encoding: heights in steps of at least 5 cm above the tile's lowest
// point, slopes as angles in 1/65534 of 90°; 65535 = missing. 256 KB a tile.
const MISSING=65535,ANGLE_STEP=Math.PI/2/65534
export function encodeField({heights,grades}){
 let low=Infinity,high=-Infinity
 for(const h of heights)if(h===h){if(h<low)low=h;if(h>high)high=h}
 if(low===Infinity)low=high=0
 const step=Math.max(0.05,(high-low)/65534),h16=new Uint16Array(65536),a16=new Uint16Array(65536)
 for(let i=0;i<65536;i++){
  const h=heights[i],g=grades[i]
  h16[i]=h===h?Math.round((h-low)/step):MISSING
  a16[i]=g===g?Math.round(Math.atan(g)/ANGLE_STEP):MISSING
 }
 return {base:low,step,heights:h16,angles:a16}
}
export function decodeField({base,step,heights,angles}){
 const h=new Float32Array(65536),g=new Float32Array(65536)
 for(let i=0;i<65536;i++){
  h[i]=heights[i]===MISSING?NaN:base+heights[i]*step
  g[i]=angles[i]===MISSING?NaN:Math.tan(angles[i]*ANGLE_STEP)
 }
 return {heights:h,grades:g}
}

// ── Device: one per context (this worker, or the page).
const devices=new Map()
// Only when asked for (see above). It computes in chunks; `pause` (a job's
// ctx.yield) between them ends the job's step.
const cpuDevice={kind:'cpu',field:async(padded,z,y,pause)=>{
 const steps=slopeFieldSteps(padded,z,y)
 for(;;){const {done,value}=steps.next();if(done)return value;if(pause)await pause()}
}}
/** {kind, field(padded, z, tileY) → Promise<{heights, grades}>} for `kind`. */
const UNAVAILABLE='WebGPU unavailable: '
/** Whether `error` says this context cannot smooth terrain at all (no
 * hardware WebGPU), also as the message of an error passed on from a worker or the page. */
export const isTerrainUnavailable=error=>error?.name==='TerrainUnavailable'||String(error?.message??'').startsWith(UNAVAILABLE)
export function terrainDevice(kind='auto',{allowSoftware=false}={}){
 if(kind==='cpu')return Promise.resolve(cpuDevice)
 const key=`${kind}${allowSoftware?'+software':''}`
 const cached=devices.get(key)
 if(cached)return cached.then(device=>device.lost?(devices.delete(key),terrainDevice(kind,{allowSoftware})):device)
 const starting=createSlopeGpu({allowFallbackAdapter:allowSoftware}).then(gpu=>{
  return {kind:'gpu',get lost(){return gpu.lost},field:(padded,z,y)=>gpu.field(padded,z,y)}
 },error=>{throw Object.assign(new Error(UNAVAILABLE+error.message),{name:'TerrainUnavailable'})})
 devices.set(key,starting)
 return starting
}

// ── Store and memory (per context).
let sharedStore=null
export function terrainStore(){
 sharedStore??=globalThis.indexedDB?new IndexedDBStore({database:TERRAIN_DATABASE,prefix:'smoothed',maximum:STORED_TILES}):new MemoryStore({maximum:STORED_TILES})
 return sharedStore
}
const memory=new Map()
function remember(key,field){
 memory.delete(key);memory.set(key,field)
 if(memory.size>MEMORY_TILES)memory.delete(memory.keys().next().value)
 return field
}
// A Web Lock, held until release() (the promise's value). Acquiring it is
// the wait; the work done holding it runs in the job's own steps.
const acquire=name=>globalThis.navigator?.locks
 ?new Promise((granted,failed)=>navigator.locks.request(name,()=>new Promise(release=>granted(release))).catch(failed))
 :Promise.resolve(()=>{})

/** The smoothed terrain of elevation tile z/x/y (see above). `ctx`: the
 * asking pool job's (waits release its worker; 'page' context goes through
 * it); `elevation(z, x, y, ctx, owner)` loads heights (default: this
 * worker's loader); `store` defaults to the shared IndexedDB one. */
export async function smoothedField(z,x,y,{ctx,owner,device='auto',context='worker',allowSoftware=false,elevation=workerElevation,store=terrainStore(),computeCPU,warmRaw}={}){
 const n=2**z
 x=((x%n)+n)%n
 if(context==='page'&&ctx?.request)return ctx.request('terrain-field',{z,x,y,owner,device,allowSoftware})
 const key=`${z}/${x}/${y}`,wait=ctx?.wait??(promise=>promise)
 if(memory.has(key)){store.touch?.(key,owner);return remember(key,memory.get(key))}
 const fromStore=async()=>{
  const record=await wait(store.get(key))
  if(record?.version!==TERRAIN_VERSION)return null
  store.touch?.(key,owner)
  return remember(key,decodeField(record.value))
 }
 const stored=await fromStore()
 if(stored)return stored
 const lock=acquire(`frostmapper-terrain/${key}`)
 let release
 try{release=await wait(lock)}catch(error){lock.then(release=>release(),()=>{});throw error}
 try{
  // Another worker may have stored it while this one waited.
  const done=await fromStore()
  if(done)return done
  if(device==='cpu'&&warmRaw)
   warmRaw(z,[[x,y],...NEIGHBOURS.filter(([dx,dy])=>(dx||dy)&&y+dy>=0&&y+dy<n).map(([dx,dy])=>[x+dx,y+dy])])
  const neighbour=(dx,dy)=>y+dy<0||y+dy>=n?null
   :elevation(z,x+dx,y+dy,ctx,owner).catch(error=>{if(error?.name==='AbortError')throw error;return null})
  const centre=await elevation(z,x,y,ctx,owner)
  const tiles=await Promise.all(NEIGHBOURS.map(([dx,dy])=>dx||dy?neighbour(dx,dy):centre))
  const engine=await wait(terrainDevice(device,{allowSoftware}))
  // The CPU's chunks are this job's steps; the GPU's work is a wait. In a
  // pool job, encoding and decoding are steps of their own (ctx.yield).
  const pause=ctx?.yield??(async()=>{})
  await pause()
  const padded=padHeights(tiles,SLOPE_HALO)
  const field=engine.kind==='cpu'
  ? await computeCPU?.(padded,z,y) ?? await engine.field(padded,z,y,ctx?.yield)
  : await wait(engine.field(padded,z,y,ctx?.yield))
  await pause()
  const encoded=encodeField(field)
  await wait(store.put(key,{version:TERRAIN_VERSION,value:encoded,bytes:4*65536},{owner}))
  return remember(key,decodeField(encoded))
 }finally{release()}
}

// ── Page side: the 'terrain-field' request ('page' context) and the level
// the storage overview counts (it reaches the elevation level).
const pools=new WeakSet()
let level=null
/** Answers pool jobs' 'terrain-field' requests on `pool`, with heights from
 * `elevation` (a page loader over the elevation level); returns the level
 * for storageLevels / registerStorageOwner. */
export function terrainFields(pool,{elevationLevel,elevation}){
 if(pool&&!pools.has(pool)){
  pools.add(pool)
  pool.provide('terrain-field',({z,x,y,owner,device,allowSoftware})=>smoothedField(z,x,y,{owner,device,allowSoftware,elevation}))
 }
 const store=terrainStore()
 level??={
  graph:{name:'smoothed terrain',store,inputLevels:[elevationLevel]},
  storageUsage:()=>store.usage(),
  clearOwner:owner=>store.clearOwner(owner),
  setPolicy:(owner,policy)=>store.setPolicy(owner,policy),
 }
 return level
}
