// Tiles that failed while there was no connection are loaded again once there
// is one: OpenLayers keeps a failed tile as it is until it leaves its cache.
import TileState from 'ol/TileState.js'

const KEEP=300

export function retryFailedTiles(map,{target=globalThis}={}){
 const failed=new Set(),watched=new WeakSet()
 const onError=({tile})=>{
  failed.delete(tile);failed.add(tile)
  if(failed.size>KEEP)failed.delete(failed.values().next().value)
 }
 const watch=layer=>{
  const attach=()=>{
   const source=layer.getSource?.()
   if(!source?.on||watched.has(source))return
   watched.add(source);source.on('tileloaderror',onError)
  }
  attach();layer.on('change:source',attach)
 }
 map.getAllLayers().forEach(watch)
 map.getLayers().on('add',({element})=>watch(element))
 target.addEventListener('online',()=>{
  const tiles=[...failed];failed.clear()
  for(const tile of tiles)if(tile.getState()===TileState.ERROR)tile.load()
 })
}
