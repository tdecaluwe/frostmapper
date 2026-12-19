// Pool job (src/workers/pool.js): one chunk's snow statistics at one depth
// over a set of winters (levels.js computeSummary), off the main thread.
import {computeSummary} from './levels.js?v=winter-bytes-v1'

const ARRAYS=['state','start','end','total','unknown','minimum','maximum','wholeMin','wholeMax']
// Hot swap (src/workers/hot-swap.js): a newer version of this module replaces
// it in running workers only with the same protocol. Raise it whenever the
// payload, the result, the requests or notifications to the page, or a
// storage format the page also reads or writes changes.
export const protocol=1
export async function run({cx,cy,depth,key,winters}){
 const summary=computeSummary(cx,cy,depth,key,winters)
 return {result:summary,transfer:ARRAYS.map(name=>summary[name].buffer)}
}
