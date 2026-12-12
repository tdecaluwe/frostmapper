import './storage-panel.js?v=download-wake-status-v1'
import {workerPool} from '../../workers/pool.js?v=responsive-v7'
const USAGE_JOB=new URL('../storage/usage-job.js?v=cost-evict-v1cost-evict-v1cost-evict-v1cost-evict-v1spline-v2',import.meta.url).href
import {levelLocations,withLevelStorage,clearLayerStorage} from '../storage/level-usage.js?v=cost-evict-v1cost-evict-v1responsive-v7'
import {createStore} from '../storage/mvi.js?v=offline-v4'
import {initialState,reducer,storageEffects} from '../storage/storage-model.js?v=download-wake-status-v1'
export {layerStorageDefinitions,storageLayers} from '../storage/layers.js?v=spline-v2'

// The cache overview: a toggle in the navigation bar and the panel view
// (storage-panel.js) of the storage model (storage-model.js). This control
// only connects them: view intents and the toggle dispatch into the store,
// and every new state is handed to the view.
export class StorageUsageControl{
 constructor({target,map,onOpen=()=>{},effects}){
  this.onOpen=onOpen;this.scan=null
  this.store=createStore(reducer,initialState,[effects??storageEffects(map,{readSaved:layers=>this.readSaved(layers),clearSaved:(layer,layers)=>this.clearSaved(layer,layers)})])
  const root=document.createElement('div');root.className='storage-usage-control'
  const button=document.createElement('button');button.id='storage-usage-toggle';button.type='button';button.title='Cached data usage';button.setAttribute('aria-label',button.title);button.setAttribute('aria-expanded','false');button.setAttribute('aria-controls','storage-usage-panel')
  button.innerHTML='<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M4 3h13l4 4v14H3V3z"/><path d="M7 3v6h10V3M7 21v-8h10v8M14 4v3"/></svg>'
  const panel=document.createElement('frost-storage-panel');panel.id='storage-usage-panel';panel.className='storage-usage-panel';panel.hidden=true;panel.setAttribute('role','dialog');panel.setAttribute('aria-labelledby','storage-usage-title')
  root.append(button,panel);target.append(root);Object.assign(this,{root,button,panel})
  button.addEventListener('click',()=>this.opened?this.close():this.open())
  panel.addEventListener('intent',({detail})=>detail.type==='close'?this.close():this.store.dispatch(detail))
  document.addEventListener('pointerdown',event=>{if(this.opened&&!event.composedPath().includes(root))this.close(false)})
  document.addEventListener('keydown',event=>{if(this.opened&&event.key==='Escape'){event.preventDefault();event.stopPropagation();this.close()}})
  this.store.subscribe(state=>this.render(state));this.render(this.store.getState())
 }
 get opened(){return this.store.getState().open}
 render(state){
  this.panel.state=state;this.panel.hidden=!state.open;this.button.setAttribute('aria-expanded',String(state.open))
  if(state.saved.status==='reading')this.panel.setAttribute('aria-busy','true');else this.panel.removeAttribute('aria-busy')
 }
 open(){this.onOpen();this.store.dispatch({type:'open'});this.panel.updateComplete.then(()=>this.panel.focusHeading())}
 close(restoreFocus=true){this.store.dispatch({type:'close'});this.scan?.cancel();this.scan=null;if(restoreFocus)this.button.focus({preventScroll:true})}
 // Deletes a layer's saved data after asking; data other layers use stays.
 async clearSaved(layer,layers){
  if(!confirm(`Delete the saved ${layer.label} data? Data other layers also use is kept.`))return
  await clearLayerStorage(layer,layers)
 }
 // IndexedDB payloads are scanned by the worker pool, only while the overview
 // is open: the layers' stores and the stores of the tile levels they reach.
 async readSaved(layers){
  // Pending records of use are written first: the scan reads IndexedDB.
  await Promise.all(levelLocations(layers).map(({level})=>level.graph.store?.flush?.().catch(()=>{})))
  const located=levelLocations(layers),payload={layers:layers.map(({id,label,stores})=>({id,label,stores})),levels:located.map(item=>item.location)}
  const combine=({stores,levels})=>{const usage=new Map(located.map((item,i)=>[item.level,levels[i]]));return withLevelStorage(stores,layers,level=>usage.has(level)?usage.get(level):level.storageUsage())}
  if(!globalThis.Worker){const {run}=await import('../storage/usage-job.js?v=cost-evict-v1cost-evict-v1cost-evict-v1cost-evict-v1spline-v2');return combine((await run(payload)).result)}
  this.scan?.cancel()
  const scan=this.scan=workerPool().submit({module:USAGE_JOB,payload,priority:'interactive'})
  try{return await combine(await scan.promise)}
  // A scan cancelled by closing (or a newer scan) reports nothing.
  catch(error){if(error?.name==='AbortError')return new Promise(()=>{});throw new Error('Cached data could not be read.')}
  finally{if(this.scan===scan)this.scan=null}
 }
}
