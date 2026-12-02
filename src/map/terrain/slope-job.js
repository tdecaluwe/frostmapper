// Pool job (src/workers/pool.js): one steepness tile from the elevation tile
// and its four neighbours, as a PNG. Downloads release the worker (ctx.wait);
// jobs of neighbouring tiles share a worker (affinity), so its elevation
// cache serves the tiles they have in common.
import {shadeSlope} from './slope.js?v=palette-v2'
import {elevation} from './elevation.js?v=tile-owners-v1'

export async function run({z,x,y,owner},ctx){
 const heights=await Promise.all([[x,y],[x-1,y],[x+1,y],[x,y-1],[x,y+1]].map(([tx,ty])=>elevation(z,tx,ty,ctx,owner)))
 const pixels=shadeSlope(...heights,z,y),canvas=new OffscreenCanvas(256,256)
 canvas.getContext('2d').putImageData(new ImageData(pixels,256,256),0,0)
 return {result:await canvas.convertToBlob({type:'image/png'})}
}
