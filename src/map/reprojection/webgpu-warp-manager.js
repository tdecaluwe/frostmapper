import {WarpManager} from './warp-manager.js?v=warp-worker-v13'

/** Warps in the worker with WebGPU (gpu-core.js), for comparison with WebGL: no mipmaps, so an image finer than its tile is sampled bilinearly, not averaged. */
export class WebGPUWarpManager extends WarpManager{
 constructor(stats){super('gpu',stats)}
}
