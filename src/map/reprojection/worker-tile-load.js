// Tile images decoded in the worker (gpu-worker.js) instead of on the main thread: the worker
// fetches the tile, decodes it (createImageBitmap) and sends the main thread an ImageBitmap,
// which becomes the tile's image (drawImage takes it as it takes an <img>). When WebGPU runs in
// the worker the worker keeps its own bitmap, so the warp finds the tile's pixels already there
// (workerKey()) and nothing is uploaded from the main thread.
// Off: ?tileworker=0, or globalThis.__workerTilesOff (the benchmark's switch).
import {workerLink} from './worker-link.js?v=warp-worker-v12'

const off=()=>globalThis.__workerTilesOff===true||new URL(globalThis.location?.href??'http://localhost/').searchParams.get('tileworker')==='0'
const keys=new WeakMap();let nextKey=0
let registry=null
export const workerKey=image=>keys.get(image)

// An ImageBitmap of the tile at src, or a rejection (the caller then loads it as an image).
const stats=globalThis.__tileWorkerStats??={worker:0,failed:0,kept:0}
export async function loadBitmap(src,crossOrigin,timeout=0){
 const link=!off()&&crossOrigin?workerLink():null
 if(!link)throw new Error('no tile worker')
 // The benchmark's tile URLs are made on the main thread: they resolve to blob URLs here.
 const url=await (globalThis.__resolveTileUrl?.(src)??src)
 const key=++nextKey,keep=link.keep
 let bitmap
 try{({bitmap}=await link.call({load:{src:url,cors:crossOrigin,key,keep,timeout}}))}catch(error){stats.failed++;throw error}
 stats.worker++;if(keep)stats.kept++
 if(keep){
  keys.set(bitmap,key)
  registry??=new FinalizationRegistry(key=>workerLink()?.post({release:key}))
  registry.register(bitmap,key)
 }
 return bitmap
}

// A tileLoadFunction for sources without their own: the worker's bitmap, else the browser's image.
export function workerTileLoad(crossOrigin){
 return (tile,src)=>{
  loadBitmap(src,crossOrigin).then(bitmap=>{if(tile.disposed)bitmap.close();else tile.setImage(bitmap)},()=>{if(!tile.disposed)tile.getImage().src=src})
 }
}
