// Pool job (src/workers/pool.js): sizes of the layers' saved offline data:
// their IndexedDB stores, and the stores of tile levels by location.
import {inspectLayerStorage,inspectLevelStores} from './usage.js?v=computed-tiles-v1'
export async function run({layers,levels=[]}){
 const [stores,usage]=await Promise.all([inspectLayerStorage(layers),inspectLevelStores(levels)])
 return {result:{stores,levels:usage}}
}
