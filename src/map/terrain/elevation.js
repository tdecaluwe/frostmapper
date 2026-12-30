import {terrariumElevation} from './slope.js?v=route-normal-rolling64default-v1'

// Elevation comes from Mapterhorn (https://mapterhorn.com): Terrarium-encoded,
// lossless 512×512 WebP tiles. National bare-earth lidar models (Finland 2 m,
// Sweden, Norway and much of Europe 1 m) sit on a Copernicus GLO-30 base. Where
// a finer tile does not exist (the national data ends, or open sea) the
// server answers 404 and the parent tile is used instead.
//
// Terrain code works on a grid of 256×256 elevation tiles ("elevation tiles"
// below), as before: elevation tile z/x/y is one quarter of source tile
// z-1/(x>>1)/(y>>1) at full resolution (z0 is the source z0 halved). Where only
// a coarser source tile exists, its heights are interpolated bilinearly
// between cell centres.
export const ELEVATION_SIZE=256
export const ELEVATION_ATTRIBUTION='Elevation: <a href="https://mapterhorn.com/attribution">© Mapterhorn</a> (Copernicus GLO-30, national terrain models)'
export const sourceUrl=key=>`https://tiles.mapterhorn.com/${key}.webp`
const normal=(z,x,y)=>{const n=2**z;return [z,((x%n)+n)%n,Math.max(0,Math.min(n-1,y))]}
/** The source tile key holding elevation tile z/x/y (x wraps, y clamps). */
export function sourceKeyOf(z,x,y){[z,x,y]=normal(z,x,y);return z?`${z-1}/${x>>1}/${y>>1}`:'0/0/0'}
/** The next coarser source tile, or null at z0. */
export function sourceParent(key){const [z,x,y]=key.split('/').map(Number);return z?`${z-1}/${x>>1}/${y>>1}`:null}
/** The elevation tiles a source tile serves at full resolution. */
export function elevationTilesOf(key){
 const [z,x,y]=key.split('/').map(Number)
 const quarters=[[0,0],[1,0],[0,1],[1,1]].map(([i,j])=>[z+1,2*x+i,2*y+j])
 return z?quarters:[[0,0,0],...quarters]
}

/** Downloads source tile `key`: its bytes, or null where the server has none (404). */
export async function fetchSourceTile(key,{fetchImpl=(...args)=>fetch(...args),signal}={}){
 const response=await fetchImpl(sourceUrl(key),{signal:AbortSignal.any([signal,AbortSignal.timeout(15000)].filter(Boolean))})
 if(response.status===404)return null
 if(!response.ok)throw Error(`Elevation tile: HTTP ${response.status}`)
 return response.arrayBuffer()
}
// Without a shared level: download directly, walking up past missing tiles.
async function fetchSourceDirect(z,x,y){
 for(let key=sourceKeyOf(z,x,y);key;key=sourceParent(key)){
  const png=await fetchSourceTile(key)
  if(png)return {png,key}
 }
 throw Error('Elevation tile: no data')
}

/** Heights of a Terrarium-encoded tile (Blob or bytes, any square size).
 * `wait`: a pool job's ctx.wait, for the image decoding. */
export async function decodeTerrarium(png,{wait=promise=>promise}={}){
 const bitmap=await wait(createImageBitmap(png instanceof Blob?png:new Blob([png]),{colorSpaceConversion:'none',premultiplyAlpha:'none'}))
 try{
  const size=bitmap.width
  if(bitmap.height!==size)throw Error('Unexpected elevation tile dimensions')
  const context=new OffscreenCanvas(size,size).getContext('2d',{willReadFrequently:true})
  context.drawImage(bitmap,0,0)
  const rgba=context.getImageData(0,0,size,size).data,heights=new Float32Array(size*size)
  for(let i=0;i<heights.length;i++)heights[i]=rgba[i*4+3]?terrariumElevation(rgba[i*4],rgba[i*4+1],rgba[i*4+2]):NaN
  return {heights,size}
 }finally{bitmap.close()}
}

