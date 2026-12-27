// Smoothed terrain, shared by the steepness layer and route planning: per
// elevation tile its smoothed heights and their slope (slope.js slopeField),
// computed once and kept in IndexedDB, which pool workers and the page can
// all read. Two independent choices decide how a missing tile is computed:
//
// - device: 'gpu' (slope-gpu.js), 'cpu' (slope.js), or 'auto': the GPU where
//   this context has a hardware WebGPU adapter, else the CPU. A tile the GPU
//   cannot do (missing heights, a lost device) is done on the CPU.
// - context: 'worker' (where the asking job runs) or 'page' (the job asks
//   the page, terrainFields() below). A worker without WebGPU stays a worker:
//   'auto' then means the CPU there, never a silent move to the page.
//
// smoothedField(z, x, y, {ctx, owner, device, context}) → {heights, grades}
// (Float32Arrays, 256²; grades as rise over run): from memory (per context),
// else from the store, else computed under a Web Lock per tile (so two
// workers wanting the same tile compute it once) and stored. Values are
// always the stored (16-bit) ones, so a tile reads the same however it was
// obtained. A neighbour tile that cannot be loaded repeats the tile's edge.
import {summarizeRoutingTile} from './routing-summary.js?v=routing-bounds-v1'
import {FEATURE_SMOOTHING} from './smoothing.js?v=feature-smoothing-v1'
import {SLOPE_HALO,padHeights,slopeField} from './slope.js?v=feature-smoothing-v1'
import {createSlopeGpu} from './slope-gpu.js?v=terrain-field-v1'
import {elevation as workerElevation} from './elevation.js?v=dedup-tags-v1'
import {IndexedDBStore,MemoryStore} from '../../tiles/stores.js?v=tile-owners-v2'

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
const cpuDevice={kind:'cpu',field:async(padded,z,y)=>slopeField(padded,z,y)}
/** {kind, field(padded, z, tileY) → Promise<{heights, grades}>} for `kind`. */
export function terrainDevice(kind='auto',{allowSoftware=false}={}){
 if(kind==='cpu')return Promise.resolve(cpuDevice)
 const key=`${kind}${allowSoftware?'+software':''}`
 const cached=devices.get(key)
 if(cached)return cached.then(device=>device.lost?(devices.delete(key),terrainDevice(kind,{allowSoftware})):device)
 const starting=createSlopeGpu({allowFallbackAdapter:allowSoftware}).then(gpu=>{
  const device={kind:'gpu',get lost(){return gpu.lost},field:(padded,z,y)=>gpu.field(padded,z,y).catch(()=>cpuDevice.field(padded,z,y))}
  return device
 },error=>{if(kind==='gpu')console.warn('Smoothed terrain on the CPU:',error.message);return cpuDevice})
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
const locked=(name,work)=>globalThis.navigator?.locks?navigator.locks.request(name,work):work()

/** The smoothed terrain of elevation tile z/x/y (see above). `ctx`: the
 * asking pool job's (waits release its worker; 'page' context goes through
 * it); `elevation(z, x, y, ctx, owner)` loads heights (default: this
 * worker's loader); `store` defaults to the shared IndexedDB one. */
export async function smoothedField(z,x,y,{ctx,owner,device='auto',context='worker',allowSoftware=false,routing=false,elevation=workerElevation,store=terrainStore()}={}){
 const n=2**z
 x=((x%n)+n)%n
 if(context==='page'&&ctx?.request)return ctx.request('terrain-field',{z,x,y,owner,device,allowSoftware,routing})
 const key=`${z}/${x}/${y}`,wait=ctx?.wait??(promise=>promise)
 const cached=memory.get(key)
 if(cached&&(!routing||cached.routingBounds)){store.touch?.(key,owner);return remember(key,cached)}
 const fromStore=async(upgrade=false)=>{
  const record=await wait(store.get(key))
  if(record?.version!==TERRAIN_VERSION)return null
  let bounds=record.value.routingBounds
  if(routing&&!bounds&&!upgrade)return null
  const field=decodeField(record.value)
  if(routing&&!bounds){
   bounds=summarizeRoutingTile(field)
   try{
    await wait(store.put(key,{version:TERRAIN_VERSION,value:{...record.value,routingBounds:bounds},bytes:4*65536+bounds.byteLength},{owner}))
   }catch(error){
    if(error?.name==='AbortError')throw error
    // A cache write failure should not make an existing DEM tile unusable.
    store.touch?.(key,owner)
   }
  }else store.touch?.(key,owner)
  if(bounds)field.routingBounds=bounds
  return remember(key,field)
 }
 const stored=await fromStore()
 if(stored)return stored
 return wait(locked(`frostmapper-terrain/${key}`,async()=>{
  // Another worker may have stored it while this one waited.
  const done=await fromStore(true)
  if(done)return done
  const neighbour=(dx,dy)=>y+dy<0||y+dy>=n?null
   :elevation(z,x+dx,y+dy,ctx,owner).catch(error=>{if(error?.name==='AbortError')throw error;return null})
  const centre=await elevation(z,x,y,ctx,owner)
  const tiles=await Promise.all(NEIGHBOURS.map(([dx,dy])=>dx||dy?neighbour(dx,dy):centre))
  const engine=await wait(terrainDevice(device,{allowSoftware}))
  const encoded=encodeField(await wait(engine.field(padHeights(tiles,SLOPE_HALO),z,y)))
  const field=decodeField(encoded)
  if(routing)encoded.routingBounds=field.routingBounds=summarizeRoutingTile(field)
  await wait(store.put(key,{version:TERRAIN_VERSION,value:encoded,bytes:4*65536+(encoded.routingBounds?.byteLength??0)},{owner}))
  return remember(key,field)
 }))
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
  pool.provide('terrain-field',({z,x,y,owner,device,allowSoftware,routing})=>smoothedField(z,x,y,{owner,device,allowSoftware,routing,elevation}))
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
