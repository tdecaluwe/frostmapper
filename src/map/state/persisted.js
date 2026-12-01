// App state kept across starts (localStorage, one JSON record): the view and
// each layer's settings. Owners register a key with `read()` (current state
// as plain data) and `apply(state)` (restore it); a saved state is applied on
// registration. Saving reads every registered owner, debounced after
// `changed()` and immediately when the page is hidden, so state set
// programmatically is kept too. Keys of owners not registered this session
// are kept as they were.
const KEY='frostmapper.state.v1',SAVE_MS=300
let stored={}
try{stored=JSON.parse(localStorage.getItem(KEY))??{}}catch{stored={}}
const owners=new Map()
let timer=0

export function savedState(key){return stored[key]}
/** Registers `key`; returns `changed()` to call when its state changes. */
export function persist(key,{read,apply}){
 owners.set(key,read)
 if(stored[key]!==undefined&&apply){try{apply(stored[key])}catch(error){console.warn(`Saved state of ${key} not restored:`,error)}}
 return changed
}
export function changed(){clearTimeout(timer);timer=setTimeout(saveNow,SAVE_MS)}
export function saveNow(){
 clearTimeout(timer);timer=0
 const next={...stored}
 for(const [key,read] of owners){try{const value=read();if(value!==undefined)next[key]=value}catch{}}
 stored=next
 try{localStorage.setItem(KEY,JSON.stringify(next))}catch{}
}
// Save when the page goes away (only in a page: modules also load in Node tests).
globalThis.addEventListener?.('pagehide',saveNow)
globalThis.document?.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden')saveNow()})

/** A layer checkbox: restores and saves whether it is on, plus `extra`
 * ({read,apply}) settings. Restoring goes through the input's own change
 * handler, so the layer reacts as if clicked. */
export function persistToggle(key,input,{layer,extra}={}){
 const save=persist(key,{
  read:()=>({visible:input.checked,...extra?.read?.()}),
  apply:state=>{
   extra?.apply?.(state)
   if(typeof state.visible==='boolean'&&state.visible!==input.checked){input.checked=state.visible;input.dispatchEvent(new Event('change'))}
  }
 })
 input.addEventListener('change',save);layer?.on('change:visible',save)
 return save
}
