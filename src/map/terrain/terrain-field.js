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
import {createSlopeGpu,slopeMask} from './slope-gpu.js?v=route-compulsory-cut-gpu-predication-helper-v1'
import {elevation as workerElevation} from './elevation.js?v=route-compulsory-cut-resample-aligned-release-v1'
import {IndexedDBStore,MemoryStore} from '../../tiles/stores.js?v=terrain-cache-reads-v1'

// Stored tiles are valid for this smoothing and encoding only.
export const TERRAIN_VERSION=`fps-${FEATURE_SMOOTHING.window}-${FEATURE_SMOOTHING.threshold}-${FEATURE_SMOOTHING.iterations}-${FEATURE_SMOOTHING.maxChange}/u16-1`
export const TERRAIN_DATABASE='frostmapper-terrain'
const MEMORY_TILES=32,STORED_TILES=256
const NEIGHBOURS=[-1,0,1].flatMap(dy=>[-1,0,1].map(dx=>[dx,dy]))

// ── Encoding: heights in steps of at least 5 cm above the tile's lowest
// point, slopes as angles in 1/65534 of 90°; 65535 = missing. 256 KB a tile.
const MISSING=65535,ANGLE_STEP=Math.PI/2/65534
const PARTIAL_VERSION=TERRAIN_VERSION+'/gpu-blocks-1'
const BLOCK_WORDS=2048
const MAX_MASKED_GROUPS=220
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

function eachSparsePixel(block,visit) {
 const x=(block%8)*32,y=(block>>3)*32
 for(let dy=0;dy<32;dy++)for(let dx=0;dx<32;dx++)visit((y+dy)*256+x+dx)
}

function maskedFieldPlan(centre,requested){
 const lows=new Float32Array(64).fill(Infinity),highs=new Float32Array(64).fill(-Infinity)
 for(let i=0;i<centre.length;i++){
  const h=centre[i]
  if(!Number.isFinite(h)||Math.abs(h)>32768)return null
  const b=(i>>13)*8+((i&255)>>5)
  if(h<lows[b])lows[b]=h
  if(h>highs[b])highs[b]=h
 }
 const rawLow=Math.min(...lows),rawHigh=Math.max(...highs),delta=FEATURE_SMOOTHING.maxChange
 const upperMin=Math.fround(rawLow+delta),lowerMax=Math.fround(rawHigh-delta)
 const fixed=(Math.fround(rawHigh+delta)-Math.fround(rawLow-delta))/65534<=.05
 const blocks=new Set(requested)
 for(let b=0;b<64;b++)if(Math.fround(lows[b]-delta)<=upperMin||
  (!fixed&&Math.fround(highs[b]+delta)>=lowerMax))blocks.add(b)
 const mask=slopeMask(blocks)
 if(mask.paddedCount>MAX_MASKED_GROUPS)return null
 return {blocks,mask,fixed}
}

function decodeMaskedField(raw,requested,plan,delta){
 let low=Infinity,high=-Infinity
 // GPU groups are packed. Iterate spatial rows in order so extrema that
 // tie, including differently signed zeros, follow the dense codec.
 const {offsets}=raw
 for(let y=0;y<256;y++){
  const groupRow=(y>>4)*16,rowOffset=(y&15)*16
  for(let x=0;x<16;x++){
   const group=offsets[groupRow+x]
   if(group<0)continue
   const start=group+rowOffset
   for(let i=start;i<start+16;i++){
    const h=raw.heights[i]
    if(h<low)low=h
    if(h>high)high=h
   }
  }
 }
 if(low===Infinity)return null
 const step=plan.fixed ? .05 : Math.max(.05,(high-low)/65534)
 const field={heights:new Float32Array(65536).fill(NaN),grades:new Float32Array(65536).fill(NaN),
  sparse:true,base:low,step,covered:new Set()}
 return writeMaskedBlocks(field,raw,requested,delta)
}

