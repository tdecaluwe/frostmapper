// Pool job (src/workers/pool.js): one steepness tile from the elevation tile
// and its eight neighbours (padHeights), as a PNG. Downloads release the
// worker (ctx.wait); jobs of neighbouring tiles share a worker (affinity), so
// its elevation cache serves the tiles they have in common.
//
// Shading runs on the GPU where WebGPU is available (slope-gpu.js, one
// device per worker, waited on like a download), else on the CPU
// (slope.js); `gpu: false` in the payload forces the CPU, and 'software'
// allows a software WebGPU adapter (tests; otherwise the CPU is faster). A tile with missing
// heights, or any GPU failure, is shaded on the CPU; a lost device is
// started again at most twice.
import {SLOPE_HALO,padHeights,shadeSlope} from './slope.js?v=feature-smoothing-v1'
import {createSlopeGpu} from './slope-gpu.js?v=slope-gpu-v1'
import {elevation} from './elevation.js?v=mapterhorn-v2'

const NEIGHBOURS=[-1,0,1].flatMap(dy=>[-1,0,1].map(dx=>[dx,dy]))
let starting=null,starts=0
// Tiles shaded by each path in this worker (for tests and debugging).
export const shaded={gpu:0,cpu:0}
function gpuRenderer(software){
 if(starting)return starting.then(renderer=>renderer?.lost?(starting=null,gpuRenderer(software)):renderer)
 if(starts>=3)return Promise.resolve(null)
 starts++
 return starting=createSlopeGpu({allowFallbackAdapter:software}).catch(()=>null)
}
async function shade(padded,z,y,ctx,gpu){
 if(gpu!==false){
  const renderer=await ctx.wait(gpuRenderer(gpu==='software'))
  if(renderer){
   try{const pixels=await ctx.wait(renderer.shade(padded,z,y));shaded.gpu++;return pixels}
   catch(error){if(error?.name==='AbortError')throw error}
  }
 }
 shaded.cpu++
 return shadeSlope(padded,z,y)
}
export async function run({z,x,y,owner,gpu},ctx){
 const tiles=await Promise.all(NEIGHBOURS.map(([dx,dy])=>elevation(z,x+dx,y+dy,ctx,owner)))
 const pixels=await shade(padHeights(tiles,SLOPE_HALO),z,y,ctx,gpu),canvas=new OffscreenCanvas(256,256)
 canvas.getContext('2d').putImageData(new ImageData(pixels,256,256),0,0)
 return {result:await canvas.convertToBlob({type:'image/png'})}
}
