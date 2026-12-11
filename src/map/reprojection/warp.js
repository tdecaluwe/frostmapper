import {CANCELLED} from './warp-manager.js?v=warp-worker-v13'
import {WebGLWarpManager} from './webgl-warp-manager.js?v=warp-worker-v13'
import {WebGPUWarpManager} from './webgpu-warp-manager.js?v=warp-worker-v13'

// The page's warp: one manager, made on the first tile. ?warp=gpu uses the WebGPU manager (to compare),
// ?warp=canvas none (OpenLayers' canvas warp on the main thread, to compare).
export {CANCELLED}
const mode=new URL(globalThis.location?.href??'http://localhost/').searchParams.get('warp')
/** enabled: off, warpTileAsync() returns null (the benchmark's switch); gpu: the WebGPU manager, set before the first tile. */
export const warpQueue={enabled:mode!=='canvas',gpu:mode==='gpu'}
/** Tiles warped in the worker, tiles handed back to the canvas warp (reasons), the main thread's time by step (ms) and the worker's (w…). */
export const warpStats={api:'',warped:0,canvas:0,reasons:{},queued:0,maxQueued:0,error:'',fresh:{},slow:[],ms:{prepare:0,upload:0,post:0,wait:0},frame:{ms:0,n:0,max:0}}
let manager=null
/** A promise of the tile as an ImageBitmap, null (use the canvas warp) or CANCELLED; null itself when there is no warp. args: OpenLayers' render() arguments (ol/reproj.js, 10.6.1). */
export function warpTileAsync(args,options){
 if(!warpQueue.enabled)return null
 manager??=new (warpQueue.gpu?WebGPUWarpManager:WebGLWarpManager)(warpStats)
 const queued=manager.submit(args,options)
 if(queued)warpStats.frame.n++
 return queued
}
/** A source image's texture is stale (a source tile refreshed). */
export const forgetImage=image=>{if(image)manager?.forget(image)}
export const warpState=()=>manager?{busy:manager.busy,waiting:manager.queue.length}:{}