function writeMaskedBlocks(field,raw,requested,delta){
 const {heights,grades,base,step,covered}=field
 for(const b of requested){
  const codes=delta?new Uint16Array(BLOCK_WORDS):null
  let cursor=0
  eachSparsePixel(b,i=>{
   const group=raw.offsets[(i>>12)*16+((i&255)>>4)]
   if(group<0)throw Error('Missing output group in a masked terrain block')
   const p=group+((i>>8)&15)*16+(i&15)
   const h=raw.heights[p],g=raw.grades[p]
   const h16=h===h ? Math.round((h-base)/step)&65535 : MISSING
   const a16=g===g ? Math.round(Math.atan(g)/ANGLE_STEP)&65535 : MISSING
   if(codes){codes[cursor*2]=h16;codes[cursor*2+1]=a16;cursor++}
   heights[i]=h16===MISSING?NaN:base+h16*step
   grades[i]=a16===MISSING?NaN:Math.tan(a16*ANGLE_STEP)
  })
  if(codes)delta.set(b,codes)
 }
 for(const b of requested)covered.add(b)
 return field
}

// Each record identifies one verified, immutable input snapshot. A delta
// from a later GPU dispatch may extend only the record that seeded it.
function readPartialTerrain(record){
 if(record?.version!==PARTIAL_VERSION)return null
 const v=record.value
 if(!v||typeof v.token!=='string'||!Number.isFinite(v.base)||!Number.isFinite(v.step)||v.step<.05||
  !(v.blocks instanceof Uint8Array)||!v.blocks.length||v.blocks.length>64||
  !(v.codes instanceof Uint16Array)||v.codes.length!==v.blocks.length*BLOCK_WORDS)return null
 const covered=new Set(v.blocks)
 if(covered.size!==v.blocks.length||v.blocks.some(b=>b>=64))return null
 return v
}

function decodePartialTerrain(record,requested){
 const value=readPartialTerrain(record)
 if(!value)return null
 const covered=new Set(value.blocks)
 if([...requested].some(b=>!covered.has(b)))return null
 const {base,step,codes}=value
 const heights=new Float32Array(65536).fill(NaN),grades=new Float32Array(65536).fill(NaN)
 for(const [j,b] of value.blocks.entries()){
  let cursor=j*BLOCK_WORDS
  eachSparsePixel(b,i=>{
   const h=codes[cursor++],a=codes[cursor++]
   heights[i]=h===MISSING?NaN:base+h*step
   grades[i]=a===MISSING?NaN:Math.tan(a*ANGLE_STEP)
  })
 }
 return {base,step,heights,grades,covered,sparse:true}
}

function extendPartialTerrain(record,state,delta){
 const prior=record?readPartialTerrain(record):null
 if(record&&(!prior||prior.token!==state.token||!Object.is(prior.base,state.base)||!Object.is(prior.step,state.step)))return null
 if(!delta.size||[...delta.keys()].some(b=>b<0||b>=64||prior?.blocks.includes(b)))return null
 const blocks=Uint8Array.from([...(prior?.blocks??[]),...delta.keys()])
 const codes=new Uint16Array(blocks.length*BLOCK_WORDS)
 if(prior)codes.set(prior.codes)
 let cursor=prior?.codes.length??0
 for(const values of delta.values()){
  if(!(values instanceof Uint16Array)||values.length!==BLOCK_WORDS)return null
  codes.set(values,cursor)
  cursor+=BLOCK_WORDS
 }
 return {version:PARTIAL_VERSION,value:{...state,blocks,codes},bytes:codes.byteLength+blocks.byteLength+64}
}

async function savePatch(ctx,entry,delta){
 const {store,key,partialKey,state,owner}=entry.partial
 const lock=acquire('frostmapper-terrain/'+key)
 let release
 try{release=await ctx.wait(lock)}
 catch(error){lock.then(unlock=>unlock(),()=>{});throw error}
 try{
  const [dense,previous]=await ctx.wait(Promise.all([store.get(key),store.get(partialKey)]))
  if(dense?.version===TERRAIN_VERSION||!previous)return
  const record=extendPartialTerrain(previous,state,delta)
  if(record)await ctx.wait(store.put(partialKey,record,{owner}))
 }finally{release()}
}

