// Pool job (src/workers/pool.js): one steepness tile from the elevation tile
// and its eight neighbours (padHeights), as a PNG. Downloads release the
// worker (ctx.wait); jobs of neighbouring tiles share a worker (affinity), so
// its elevation cache serves the tiles they have in common.
import {SLOPE_HALO,padHeights,shadeSlope} from './slope.js?v=feature-smoothing-v1'
import {elevation} from './elevation.js?v=mapterhorn-v2'

const NEIGHBOURS=[-1,0,1].flatMap(dy=>[-1,0,1].map(dx=>[dx,dy]))
export async function run({z,x,y,owner},ctx){
 const tiles=await Promise.all(NEIGHBOURS.map(([dx,dy])=>elevation(z,x+dx,y+dy,ctx,owner)))
 const pixels=shadeSlope(padHeights(tiles,SLOPE_HALO),z,y),canvas=new OffscreenCanvas(256,256)
 canvas.getContext('2d').putImageData(new ImageData(pixels,256,256),0,0)
 return {result:await canvas.convertToBlob({type:'image/png'})}
}
