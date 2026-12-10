// Map layers that keep data, by storage id: a layer sets `storageLabel`
// (and optionally `storageId`, shared by layers using the same data,
// `storageStores`, its IndexedDB stores as {database,store}, and
// `storageLevels`, the tile levels it draws from (src/tiles/graph.js): the
// overview counts every level they derive from).
// Users of stored data that aren't map layers (route planning, distortion
// splines): {id, label, levels, stores}, listed after the layers.
const owners=new Map()
export function registerStorageOwner({id,label,levels=[],stores=[]}){owners.set(id,{id,label,stores:[...stores],levels})}
function leafLayers(map){
 const result=[]
 const visit=layer=>{if(layer.getLayers){for(const child of layer.getLayers().getArray())visit(child);return}result.push(layer)}
 for(const layer of map.getLayers().getArray())visit(layer)
 return result
}
export function layerStorageDefinitions(map){
 const result=new Map()
 for(const layer of leafLayers(map)){
  const label=layer.get('storageLabel');if(!label)continue
  const id=layer.get('storageId')??label,stores=layer.get('storageStores')??[],levels=layer.get('storageLevels')??[]
  if(!result.has(id))result.set(id,{id,label,stores:[],...(levels.length?{levels:[]}:{})})
  const definition=result.get(id)
  for(const spec of stores)if(!definition.stores.some(item=>item.database===spec.database&&item.store===spec.store))definition.stores.push(spec)
  if(levels.length){definition.levels??=[];for(const level of levels)if(!definition.levels.includes(level))definition.levels.push(level)}
 }
 for(const owner of owners.values())if(!result.has(owner.id))result.set(owner.id,{...owner,levels:[...owner.levels]})
 return [...result.values()]
}
/** The first map layer of each storage id. */
export function storageLayers(map){
 const result=new Map()
 for(const layer of leafLayers(map)){const label=layer.get('storageLabel');if(label&&!result.has(layer.get('storageId')??label))result.set(layer.get('storageId')??label,layer)}
 return result
}