export async function recoverMaskedBlocks(ctx,entry,field,blocks){
 if(!entry||!blocks?.size||[...blocks].some(b=>field.covered.has(b)))return false
 try{
  const mask=slopeMask(blocks)
  const raw=await ctx.wait(entry.engine.field(entry.padded,entry.z,entry.y,undefined,mask))
  const delta=entry.partial?new Map():null
  writeMaskedBlocks(field,raw,blocks,delta)
  if(delta){
   try{await savePatch(ctx,entry,delta)}catch(error){ctx.signal.throwIfAborted()}
  }
  return true
 }catch(error){
  ctx.signal.throwIfAborted()
  return false
 }
}

function assembleDenseTerrain(record){
 const value=readPartialTerrain(record)
 if(!value||value.blocks.length!==64)return null
 const heights=new Uint16Array(65536),angles=new Uint16Array(65536)
 for(const [index,block] of value.blocks.entries()){
  let cursor=index*BLOCK_WORDS
  eachSparsePixel(block,i=>{
   heights[i]=value.codes[cursor++]
   angles[i]=value.codes[cursor++]
  })
 }
 return {base:value.base,step:value.step,heights,angles}
}

// Retain the exact samples from earlier passes of this immutable input.
// Complete only its uncovered blocks, under the normal canonical tile lock.
export async function completeMaskedTerrain(ctx,entry,field){
 if(!entry?.partial||!field?.sparse)return false
 const blocks=new Set()
 for(let b=0;b<64;b++)if(!field.covered.has(b))blocks.add(b)
 if(!blocks.size)return false
 const mask=slopeMask(blocks)
 if(mask.paddedCount>MAX_MASKED_GROUPS)return false
 const {store,key,partialKey,state,owner}=entry.partial
 let release
 try{
  const lock=acquire('frostmapper-terrain/'+key)
  try{release=await ctx.wait(lock)}
  catch(error){lock.then(unlock=>unlock(),()=>{});throw error}
  if(memory.has(key))return false
  const [dense,previous]=await ctx.wait(Promise.all([store.get(key),store.get(partialKey)]))
  if(dense?.version===TERRAIN_VERSION)return false
  const old=readPartialTerrain(previous)
  if(!old||old.token!==state.token||!Object.is(old.base,field.base)||!Object.is(old.step,field.step)||
   old.blocks.length!==field.covered.size||old.blocks.some(b=>!field.covered.has(b)))return false
  const raw=await ctx.wait(entry.engine.field(entry.padded,entry.z,entry.y,undefined,mask))
  const additions=new Map()
  writeMaskedBlocks(field,raw,blocks,additions)
  const full=assembleDenseTerrain(extendPartialTerrain(previous,state,additions))
  if(!full)return false
  await ctx.wait(store.put(key,{version:TERRAIN_VERSION,value:full,bytes:4*65536},{owner}))
  try{await ctx.wait(store.delete(partialKey))}catch(error){ctx.signal.throwIfAborted()}
  field.sparse=false
  remember(key,field)
  return true
 }catch(error){
  ctx.signal.throwIfAborted()
  return false
 }finally{release?.()}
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
  return {kind:'gpu',get lost(){return gpu.lost},field:(padded,z,y,pause,mask)=>gpu.field(padded,z,y,mask)}
 },error=>{throw Object.assign(new Error(UNAVAILABLE+error.message),{name:'TerrainUnavailable'})})
 devices.set(key,starting)
 return starting
}

