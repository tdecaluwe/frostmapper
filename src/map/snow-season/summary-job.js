// Pool job (src/workers/pool.js): one chunk's snow statistics at one depth
// over a set of winters (levels.js computeSummary), off the main thread.
import {computeSummary} from './levels.js?v=winter-bytes-v1'

const ARRAYS=['state','start','end','total','unknown','minimum','maximum','wholeMin','wholeMax']
export async function run({cx,cy,depth,key,winters}){
 const summary=computeSummary(cx,cy,depth,key,winters)
 return {result:summary,transfer:ARRAYS.map(name=>summary[name].buffer)}
}
