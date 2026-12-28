// Storage of the tile levels layers draw from (src/tiles/graph.js), joined
// with the overview's store readings (usage.js). Stored tiles record which
// layers used them (their owners): a layer's row adds what it owns in every
// level it reaches, a tile several layers own counts in each of their rows,
// and the total counts every tile once. Tiles stored before owners were
// recorded (anonymous) count for every layer reaching their level.
import {reachableLevels} from '../../tiles/graph.js?v=responsive-v7'
import {ANONYMOUS} from '../../tiles/stores.js?v=terrain-cache-reads-v1'

/** The levels to read: those in IndexedDB as {level, location}; others
 * (memory stores) report their own usage. */
export function levelLocations(layers){
 return reachableLevels(layers.flatMap(layer=>layer.levels??[])).filter(level=>level.graph.store?.location).map(level=>({level,location:level.graph.store.location()}))
}
// Which layers reach each level.
function reachers(layers){
 const result=new Map()
 for(const layer of layers)for(const level of reachableLevels(layer.levels??[])){if(!result.has(level))result.set(level,new Set());result.get(level).add(layer.id)}
 return result
}
/** saved: inspectLayerStorage's {rows, total, supported}; usageOf(level):
 * a level's usage ({bytes, entries, owners}) or null (unknown). Rows of
 * layers with levels gain what they own, and `levels`: [{name, bytes,
 * entries, shared}] (shared: other layers own some of it too). */
export async function withLevelStorage(saved,layers,usageOf){
 const withLevels=layers.filter(layer=>layer.levels?.length)
 if(!withLevels.length)return saved
 const reached=reachers(withLevels),levels=[...reached.keys()]
 const usage=new Map(await Promise.all(levels.map(async level=>{try{return [level,await usageOf(level)??null]}catch{return [level,null]}})))
 const add=(a,b)=>a===null||b===null?null:a+b
 const owned=(level,id)=>{
  const used=usage.get(level);if(!used)return null
  const own=used.owners?.[id],anonymous=used.owners?.[ANONYMOUS]
  const bytes=(own?.bytes??0)+(anonymous?.bytes??0),entries=(own?.entries??0)+(anonymous?.entries??0)
  const shared=Boolean(own?.sharedBytes)||(anonymous?.bytes>0&&reached.get(level).size>1)
  return {bytes,entries,shared}
 }
 const byId=new Map(withLevels.map(layer=>[layer.id,layer]))
 const rows=saved.rows.map(row=>{
  const layer=byId.get(row.id);if(!layer)return row
  let bytes=0,entries=0,known=true;const parts=[]
  for(const level of reachableLevels(layer.levels)){
   const own=owned(level,layer.id)
   if(!own){known=false;parts.push({name:level.graph.name,bytes:null,entries:null,shared:reached.get(level).size>1});continue}
   bytes+=own.bytes;entries+=own.entries;parts.push({name:level.graph.name,...own})
  }
  return {...row,bytes:add(row.bytes,known?bytes:null),entries:add(row.entries,known?entries:null),hasCache:true,available:row.available&&known,levels:parts}
 })
 let total=0,complete=true
 for(const used of usage.values()){if(!used){complete=false;continue}total+=used.bytes}
 return {...saved,rows,total:add(saved.total,complete?total:null)}
}

/** Deletes a layer's saved data: removes its claim on every tile it owns;
 * tiles no other layer owns are deleted. Anonymous tiles go only from
 * levels no other layer reaches. layers: all storage definitions. */
export async function clearLayerStorage(layer,layers){
 const reached=reachers(layers.filter(other=>other.levels?.length))
 for(const level of reachableLevels(layer.levels??[])){
  await level.clearOwner(layer.id)
  if(reached.get(level)?.size===1)await level.clearOwner(ANONYMOUS)
 }
}