// ── Store and memory (per context).
let sharedStore=null
export function terrainStore(){
 sharedStore??=globalThis.indexedDB?new IndexedDBStore({database:TERRAIN_DATABASE,prefix:'smoothed',maximum:STORED_TILES,batchReads:true}):new MemoryStore({maximum:STORED_TILES})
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
export async function smoothedField(z,x,y,{ctx,owner,device='auto',context='worker',allowSoftware=false,elevation=workerElevation,store=terrainStore(),computeCPU,warmRaw,gpuBlocks,gpuRecovery,partialKeys}={}){
 const n=2**z
 x=((x%n)+n)%n
 if(context==='page'&&ctx?.request)return ctx.request('terrain-field',{z,x,y,owner,device,allowSoftware})
 const key=`${z}/${x}/${y}`,wait=ctx?.wait??(promise=>promise)
 if(memory.has(key)){store.touch?.(key,owner);return remember(key,memory.get(key))}
 const decodeStored=record=>{
  if(record?.version!==TERRAIN_VERSION)return null
  store.touch?.(key,owner)
  return remember(key,decodeField(record.value))
 }
 const fromStore=async()=>decodeStored(await wait(store.get(key)))
 const stored=await fromStore()
 if(stored)return stored
 const lock=acquire(`frostmapper-terrain/${key}`)
 let release
 try{release=await wait(lock)}catch(error){lock.then(release=>release(),()=>{});throw error}
 try{
  const partialKey='route-partial/'+key
  const partialAllowed=partialKeys&&device!=='cpu'&&gpuBlocks?.size&&gpuBlocks.size<48
  // Recheck the canonical record under its lock. The optional partial
  // record can share the same read transaction and snapshot.
  let records
  if(partialAllowed&&store.readRecords){
   try{records=await wait(store.readRecords([key,partialKey]))}
   catch(error){ctx?.signal?.throwIfAborted()}
  }
  const done=records?decodeStored(records[0]):await fromStore()
  if(done)return done
  if(partialAllowed){
   try{
    const previous=records?records[1]:await wait(store.get(partialKey))
    if(previous)partialKeys.add(key)
    const reused=decodePartialTerrain(previous,gpuBlocks)
    if(reused){
     store.touch?.(partialKey,owner)
     return reused
    }
   }catch(error){ctx?.signal?.throwIfAborted()}
  }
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
  if(engine.kind==='gpu'&&gpuBlocks?.size&&gpuBlocks.size<48){
   const plan=maskedFieldPlan(centre,gpuBlocks)
   if(plan){
    try{
     const raw=await wait(engine.field(padded,z,y,undefined,plan.mask))
     const delta=partialAllowed?new Map():null
     const partial=decodeMaskedField(raw,gpuBlocks,plan,delta)
     if(partial){
      let persisted
      if(delta&&globalThis.crypto?.randomUUID){
       const state={token:crypto.randomUUID(),base:partial.base,step:partial.step}
       const record=extendPartialTerrain(null,state,delta)
       if(record)try{
        await wait(store.put(partialKey,record,{owner}))
        partialKeys.add(key)
        persisted={store,key,partialKey,state,owner}
       }catch(error){ctx?.signal?.throwIfAborted()}
      }
      if(gpuRecovery){
       // Keep at most 8 MiB of the original, already validated padded data.
       const limit=Math.floor(8*1024*1024/padded.byteLength)
       gpuRecovery.set(partial,{padded,engine,z,y,partial:persisted})
       while(gpuRecovery.size>limit)gpuRecovery.delete(gpuRecovery.keys().next().value)
      }
      return partial
     }
    }catch(error){ctx?.signal?.throwIfAborted()}
   }
  }
  const field=engine.kind==='cpu'
  ? await computeCPU?.(padded,z,y) ?? await engine.field(padded,z,y,ctx?.yield)
  : await wait(engine.field(padded,z,y,ctx?.yield))
  await pause()
  const encoded=encodeField(field)
  await wait(store.put(key,{version:TERRAIN_VERSION,value:encoded,bytes:4*65536},{owner}))
  if(partialKeys?.delete(key)){
   try{await wait(store.delete(partialKey))}catch(error){ctx?.signal?.throwIfAborted()}
  }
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
