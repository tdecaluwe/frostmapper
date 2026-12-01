import {terrariumElevation} from './slope.js?v=palette-v2'

const cache=new Map(),MAX_ELEVATION_TILES=32
// `wait` wraps the download (a pool job's ctx.wait, which releases the
// worker meanwhile). The shared download belongs to no single caller, so one
// caller's cancellation never fails another waiting for the same tile.
export async function elevation(z,x,y,wait=promise=>promise){
 const n=2**z;x=((x%n)+n)%n;y=Math.max(0,Math.min(n-1,y))
 const key=`${z}/${x}/${y}`
 if(cache.has(key)){const result=cache.get(key);cache.delete(key);cache.set(key,result);return wait(result)}
 const pending=(async()=>{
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
 })()
 cache.set(key,pending)
 while(cache.size>MAX_ELEVATION_TILES)cache.delete(cache.keys().next().value)
 pending.catch(()=>{if(cache.get(key)===pending)cache.delete(key)})
 return wait(pending)
}
