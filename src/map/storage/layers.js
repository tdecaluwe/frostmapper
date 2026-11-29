// Map layers that keep data, by storage id: a layer sets `storageLabel`
// (and optionally `storageId`, shared by layers using the same data, and
// `storageStores`, its IndexedDB stores as {database,store}).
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
  const id=layer.get('storageId')??label,stores=layer.get('storageStores')??[]
  if(!result.has(id))result.set(id,{id,label,stores:[]})
  for(const spec of stores)if(!result.get(id).stores.some(item=>item.database===spec.database&&item.store===spec.store))result.get(id).stores.push(spec)
 }
 return [...result.values()]
}
/** The first map layer of each storage id. */
export function storageLayers(map){
 const result=new Map()
 for(const layer of leafLayers(map)){const label=layer.get('storageLabel');if(label&&!result.has(layer.get('storageId')??label))result.set(layer.get('storageId')??label,layer)}
 return result
}