// Sample positions along one axis: elevation pixel i of tile `index` at zoom
// z lies at source pixel (index·256 + i + ½)·f − offset − ½, f source pixels
// per elevation pixel. f = 1 copies, f = 2 (z0) averages 2×2, f < 1 interpolates.
function axis(index,f,offset,size){
 const low=new Int32Array(ELEVATION_SIZE),high=new Int32Array(ELEVATION_SIZE),weight=new Float32Array(ELEVATION_SIZE)
 for(let i=0;i<ELEVATION_SIZE;i++){
  const u=Math.max(0,Math.min(size-1,(index*ELEVATION_SIZE+i+.5)*f-offset-.5)),l=Math.min(size-2,Math.floor(u))
  low[i]=l;high[i]=l+1;weight[i]=u-l
 }
 return {low,high,weight}
}
/** Heights of elevation tile z/x/y from the decoded source tile `key`
 * (the tile's own source tile or one of its ancestors). */
export function elevationFromSource({heights,size,opaqueSource},key,z,x,y){
 const [sz,sx,sy]=key.split('/').map(Number),f=size*2**sz/(ELEVATION_SIZE*2**z)
 const available=Math.floor(heights.length/size)
 if(size===512&&z>=1&&z<=30&&sz===z-1&&Number.isInteger(x)&&Number.isInteger(y)&&
    x>=0&&x<2**z&&y>=0&&y<2**z&&(x>>1)===sx&&(y>>1)===sy&&
    heights instanceof Float32Array&&opaqueSource===true){
  // An aligned pixel is reproduced exactly when the four Terrarium
  // corners are present. The old interpolation still reads the next row.
  const top=(y&1)*ELEVATION_SIZE,left=(x&1)*ELEVATION_SIZE
  const output=new Float32Array(ELEVATION_SIZE**2)
  const end=Math.max(top,Math.min(top+ELEVATION_SIZE,available-(available<size?1:0)))
  for(let row=top;row<end;row++){
   const start=row*size+left
   output.set(heights.subarray(start,start+ELEVATION_SIZE),(row-top)*ELEVATION_SIZE)
  }
  output.fill(NaN,(end-top)*ELEVATION_SIZE)
  return output
 }
 const cols=axis(x,f,sx*size,size),rows=axis(y,f,sy*size,size),out=new Float32Array(ELEVATION_SIZE**2)
 let j=0
 for(;j<ELEVATION_SIZE&&rows.high[j]<available;j++){
  const top=rows.low[j]*size,bottom=rows.high[j]*size,v=rows.weight[j]
  for(let i=0;i<ELEVATION_SIZE;i++){
   const l=cols.low[i],h=cols.high[i],u=cols.weight[i]
   const a=heights[top+l]+(heights[top+h]-heights[top+l])*u
   const b=heights[bottom+l]+(heights[bottom+h]-heights[bottom+l])*u
   out[j*ELEVATION_SIZE+i]=a+(b-a)*v
  }
 }
 if(j<ELEVATION_SIZE)out.fill(NaN,j*ELEVATION_SIZE)
 return out
}

/** elevation(z, x, y, ctx, owner) → heights of 256×256 elevation tile z/x/y,
 * cached (most recent `cacheSize`; decoded source tiles, most recent
 * `sourceCacheSize`), with at most `maxConcurrent` loads at once.
 *
 * In a pool job pass its ctx: the source tile then comes from the page's
 * shared elevation level (elevation-level.js, request 'elevation-tile'), and
 * the job waits with ctx.wait, which releases the worker meanwhile. Elsewhere
 * (or with a plain `wait` function) it comes from `fetchSource(z,x,y,owner)`
 * → {png, key} if given (e.g. the level itself, on the page), or is fetched
 * directly. A load is shared and belongs to no single caller, so one
 * caller's cancellation never fails another waiting for the same tile.
 * Only the loading is shared: decoding and resampling run in the step of a
 * job that waits for the tile (the first to continue), never on a worker
 * between jobs, where the pool could not see them.
 * `owner` (a layer) is passed to the level, and use of a tile already decoded
 * here is reported to it once per owner ('elevation-used'), so the level
 * records every owner that used it. */
