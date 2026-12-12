import {LitElement,html,css,svg,nothing} from 'lit'
import {formatStorageBytes} from '../storage/usage.js?v=cost-evict-v1cost-evict-v1spline-v2'

// View of the storage overview (storage-model.js): renders state and emits
// intents as `intent` events ({detail:{type,layerId}}); it keeps no state.

const ICONS={
 download:svg`<path d="M12 5v9m-4-4 4 4 4-4M6 18h12"/>`,
 stop:svg`<rect x="8.5" y="8.5" width="7" height="7" rx="1" fill="currentColor" stroke="none"/>`,
 clear:svg`<path d="M6.5 8h11M10 8V6h4v2m-6 0 .8 10h6.4L16 8M11 11v4m2-4v4"/>`,
 erase:svg`<ellipse cx="11" cy="6.5" rx="6" ry="2.5"/><path d="M5 6.5v9c0 1.4 2.7 2.5 6 2.5M17 6.5v4.5M15 15l5 5m0-5-5 5"/>`
}
const RING=2*Math.PI*10.5

/** Icon button with an optional circular progress ring (0–1; null: none). */
export class ProgressButton extends LitElement{
 static properties={icon:{},label:{},progress:{type:Number},disabled:{type:Boolean,reflect:true}}
 static styles=css`
  :host{display:inline-block}
  button{position:relative;display:grid;place-items:center;width:var(--size,32px);height:var(--size,32px);margin:0;padding:0;border:0;border-radius:50%;background:none;color:inherit;cursor:pointer}
  button:hover:not(:disabled){background:#e8eef0}
  button:focus-visible{outline:2px solid #2a6f8f;outline-offset:1px}
  button:disabled{opacity:.4;cursor:default}
  svg{grid-area:1/1;width:24px;height:24px;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
  .track{stroke:#dce3e6;stroke-width:2}
  .bar{stroke:#2a6f8f;stroke-width:2;transform:rotate(-90deg);transform-origin:12px 12px;transition:stroke-dashoffset .2s}
 `
 render(){
  const ring=this.progress==null?nothing:svg`<circle class="track" cx="12" cy="12" r="10.5"/><circle class="bar" cx="12" cy="12" r="10.5" stroke-dasharray=${RING} stroke-dashoffset=${RING*(1-Math.max(0,Math.min(1,this.progress)))}/>`
  return html`<button type="button" part="button" title=${this.label} aria-label=${this.label} ?disabled=${this.disabled}><svg viewBox="0 0 24 24" aria-hidden="true">${ring}${ICONS[this.icon]}</svg></button>`
 }
}
customElements.define('frost-progress-button',ProgressButton)

const percent=(part,whole)=>whole>0?Math.min(100,Math.floor(part/whole*100)):0

