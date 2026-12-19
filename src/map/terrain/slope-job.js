// Pool job (src/workers/pool.js): one steepness tile, as a PNG of the slope
// bands of the shared smoothed terrain (terrain-field.js: from memory or
// IndexedDB, else computed on this worker's device or on the page, per
// `terrain` {device, context} in the payload). Waits release the worker
// (ctx.wait); jobs of neighbouring tiles share a worker (affinity), so its
// caches serve the tiles they have in common.
import {bandColors} from './slope.js?v=feature-smoothing-v1'
import {smoothedField} from './terrain-field.js?v=tile-meta-v1'

// Hot swap (src/workers/hot-swap.js): a newer version of this module replaces
// it in running workers only with the same protocol. Raise it whenever the
// payload, the result, the requests or notifications to the page, or a
// storage format the page also reads or writes changes.
export const protocol=1
export async function run({z,x,y,owner,terrain={}},ctx){
 const {grades}=await smoothedField(z,x,y,{ctx,owner,...terrain})
 const canvas=new OffscreenCanvas(256,256)
 canvas.getContext('2d').putImageData(new ImageData(bandColors(grades),256,256),0,0)
 return {result:await canvas.convertToBlob({type:'image/png'})}
}