export function createElevationLoader({cacheSize=32,sourceCacheSize=8,maxConcurrent=Infinity,fetchSource=null}={}){
 const cache=new Map(),pending=new Map(),sources=new Map(),decoding=new Map(),waiting=[],claimed=new Set()
 let active=0
 const claim=(source,owner,ctx)=>{
  if(owner===undefined||claimed.has(`${owner}|${source}`))return
  if(claimed.size>20000)claimed.clear()
  claimed.add(`${owner}|${source}`)
  ctx?.notify?.('elevation-used',{key:source,owner})
 }
 // Decoded source tiles, shared by the elevation tiles they serve; decoded
 // in the caller's step (its image decoding is a wait).
 async function decoded(key,png,wait){
  const cached=sources.get(key)
  if(cached){sources.delete(key);sources.set(key,cached);return cached}
  const value=await decodeTerrarium(png,{wait})
  // Another job may have decoded it meanwhile: one copy is kept.
  const kept=sources.get(key)??value
  sources.delete(key);sources.set(key,kept)
  if(sources.size>sourceCacheSize)sources.delete(sources.keys().next().value)
  return kept
 }
 // The source tile of elevation tile `key` (shared I/O).
 async function load(z,x,y,send,owner){
  if(active<maxConcurrent)active++
  else await new Promise(resolve=>waiting.push(resolve))
  try{
   const source=send?await send('elevation-tile',{z,x,y,owner}):fetchSource?await fetchSource(z,x,y,owner):await fetchSourceDirect(z,x,y)
   if(owner!==undefined)claimed.add(`${owner}|${source.key}`)
   return source
  }finally{
   // Hand the released slot straight to the next queued request.
   const next=waiting.shift()
   if(next)next()
   else active--
  }
 }
 // A caller's heights: its wait for the shared source, then decoding and
 // resampling in its own step, unless another caller has done them.
 // In a pool job each of decoding and resampling is a step of its own
 // (ctx.yield): a job waiting for nine tiles does not do all nine in one.
 async function heights(key,z,x,y,loading,first,wait,ctx,owner){
  const source=await wait(loading)
  if(!first)claim(source.key,owner,ctx)
  const pause=typeof ctx?.yield==='function'?ctx.yield:null
  let done=cache.get(key);if(done)return done.heights
  if(pause&&!sources.has(source.key)){await pause();done=cache.get(key);if(done)return done.heights}
  const pixels=await decoded(source.key,source.png,wait)
  if(pause){await pause();done=cache.get(key);if(done)return done.heights}
  const values=elevationFromSource(pixels,source.key,z,x,y)
  cache.set(key,{heights:values,source:source.key});pending.delete(key)
  if(cache.size>cacheSize)cache.delete(cache.keys().next().value)
  return values
 }

 return function elevation(z,x,y,ctx,owner){
  const wait=typeof ctx==='function'?ctx:ctx?.wait??(promise=>promise),send=ctx?.send
  ;[z,x,y]=normal(z,x,y)
  const key=`${z}/${x}/${y}`
  if(cache.has(key)){
   const entry=cache.get(key)
   cache.delete(key);cache.set(key,entry)
   claim(entry.source,owner,ctx)
   return wait(Promise.resolve(entry.heights))
  }
  const first=!pending.has(key)
  if(first){const loading=load(z,x,y,send,owner);loading.catch(()=>pending.delete(key));pending.set(key,loading)}
  return heights(key,z,x,y,pending.get(key),first,wait,ctx,owner)
 }
}

export const elevation=createElevationLoader()
