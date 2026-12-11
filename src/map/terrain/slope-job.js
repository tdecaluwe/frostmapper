// Pool job (src/workers/pool.js): one steepness tile, as a PNG of the slope
// bands of the shared smoothed terrain (terrain-field.js: from memory or
// IndexedDB, else computed on this worker's device or on the page, per
// `terrain` {device, context} in the payload). Waits release the worker
// (ctx.wait); jobs of neighbouring tiles share a worker (affinity), so its
// caches serve the tiles they have in common.
import {bandColors} from './slope.js?v=feature-smoothing-v1'
import {smoothedField} from './terrain-field.js?v=cost-evict-v1cost-evict-v1dedup-tags-v1'

export async function run({z,x,y,owner,terrain={}},ctx){
 const {grades}=await smoothedField(z,x,y,{ctx,owner,...terrain})
 const canvas=new OffscreenCanvas(256,256)
 canvas.getContext('2d').putImageData(new ImageData(bandColors(grades),256,256),0,0)
 return {result:await canvas.convertToBlob({type:'image/png'})}
}
