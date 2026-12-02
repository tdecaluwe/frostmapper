import {terrariumElevation} from './slope.js?v=palette-v2'

export const terrariumUrl=key=>`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${key}.png`

async function fetchTerrarium(key){
 const response=await fetch(terrariumUrl(key),{signal:AbortSignal.timeout(15000)})
 if(!response.ok)throw Error(`Elevation tile: HTTP ${response.status}`)
 return response.blob()
}
/** Heights of a 256×256 Terrarium PNG (Blob or bytes). */
export async function decodeTerrarium(png){
 const bitmap=await createImageBitmap(png instanceof Blob?png:new Blob([png],{type:'image/png'}),{colorSpaceConversion:'none',premultiplyAlpha:'none'})
 try{
  if(bitmap.width!==256||bitmap.height!==256)throw Error('Unexpected elevation tile dimensions')
  const context=new OffscreenCanvas(256,256).getContext('2d',{willReadFrequently:true})
  context.drawImage(bitmap,0,0)
  const rgba=context.getImageData(0,0,256,256).data,heights=new Float32Array(256*256)
  for(let i=0;i<heights.length;i++)heights[i]=rgba[i*4+3]?terrariumElevation(rgba[i*4],rgba[i*4+1],rgba[i*4+2]):NaN
  return heights
 }finally{bitmap.close()}
}

/** elevation(z, x, y, ctx, owner) → heights of a Terrarium tile, decoded and cached
 * (most recent `cacheSize`), with at most `maxConcurrent` loads at once.
 *
 * In a pool job pass its ctx: the tile then comes from the page's shared
 * elevation level (elevation-level.js, request 'elevation-tile'), and the
 * job waits with ctx.wait, which releases the worker meanwhile. Elsewhere
 * (or with a plain `wait` function) it comes from `fetchPng(z,x,y)` if
 * given (e.g. the level itself, on the page), or is fetched directly. A load is shared
 * and belongs to no single caller, so one caller's cancellation never fails
 * another waiting for the same tile. `owner` (a layer) is passed to the
 * level, and use of a tile already decoded here is reported to it once per
 * owner ('elevation-used'), so the level records every owner that used it. */
export function createElevationLoader({cacheSize=32,maxConcurrent=Infinity,fetchPng=null}={}){
 const cache=new Map(),pending=new Map(),waiting=[],claimed=new Set()
 let active=0
 const claim=(key,owner,ctx)=>{
  if(owner===undefined||claimed.has(`${owner}|${key}`))return
  if(claimed.size>20000)claimed.clear()
  claimed.add(`${owner}|${key}`)
  const [z,x,y]=key.split('/').map(Number)
  ctx?.notify?.('elevation-used',{z,x,y,owner})
 }

 async function load(key,send,owner){
  if(active<maxConcurrent)active++
  else await new Promise(resolve=>waiting.push(resolve))
  try{
   const [z,x,y]=key.split('/').map(Number)
   if(owner!==undefined)claimed.add(`${owner}|${key}`)
   const heights=await decodeTerrarium(send?await send('elevation-tile',{z,x,y,owner}):fetchPng?await fetchPng(z,x,y,owner):await fetchTerrarium(key))
   cache.set(key,heights)
   if(cache.size>cacheSize)cache.delete(cache.keys().next().value)
   return heights
  }finally{
   pending.delete(key)
   // Hand the released slot straight to the next queued request.
   const next=waiting.shift()
   if(next)next()
   else active--
  }
 }

 return function elevation(z,x,y,ctx,owner){
  const wait=typeof ctx==='function'?ctx:ctx?.wait??(promise=>promise),send=ctx?.send
  const n=2**z
  x=((x%n)+n)%n
  y=Math.max(0,Math.min(n-1,y))
  const key=`${z}/${x}/${y}`
  if(cache.has(key)){
   const heights=cache.get(key)
   cache.delete(key);cache.set(key,heights)
   claim(key,owner,ctx)
   return wait(Promise.resolve(heights))
  }
  if(!pending.has(key)){const loading=load(key,send,owner);loading.catch(()=>{});pending.set(key,loading)}
  else claim(key,owner,ctx)
  return wait(pending.get(key))
 }
}

export const elevation=createElevationLoader()
