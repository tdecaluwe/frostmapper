import {terrariumElevation} from './slope.js?v=palette-v2'

async function fetchElevation(key){
 const response=await fetch(`https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${key}.png`,{signal:AbortSignal.timeout(15000)})
 if(!response.ok)throw Error(`Elevation tile: HTTP ${response.status}`)
 const bitmap=await createImageBitmap(await response.blob(),{colorSpaceConversion:'none',premultiplyAlpha:'none'})
 try{
  if(bitmap.width!==256||bitmap.height!==256)throw Error('Unexpected elevation tile dimensions')
  const context=new OffscreenCanvas(256,256).getContext('2d',{willReadFrequently:true})
  context.drawImage(bitmap,0,0)
  const rgba=context.getImageData(0,0,256,256).data,heights=new Float32Array(256*256)
  for(let i=0;i<heights.length;i++)heights[i]=rgba[i*4+3]?terrariumElevation(rgba[i*4],rgba[i*4+1],rgba[i*4+2]):NaN
  return heights
 }finally{bitmap.close()}
}

export function createElevationLoader({cacheSize=32,maxConcurrent=Infinity}={}){
 const cache=new Map(),pending=new Map(),waiting=[]
 let active=0

 async function load(key){
  if(active<maxConcurrent)active++
  else await new Promise(resolve=>waiting.push(resolve))
  try{
   const heights=await fetchElevation(key)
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

 return async function elevation(z,x,y){
  const n=2**z
  x=((x%n)+n)%n
  y=Math.max(0,Math.min(n-1,y))
  const key=`${z}/${x}/${y}`
  if(cache.has(key)){
   const heights=cache.get(key)
   cache.delete(key);cache.set(key,heights)
   return heights
  }
  if(!pending.has(key))pending.set(key,load(key))
  return pending.get(key)
 }
}

export const elevation=createElevationLoader()
