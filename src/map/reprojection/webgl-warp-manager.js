import {WarpManager} from './warp-manager.js?v=warp-worker-v13'

/** Warps in the worker with WebGL2 (gl-core.js): mipmaps, and the wait for the GPU blocks only the worker. */
export class WebGLWarpManager extends WarpManager{
 constructor(stats){super('gl',stats)}
}
