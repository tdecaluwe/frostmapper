import {CANCELLED,WebGLWarpManager,WebGPUWarpManager} from './warp-manager.js?v=warp-worker-v25'

// The page's warp: one manager, made on the first tile. ?warp=gpu uses the WebGPU manager (to compare).
export {CANCELLED}
const params=new URL(globalThis.location?.href??'http://localhost/').searchParams,mode=params.get('warp')
if(params.get('pace')==='0')globalThis.__warpPaceOff=true // the worker draws flat out (to compare)
/** enabled: off, warpTileAsync() returns null (its tiles are errors); gpu: the WebGPU manager, set before the first tile. */
export const warpQueue={enabled:true,gpu:mode==='gpu'}
/** Tiles warped in the worker, tiles the worker could not draw (reasons), the main thread's time by step (ms) and the worker's (w…). */
export const warpStats={api:'',warped:0,canvas:0,reasons:{},queued:0,maxQueued:0,error:'',fresh:{},slow:[],ms:{prepare:0,upload:0,post:0,wait:0},frame:{ms:0,n:0,max:0}}
let manager=null
/** A promise of the tile as an ImageBitmap, null (the tile cannot be drawn) or CANCELLED; null itself when there is no warp. args: OpenLayers' render() arguments (ol/reproj.js, 10.6.1), or {passes} (below). */
export function warpTileAsync(args,options){
 if(!warpQueue.enabled)return null
 manager??=new (warpQueue.gpu?WebGPUWarpManager:WebGLWarpManager)(warpStats)
 const queued=manager.submit(args,options)
 if(queued)warpStats.frame.n++
 return queued
}
/** As warpTileAsync, for several passes drawn in order into one picture: passes [{args,mask}] (args as above; mask {box,cover,own,extend} lays the pass over the others through it: warp-mask.js). */
export const warpPassesAsync=(passes,options)=>warpTileAsync({passes},options)
/** A source image's texture is stale (a source tile refreshed). */
export const forgetImage=image=>{if(image)manager?.forget(image)}
export const warpState=()=>manager?{waiting:manager.outstanding.size}:{}
