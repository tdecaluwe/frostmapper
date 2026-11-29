import {formatStorageBytes} from '../storage/usage.js'
import {tilePlan} from '../../offline/tile-plan.js?v=offline-maps-v2'
import {tileDownloads,cachedTileUrls,cachedTileBytes} from '../../offline/tile-downloads.js?v=offline-maps-v1'
const node=(tag,text,className)=>{const element=document.createElement(tag);if(text!==undefined)element.textContent=text;if(className)element.className=className;return element}
export function layerStorageDefinitions(map){
 const result=new Map()
 function visit(layer){
  if(layer.getLayers){for(const child of layer.getLayers().getArray())visit(child);return}
  const label=layer.get('storageLabel');if(!label)return
  const id=layer.get('storageId')??label,stores=layer.get('storageStores')??[]
  if(!result.has(id))result.set(id,{id,label,stores:[]})
  for(const spec of stores)if(!result.get(id).stores.some(item=>item.database===spec.database&&item.store===spec.store))result.get(id).stores.push(spec)
 }
 for(const layer of map.getLayers().getArray())visit(layer)
 return [...result.values()]
}
/** Map layers by storage id (the same ids as layerStorageDefinitions). */
export function storageLayers(map){
 const result=new Map()
 const visit=layer=>{if(layer.getLayers){for(const child of layer.getLayers().getArray())visit(child);return}const label=layer.get('storageLabel');if(label&&!result.has(layer.get('storageId')??label))result.set(layer.get('storageId')??label,layer)}
 for(const layer of map.getLayers().getArray())visit(layer)
 return result
}
/** Saved data per layer, plus offline tiles: how much of the current view is
 * stored (doubling as download progress) and a download for that view.
 * Workers scan IndexedDB payloads only while requested by the user. */
