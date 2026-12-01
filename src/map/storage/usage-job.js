// Pool job (src/workers/pool.js): sizes of the layers' saved offline data.
import {inspectLayerStorage} from './usage.js'
export async function run({layers}){return {result:await inspectLayerStorage(layers)}}
