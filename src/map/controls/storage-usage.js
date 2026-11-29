import './storage-panel.js?v=offline-v4'
import {createStore} from '../storage/mvi.js?v=offline-v4'
import {initialState,reducer,storageEffects} from '../storage/storage-model.js?v=offline-v4'
export {layerStorageDefinitions,storageLayers} from '../storage/layers.js?v=offline-v4'

// The cache overview: a toggle in the navigation bar and the panel view
// (storage-panel.js) of the storage model (storage-model.js). This control
// only connects them: view intents and the toggle dispatch into the store,
// and every new state is handed to the view.
export class StorageUsageControl{
 constructor({target,map,onOpen=()=>{},effects}){
  this.onOpen=onOpen;this.worker=null;this.sequence=0
  this.store=createStore(reducer,initialState,[effects??storageEffects(map,{readSaved:layers=>this.readSaved(layers)})])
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
 close(restoreFocus=true){this.store.dispatch({type:'close'});this.worker?.terminate();this.worker=null;if(restoreFocus)this.button.focus({preventScroll:true})}
 // IndexedDB payloads are scanned in a worker, only while the overview is open.
 async readSaved(layers){
  const id=++this.sequence
  if(!globalThis.Worker){const {inspectLayerStorage}=await import('../storage/usage.js');return inspectLayerStorage(layers)}
  this.worker?.terminate();const worker=this.worker=new Worker(new URL('../storage/usage-worker.js',import.meta.url),{type:'module'})
  return new Promise((resolve,reject)=>{
   const finish=()=>{worker.terminate();if(this.worker===worker)this.worker=null}
   worker.onmessage=({data})=>{if(data.id!==id)return;finish();if(data.error)reject(new Error(data.error));else resolve(data.result)}
   worker.onerror=()=>{finish();reject(new Error('Cached data could not be read.'))}
   worker.postMessage({id,layers})
  })
 }
}
