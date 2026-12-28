// Pool job (src/workers/pool.js): sizes of the layers' saved offline data:
// their IndexedDB stores, and the stores of tile levels by location.
import {inspectLayerStorage,inspectLevelStores} from './usage.js?v=terrain-cache-reads-v1'
// Hot swap (src/workers/hot-swap.js): a newer version of this module replaces
// it in running workers only with the same protocol. Raise it whenever the
// payload, the result, the requests or notifications to the page, or a
// storage format the page also reads or writes changes.
export const protocol=1
export async function run({layers,levels=[]}){
 const [stores,usage]=await Promise.all([inspectLayerStorage(layers),inspectLevelStores(levels)])
 return {result:{stores,levels:usage}}
}
