// Tile images decoded in the worker (gpu-worker.js) instead of on the main thread: the worker
// fetches the tile, decodes it (createImageBitmap) and sends the main thread an ImageBitmap,
// which becomes the tile's image (drawImage takes it as it takes an <img>). When WebGPU runs in
// the worker the worker keeps its own bitmap, so the warp finds the tile's pixels already there
// (workerKey()) and nothing is uploaded from the main thread.
// Off: ?tileworker=0, or globalThis.__workerTilesOff (the benchmark's switch).
import {workerLink} from './worker-link.js?v=warp-worker-v19'

const off=()=>globalThis.__workerTilesOff===true||new URL(globalThis.location?.href??'http://localhost/').searchParams.get('tileworker')==='0'
const keys=new WeakMap();let nextKey=0
let registry=null
export const workerKey=image=>keys.get(image)

// A tile's bitmap from the worker, kept there under a key if the warp wants it (a texture needs no upload from the page).
const stats=globalThis.__tileWorkerStats??={worker:0,failed:0,kept:0}
async function fromWorker(load){
 const link=!off()?workerLink():null
 if(!link)throw new Error('no tile worker')
 const key=++nextKey,keep=link.keep
 let bitmap
 try{({bitmap}=await link.call({load:{...load,key,keep}}))}catch(error){stats.failed++;throw error}
 stats.worker++;if(keep)stats.kept++
 if(keep){
  keys.set(bitmap,key)
  registry??=new FinalizationRegistry(key=>workerLink()?.post({release:key}))
  registry.register(bitmap,key)
 }
 return bitmap
}

// An ImageBitmap of the tile at src, or a rejection (the caller then loads it as an image).
export async function loadBitmap(src,crossOrigin,timeout=0){
 if(!crossOrigin)throw new Error('no tile worker')
 // The benchmark's tile URLs are made on the main thread: they resolve to blob URLs here.
 return fromWorker({src:await (globalThis.__resolveTileUrl?.(src)??src),cors:crossOrigin,timeout})
}

// Tiles computed elsewhere as an image file (steepness, sun: a PNG blob from a pool job): decoded in the
// worker too, so the page neither decodes nor hands the warp a fresh bitmap. Else the browser's image.
export function setTileBlob(tile,blob){
 const image=()=>{
  const element=tile.getImage(),url=URL.createObjectURL(blob)
  const clean=()=>{URL.revokeObjectURL(url);element.removeEventListener('load',clean);element.removeEventListener('error',clean)}
  element.addEventListener('load',clean);element.addEventListener('error',clean);element.src=url
 }
 fromWorker({blob}).then(bitmap=>{if(tile.disposed)bitmap.close();else tile.setImage(bitmap)},()=>{if(!tile.disposed)image()})
}

// A tileLoadFunction for sources without their own: the worker's bitmap, else the browser's image.
export function workerTileLoad(crossOrigin){
 return (tile,src)=>{
  loadBitmap(src,crossOrigin).then(bitmap=>{if(tile.disposed)bitmap.close();else tile.setImage(bitmap)},()=>{if(!tile.disposed)tile.getImage().src=src})
 }
}
