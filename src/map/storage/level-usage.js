// Storage of the tile levels layers draw from (src/tiles/graph.js), joined
// with the overview's store readings (usage.js): a layer's row adds every
// level it derives from, and the total counts each level once however many
// layers reach it.
import {reachableLevels,graphStorage} from '../../tiles/graph.js?v=snow-levels-v1'

/** The levels to read: those in IndexedDB as {level, location}; others
 * (memory stores) report their own usage. */
export function levelLocations(layers){
 return reachableLevels(layers.flatMap(layer=>layer.levels??[])).filter(level=>level.graph.store?.location).map(level=>({level,location:level.graph.store.location()}))
}
/** saved: inspectLayerStorage's {rows, total, supported}; usageOf(level):
 * {bytes, entries} or null. Rows gain the levels' bytes and entries, and
 * `levels`: [{name, bytes, entries, shared}]. */
export async function withLevelStorage(saved,layers,usageOf){
 const owners=layers.filter(layer=>layer.levels?.length).map(layer=>({id:layer.id,levels:layer.levels}))
 if(!owners.length)return saved
 const report=await graphStorage(owners,{usageOf}),byId=new Map(report.rows.map(row=>[row.id,row]))
 const add=(a,b)=>a===null||b===null?null:a+b
 const rows=saved.rows.map(row=>{
  const levels=byId.get(row.id);if(!levels)return row
  return {...row,bytes:add(row.bytes,levels.bytes),entries:add(row.entries,levels.entries),hasCache:true,available:row.available&&levels.bytes!==null,levels:levels.levels}
 })
 return {...saved,rows,total:add(saved.total,report.total)}
}
