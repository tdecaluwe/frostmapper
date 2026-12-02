import {layerStorageDefinitions,storageLayers} from './layers.js?v=tile-owners-v1'
import {layerTiles} from '../../offline/layer-tiles.js?v=occlusion-v1'
import {tileRegion,viewSnapshot} from '../../offline/tile-region.js?v=occlusion-v1'
import {countStored,countTiles} from '../../offline/tile-walk.js?v=occlusion-v1'
import {TileStore} from '../../offline/tile-store.js?v=offline-v4'
import {TileJobs} from '../../offline/tile-jobs.js?v=occlusion-v1'

// The storage overview as Model–View–Intent (see mvi.js).
//
// Intents (from the view): open, close, refresh, download, clear, cancel,
// clearSaved (a layer's saved data, where no other layer uses it).
// Results (from effects): layers, saved, origin, tiles, here, job, error.
//
// State, all plain data:
// - layers: [{id,label,stores}] that keep data;
// - saved: IndexedDB payload bytes per layer ({status,supported,rows,total});
// - tiles[id]: stored offline tiles {bytes,count}, live;
// - here[id]: the current view for offline layers: {total,exact,bytes,stored},
//   counting only the tiles the map draws: not those hidden under opaque
//   layers above whose own tiles there are stored (offline/layer-tiles.js);
//   or {none:true} without downloadable tiles; live with the view and store;
// - jobs[id]: the layer's download or clear job {kind,done,total,failed,active}.
export const initialState={open:false,layers:[],saved:{status:'idle',supported:true,rows:{},total:0},origin:null,tiles:{},here:{},jobs:{},error:''}

export function reducer(state,action){
 switch(action.type){
  case 'open':return {...state,open:true,error:''}
  case 'close':return {...state,open:false}
  case 'refresh':return {...state,error:''}
  case 'layers':return {...state,layers:action.layers}
  case 'saved':return {...state,saved:action.saved}
  case 'origin':return {...state,origin:action.estimate}
  case 'tiles':return {...state,tiles:{...state.tiles,[action.layerId]:{bytes:action.bytes,count:action.count}}}
  case 'here':return {...state,here:{...state.here,[action.layerId]:{...state.here[action.layerId],...action.here}}}
  case 'job':return {...state,jobs:{...state.jobs,[action.layerId]:action.job}}
  case 'error':return {...state,error:action.message}
  default:return state
 }
}

const VIEW_DEBOUNCE_MS=150,STORED_THROTTLE_MS=300,OCCLUDER_THROTTLE_MS=1000

