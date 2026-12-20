// Pool job (src/workers/pool.js): one winter-solstice sunshine tile as a PNG.
// Elevation comes from the page's shared level and is decoded and cached on
// this worker, shared by its jobs (nearby tiles share a worker).
import {createElevationLoader} from './elevation.js?v=scheduler-v1'
import {paintWinterSun,SUN_TILE_SIZE,winterSunTile} from './winter-sun.js?v=scheduler-v1'

const elevation=createElevationLoader({cacheSize:64,maxConcurrent:8})

// Hot swap (src/workers/hot-swap.js): a newer version of this module replaces
// it in running workers only with the same protocol. Raise it whenever the
// payload, the result, the requests or notifications to the page, or a
// storage format the page also reads or writes changes.
export const protocol=1
// Short steps: the computation yields between bands of rows.
export const steps='short'
export async function run({z,x,y,owner},ctx){
 const values=await winterSunTile(z,x,y,(level,column,row)=>elevation(level,column,row,ctx,owner),ctx.yield)
 await ctx.yield()
 const samples=new OffscreenCanvas(SUN_TILE_SIZE,SUN_TILE_SIZE)
 samples.getContext('2d').putImageData(new ImageData(paintWinterSun(values),SUN_TILE_SIZE,SUN_TILE_SIZE),0,0)
 const canvas=new OffscreenCanvas(256,256),context=canvas.getContext('2d')
 context.imageSmoothingEnabled=false
 context.drawImage(samples,0,0,256,256)
 // Encoding is a wait, not a step.
 return {result:await ctx.wait(canvas.convertToBlob({type:'image/png'}))}
}