export class StorageUsageControl{
 constructor({target,map,getLayers,onOpen=()=>{},downloads=tileDownloads}){
  Object.assign(this,{target,map,getLayers,onOpen,downloads});this.worker=null;this.sequence=0;this.opened=false;this.offline=new Map()
  downloads.addEventListener('progress',({detail})=>this.downloadProgress(detail.layerId))
  const root=node('div',undefined,'storage-usage-control'),button=node('button');button.id='storage-usage-toggle';button.type='button';button.title='Cached data usage';button.setAttribute('aria-label',button.title);button.setAttribute('aria-expanded','false');button.setAttribute('aria-controls','storage-usage-panel')
  button.innerHTML='<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M4 3h13l4 4v14H3V3z"/><path d="M7 3v6h10V3M7 21v-8h10v8M14 4v3"/></svg>'
  const panel=node('section',undefined,'storage-usage-panel');panel.id='storage-usage-panel';panel.hidden=true;panel.setAttribute('role','dialog');panel.setAttribute('aria-labelledby','storage-usage-title')
  const header=node('div',undefined,'storage-usage-header'),heading=node('h2','Cached data');heading.id='storage-usage-title';heading.tabIndex=-1
  const close=node('button','×','storage-usage-close');close.type='button';close.title='Close cache overview';close.setAttribute('aria-label',close.title);header.append(heading,close)
  const status=node('p','', 'storage-usage-status');status.setAttribute('role','status')
  const table=node('table'),thead=node('thead'),tr=node('tr');for(const text of ['Layer','Saved data','Offline here','']){const th=node('th',text);th.scope='col';tr.append(th)}tr.lastChild.append(node('span','Download','visually-hidden'));thead.append(tr);const tbody=node('tbody');table.append(thead,tbody)
  const total=node('p',undefined,'storage-usage-total'),origin=node('p',undefined,'storage-usage-origin');origin.hidden=true
  const note=node('p','Saved data: IndexedDB payloads and downloaded tiles; database overhead and the browser\'s own caches are excluded. Offline here: share of the tiles overlapping the current view, at every zoom, that are stored for offline use.','storage-usage-note')
  const footer=node('div',undefined,'storage-usage-footer'),refresh=node('button','Refresh');refresh.type='button';refresh.title='Refresh cache usage';refresh.setAttribute('aria-label',refresh.title);footer.append(refresh)
  panel.append(header,status,table,total,origin,note,footer);root.append(button,panel);target.append(root)
  Object.assign(this,{root,button,panel,status,tbody,total,origin,refreshButton:refresh,heading})
  button.addEventListener('click',()=>this.opened?this.close():this.open());close.addEventListener('click',()=>this.close());refresh.addEventListener('click',()=>this.refresh())
  document.addEventListener('pointerdown',event=>{if(this.opened&&!root.contains(event.target))this.close(false)})
  document.addEventListener('keydown',event=>{if(this.opened&&event.key==='Escape'){event.preventDefault();event.stopPropagation();this.close()}})
 }
 open(){this.onOpen();this.opened=true;this.panel.hidden=false;this.button.setAttribute('aria-expanded','true');this.heading.focus({preventScroll:true});this.refresh()}
 close(restoreFocus=true){this.opened=false;this.panel.hidden=true;this.button.setAttribute('aria-expanded','false');this.sequence++;this.worker?.terminate();this.worker=null;if(restoreFocus)this.button.focus({preventScroll:true})}
 async read(layers,id){
  if(!globalThis.Worker){const {inspectLayerStorage}=await import('../storage/usage.js');return inspectLayerStorage(layers)}
  this.worker?.terminate();this.worker=new Worker(new URL('../storage/usage-worker.js',import.meta.url),{type:'module'})
  return new Promise((resolve,reject)=>{
   const worker=this.worker
   const finish=()=>{worker.terminate();if(this.worker===worker)this.worker=null}
   worker.onmessage=({data})=>{if(data.id!==id)return;finish();if(data.error)reject(new Error(data.error));else resolve(data.result)}
   worker.onerror=()=>{finish();reject(new Error('Cached data could not be read.'))}
   worker.postMessage({id,layers})
  })
 }
 async refresh(){
  const id=++this.sequence;this.refreshButton.disabled=true;this.status.textContent='Reading cached data…';this.panel.setAttribute('aria-busy','true')
  try{
   const layers=storageLayers(this.map)
   const offline=new Map([...layers].map(([layerId])=>[layerId,{}]))
   const [result,estimate]=await Promise.all([
    this.read(this.getLayers(),id),
    Promise.resolve().then(()=>navigator.storage?.estimate?.()).catch(()=>null),
    ...[...offline].map(async([layerId,entry])=>{
     // Size estimates use this layer's measured tile size once enough tiles are stored.
     entry.tiles=await cachedTileBytes(layerId).catch(()=>({bytes:0,count:0}))
     entry.plan=tilePlan(layers.get(layerId),this.map,{averageBytes:entry.tiles.count>=20?entry.tiles.bytes/entry.tiles.count:undefined})
     if(entry.plan?.urls){const stored=await cachedTileUrls(layerId).catch(()=>new Set());entry.available=entry.plan.urls.reduce((n,url)=>n+(stored.has(url)?1:0),0)}
    })
   ])
   if(id!==this.sequence||!this.opened)return
   this.offline=offline;this.tbody.replaceChildren()
   let total=result.total
   for(const row of result.rows){
    const entry=offline.get(row.id)??{},tileBytes=entry.tiles?.bytes??0;total+=tileBytes
    const tr=node('tr');tr.dataset.layer=row.id;const label=node('th',row.label);label.scope='row'
    const bytes=node('td',formatStorageBytes(row.bytes+tileBytes)),availability=node('td',undefined,'storage-usage-offline'),action=node('td'),button=node('button','Download');button.type='button'
    button.addEventListener('click',()=>this.download(row.id))
    action.append(button);tr.append(label,bytes,availability,action);this.tbody.append(tr)
    Object.assign(entry,{label:row.label,availability,button});offline.set(row.id,entry);this.renderOffline(row.id)
   }
   this.total.textContent=`Total saved data: ${formatStorageBytes(total)}`
   this.status.textContent=!result.supported?'IndexedDB is unavailable in this browser.':result.rows.some(row=>!row.available)?'Some cached data could not be read.':total===0?'No map data is saved yet.':''
   this.origin.hidden=!Number.isFinite(estimate?.usage)
   if(!this.origin.hidden)this.origin.textContent=`Browser estimate for this origin: ${formatStorageBytes(estimate.usage)}${Number.isFinite(estimate.quota)?` / ${formatStorageBytes(estimate.quota)} quota`:''}. Includes other site storage.`
  }catch(error){if(id===this.sequence&&this.opened)this.status.textContent=error.message||'Cached data could not be read.'}
  finally{if(id===this.sequence){this.refreshButton.disabled=false;this.panel.removeAttribute('aria-busy')}}
 }
 renderOffline(layerId){
  const entry=this.offline.get(layerId);if(!entry?.availability)return
  const {plan,availability,button,label}=entry,state=this.downloads.state(layerId)
  // Touch devices show no tooltips: the size is shown in the cell itself.
  const show=(text,detail,title)=>{availability.replaceChildren(text,...(detail?[node('small',detail)]:[]));availability.title=title}
  button.setAttribute('aria-label',`Download ${label} for the current view`);button.title=button.getAttribute('aria-label')
  if(!plan||!plan.total){show('—','',plan?'No tiles of this layer in the current view':'No offline tiles for this layer');button.hidden=true;return}
  button.hidden=false
  const zooms=`zoom ${plan.minZoom}–${plan.maxZoom}`,size=formatStorageBytes(plan.estimatedBytes)
  if(plan.tooLarge){show('Too large',`over ${formatStorageBytes(plan.budgetBytes)}`,`More than ${formatStorageBytes(plan.budgetBytes)} to download (over ${plan.total.toLocaleString()} tiles at ${zooms}); zoom in to download.`);button.disabled=true;return}
  const done=state?.active?state.done:entry.available??0,percent=Math.floor(done/plan.total*100)
  show(`${percent} %`,`of ${size}`,`${done.toLocaleString()} of ${plan.total.toLocaleString()} tiles at ${zooms} (about ${size} in all)${state?.failed?`; ${state.failed.toLocaleString()} failed`:''}`)
  button.textContent=state?.active?'Downloading…':'Download'
  button.disabled=!!state?.active||done>=plan.total
 }
 download(layerId){
  const plan=this.offline.get(layerId)?.plan
  if(!plan||plan.tooLarge)return
  this.downloads.start(layerId,plan).catch(error=>{this.status.textContent=`Download failed: ${error.message}`})
 }
 downloadProgress(layerId){
  if(!this.opened)return
  const state=this.downloads.state(layerId)
  // Recount stored tiles and sizes once a download ends.
  if(state&&!state.active)this.refresh();else this.renderOffline(layerId)
 }
}