/** Effects for the storage overview of `map`. */
export function storageEffects(map,{jobs=new TileJobs(),readSaved,clearSaved=null,estimate=()=>navigator.storage?.estimate?.()}={}){
 let store=null,counting=new Map(),viewTimer=0,occluderTimer=0
 const storeSubscriptions=new Map(),storedTimers=new Map()
 const layerFor=id=>storageLayers(map).get(id)
 const idOf=layer=>layer.get('storageId')??layer.get('storageLabel')
 // An occluder hides tiles only where its own tiles are stored (layer-tiles.js).
 const tilesFor=id=>layerTiles(layerFor(id),map,{storeOf:upper=>idOf(upper)?watchStore(idOf(upper)):null})
 async function loadOccluders(tiles){await Promise.all(tiles.occluders.map(async o=>{if(o.store){await o.store.load();o.stored=o.store.index}}))}
 const dispatch=action=>store.dispatch(action)

 // The current view's tiles of a layer, and how many of them are stored.
 async function countHere(layerId,{storedOnly=false}={}){
  const tiles=tilesFor(layerId)
  if(!tiles){dispatch({type:'here',layerId,here:{none:true}});return}
  counting.get(layerId+storedOnly)?.abort()
  const controller=new AbortController(),signal=controller.signal;counting.set(layerId+storedOnly,controller)
  const tileStore=watchStore(layerId),region=tileRegion(tiles,viewSnapshot(map))
  try{
   await tileStore.load();await loadOccluders(tiles)
   if(!region){dispatch({type:'here',layerId,here:{none:false,total:0,exact:true,bytes:0,stored:0}});return}
   const stored=await countStored(region,tileStore.index,{signal})
   if(storedOnly){dispatch({type:'here',layerId,here:{stored}});return}
   const {total,exact}=await countTiles(region,{signal})
   const average=tileStore.count>=20?tileStore.bytes/tileStore.count:tiles.provider.averageBytes
   dispatch({type:'here',layerId,here:{none:false,total,exact,bytes:total*average,stored}})
  }catch(error){if(!signal.aborted)dispatch({type:'error',message:error.message})}
 }
 function countAll(){for(const {id} of store.getState().layers)countHere(id)}

 // Stored tiles change during jobs: update bytes now, the count here soon.
 // A layer's offline store: its own (`offlineStore`, e.g. a tile level) or
 // Cache Storage.
 function watchStore(layerId){
  const tileStore=layerFor(layerId)?.get('offlineStore')?.()??TileStore.of(layerId)
  if(!storeSubscriptions.has(layerId)){
   const onChange=()=>{
    dispatch({type:'tiles',layerId,bytes:tileStore.bytes,count:tileStore.count})
    if(!store.getState().open)return
    // A bordered layer's stored tiles decide which tiles of the layers below
    // are hidden: count those again too (throttled).
    if(layerFor(layerId)?.get('tileCoverage')&&!occluderTimer)occluderTimer=setTimeout(()=>{occluderTimer=0;countAll()},OCCLUDER_THROTTLE_MS)
    if(storedTimers.has(layerId))return
    storedTimers.set(layerId,setTimeout(()=>{storedTimers.delete(layerId);countHere(layerId,{storedOnly:true})},STORED_THROTTLE_MS))
   }
   tileStore.addEventListener('change',onChange);storeSubscriptions.set(layerId,onChange)
  }
  return tileStore
 }

 async function readAll(){
  const layers=layerStorageDefinitions(map);dispatch({type:'layers',layers})
  dispatch({type:'saved',saved:{...store.getState().saved,status:'reading'}})
  for(const {id} of layers)if(tilesFor(id))watchStore(id).load().then(tileStore=>dispatch({type:'tiles',layerId:id,bytes:tileStore.bytes,count:tileStore.count}))
  countAll()
  const [saved,origin]=await Promise.all([readSaved(layers).then(result=>({status:'done',supported:result.supported,total:result.total,rows:Object.fromEntries(result.rows.map(row=>[row.id,row]))}),error=>({status:'error',message:error.message,supported:true,total:null,rows:{}})),Promise.resolve().then(estimate).catch(()=>null)])
  dispatch({type:'saved',saved});dispatch({type:'origin',estimate:origin?{usage:origin.usage,quota:origin.quota}:null})
 }

 function startJob(kind,layerId){
  // A download leaves out tiles hidden under opaque layers above; clearing
  // removes every stored tile of the view.
  const tiles=tilesFor(layerId),region=tileRegion(tiles,viewSnapshot(map),{occlusion:kind==='download'}),here=store.getState().here[layerId]
  if(!tiles||!region)return
  const tileStore=watchStore(layerId),run=kind==='download'?loadOccluders(tiles).then(()=>jobs.download(layerId,{tiles,region,store:tileStore,total:here?.total??0})):jobs.clear(layerId,{tiles,region,store:tileStore,total:here?.stored??0})
  run.catch(error=>dispatch({type:'error',message:`${kind==='download'?'Download':'Clearing'} failed: ${error.message}`}))
 }

 jobs.addEventListener('progress',({detail:{layerId}})=>{
  const job=jobs.job(layerId);if(!job)return
  const {kind,done,total,failed,active,cancelled}=job
  dispatch({type:'job',layerId,job:{kind,done,total,failed,active,cancelled}})
  if(!active&&store.getState().open)countHere(layerId)
 })
 const onView=()=>{if(!store?.getState().open)return;clearTimeout(viewTimer);viewTimer=setTimeout(countAll,VIEW_DEBOUNCE_MS)}
 map.on('moveend',onView);map.on('change:view',onView);map.on('change:size',onView)
 // National layers get their source once their border is loaded; showing,
 // hiding or fading a layer changes which tiles of the layers below it are
 // hidden (layer-tiles.js occluders), so counts follow it too.
 const watchLayer=layer=>{if(layer.getLayers){layer.getLayers().forEach(watchLayer);layer.getLayers().on('add',({element})=>watchLayer(element))}else layer.on(['change:source','change:visible','change:opacity'],onView)}
 map.getLayers().forEach(watchLayer);map.getLayers().on('add',({element})=>{watchLayer(element);onView()})

 // Deletes a layer's saved data (clearSaved decides what may go), then reads again.
 async function clearSavedData(layerId){
  const layers=store.getState().layers,layer=layers.find(item=>item.id===layerId)
  if(!layer||!clearSaved)return
  dispatch({type:'saved',saved:{...store.getState().saved,status:'reading'}})
  try{await clearSaved(layer,layers)}catch(error){dispatch({type:'error',message:`Deleting saved data failed: ${error.message}`})}
  readAll()
 }

 return (action,current)=>{
  store=current
  switch(action.type){
   case 'open':case 'refresh':readAll();break
   case 'close':for(const controller of counting.values())controller.abort();counting.clear();break
   case 'download':startJob('download',action.layerId);break
   case 'clear':startJob('clear',action.layerId);break
   case 'cancel':jobs.cancel(action.layerId);break
   case 'clearSaved':clearSavedData(action.layerId);break
  }
 }
}