export class StoragePanel extends LitElement{
 static properties={state:{attribute:false}}
 static styles=css`
  :host{display:block;box-sizing:border-box;font:12px/1.4 system-ui;color:#263d48}
  header{display:flex;align-items:center;justify-content:space-between;gap:.5rem}
  h2{margin:0;font-size:14px;font-weight:600}
  .close{min-width:36px;min-height:36px;padding:0;border:0;background:none;color:inherit;font-size:18px;cursor:pointer}
  [role=table]{--size:32px;--row-height:36px;font-size:11px}
  [role=row]{display:grid;grid-template-columns:minmax(0,1fr) 6.6em 6.4em calc(3 * var(--size) + 4px);height:var(--row-height)}
  [role=row]:first-child{height:24px}
  [role=row]>*{display:flex;min-width:0;align-items:center;justify-content:flex-end;padding:0 .2rem;border-bottom:1px solid #dce3e6;font-variant-numeric:tabular-nums;white-space:nowrap}
  [role=row]>:first-child{justify-content:flex-start;white-space:normal}
  [role=columnheader]{font-weight:600}
  .layer-name{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;overflow-wrap:anywhere;line-height:1.22}
  .here{flex-direction:column;align-items:flex-end;justify-content:center}
  .here small{color:#56646b;font-size:10px}
  [role=row]>.actions{display:grid;grid-template-columns:repeat(3,var(--size));grid-template-rows:var(--size);align-content:center;justify-content:end;gap:2px;padding:0}
  .actions .download{grid-area:1/1}
  .actions .clear{grid-area:1/2}
  .actions .erase{grid-area:1/3}
  .status{margin:.25rem 0;color:#56646b}
  .status:empty{display:none}
  .error{color:#a33625}
  .total{margin:.5rem 0;font-weight:600}
  .note{margin:.4rem 0;color:#56646b;font-size:10px}
  .visually-hidden{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
  footer{display:flex;justify-content:flex-end}
  footer button{min-height:32px;padding:3px 8px;border:1px solid #cad7dc;border-radius:3px;background:#fff;color:inherit;font:12px system-ui;cursor:pointer}
  @media(pointer:coarse){[role=table]{--size:40px;--row-height:44px}.close{min-width:44px;min-height:44px}footer button{min-height:40px}}
 `
 intent(type,layerId,event){if(event?.currentTarget?.disabled)return;this.dispatchEvent(new CustomEvent('intent',{detail:{type,layerId},bubbles:true,composed:true}))}
 focusHeading(){this.renderRoot.querySelector('h2')?.focus({preventScroll:true})}
 render(){
  const state=this.state;if(!state)return nothing
  const {saved}=state,busy=saved.status==='reading'
  let total=saved.total
  if(total!=null)for(const {bytes} of Object.values(state.tiles))total+=bytes
  const wakeStatus=state.wakeLock==='held'?'Keeping the screen awake during downloads.':
   state.wakeLock==='unavailable'?'Screen wake lock is unavailable. Check Auto-Lock and Low Power Mode.':''
  const status=state.error?'':busy?'Reading cached data…':!saved.supported?'IndexedDB is unavailable in this browser.':saved.status==='error'?saved.message:Object.values(saved.rows).some(row=>!row.available)?'Some cached data could not be read.':total===0?'No map data is saved yet.':''
  return html`
   <header><h2 id="storage-usage-title" tabindex="-1">Cached data</h2><button class="close" type="button" title="Close cache overview" aria-label="Close cache overview" @click=${()=>this.intent('close')}>×</button></header>
   <p class="status" role="status">${status}</p>${state.error?html`<p class="status error" role="alert">${state.error}</p>`:nothing}
   <p class="status" role="status">${wakeStatus}</p>
   <div role="table" aria-label="Cached data by layer">
    <div role="row"><span role="columnheader">Layer</span><span role="columnheader">Saved data</span><span role="columnheader">Offline here</span><span role="columnheader"><span class="visually-hidden">Actions</span></span></div>
    ${state.layers.map(layer=>this.row(layer))}
   </div>
   <p class="total">Total saved data: ${formatStorageBytes(total)}</p>
   ${state.origin&&Number.isFinite(state.origin.usage)?html`<p class="note">Browser estimate for this origin: ${formatStorageBytes(state.origin.usage)}${Number.isFinite(state.origin.quota)?` / ${formatStorageBytes(state.origin.quota)} quota`:''}. Includes other site storage.</p>`:nothing}
   <p class="note">Saved data: IndexedDB payloads and downloaded tiles; database overhead and the browser's own caches are excluded. Offline here: share of the tiles of the current view, through zoom 16 and within the layer's borders, that are stored for offline use.</p>
   <footer><button type="button" title="Refresh cache usage" aria-label="Refresh cache usage" ?disabled=${busy} @click=${()=>this.intent('refresh')}>Refresh</button></footer>`
 }
 row({id,label}){
  const state=this.state,saved=state.saved.rows[id],tiles=state.tiles[id],here=state.here[id],job=state.jobs[id]
  const savedBytes=saved?.available===false?null:(saved?.bytes??0)+(tiles?.bytes??0)
  const active=job?.active?job:null,offline=here&&!here.none
  let cell=html`—`,title=here?.none?'No offline tiles for this layer':here?'No tiles of this layer in the current view':'Counting tiles…'
  if(offline&&here.total>0){
   const size=formatStorageBytes(here.bytes),about=here.exact?'':'about '
   cell=html`<span>${percent(here.stored,here.total)} %</span><small>of ${here.exact?'':'~'}${size}</small>`
   title=`${(here.stored??0).toLocaleString()} of ${about}${here.total.toLocaleString()} tiles stored (about ${size} in all)`
  }
  const complete=offline&&here.exact&&here.total>0&&here.stored>=here.total
  const downloading=active?.kind==='download',clearing=active?.kind==='clear'
  const progress=active?(active.total?active.done/active.total:0):null
  const failed=job&&!job.active&&job.failed?`; ${job.failed.toLocaleString()} tiles failed in the last download`:''
  return html`<div role="row" data-layer=${id}>
   <span role="rowheader" title=${label}><span class="layer-name">${label}</span></span>
   <span role="cell" class="bytes" title=${saved?.levels?saved.levels.map(level=>`${level.name}: ${formatStorageBytes(level.bytes??NaN)}${level.shared?' (shared with other layers)':''}`).join('\n'):nothing}>${formatStorageBytes(savedBytes)}</span>
   <span role="cell" class="here" title=${title+failed}>${cell}</span>
   <span role="cell" class="actions">
    ${offline&&(here.total>0||downloading)?html`<frost-progress-button class="download" icon=${downloading?'stop':'download'} .progress=${downloading?progress:null} ?disabled=${!downloading&&(complete||clearing)}
      label=${downloading?`Cancel download of ${label} (${(active.done).toLocaleString()} of ${active.total.toLocaleString()} tiles)`:complete?`${label} is stored for the current view`:`Download ${label} for the current view`}
      @click=${event=>this.intent(downloading?'cancel':'download',id,event)}></frost-progress-button>`:nothing}
    ${saved?.levels&&saved.bytes>0?html`<frost-progress-button class="erase" icon="erase" ?disabled=${state.saved.status==='reading'}
      label=${`Delete the saved ${label} data (kept where other layers use it)`}
      @click=${event=>this.intent('clearSaved',id,event)}></frost-progress-button>`:nothing}
    ${offline&&((here.removable??here.stored)>0||clearing)?html`<frost-progress-button class="clear" icon=${clearing?'stop':'clear'} .progress=${clearing?progress:null} ?disabled=${downloading}
      label=${clearing?`Cancel clearing ${label}`:`Remove the stored ${label} tiles of the current view`}
      @click=${event=>this.intent(clearing?'cancel':'clear',id,event)}></frost-progress-button>`:nothing}
   </span>
  </div>`
 }
}
customElements.define('frost-storage-panel',StoragePanel)
