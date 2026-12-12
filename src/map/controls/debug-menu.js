import {DEBUG_FLAGS,debugFlag,setDebugFlag,debugMenuShown,showDebugMenu} from '../debug/debug-flags.js?v=debug-menu-v1'

// The bug menu: the debug tools as switches, in the toolbar's menus but hidden. Five quick taps on the scale bar
// show it (and hide it again); it stays as it was left. A switch reloads the page, which reads it at start.
const TAPS=5,WITHIN_MS=2500
export function attachDebugMenu(){
 const menu=document.querySelector('#menu-debug'),list=document.querySelector('#layers-debug'),target=document.querySelector('#scale-bar')
 if(!menu||!list)return
 menu.hidden=!debugMenuShown()
 for(const {name,label,hint} of DEBUG_FLAGS){
  const row=document.createElement('label'),input=document.createElement('input'),text=document.createElement('span')
  input.type='checkbox';input.checked=debugFlag(name);text.textContent=label;row.title=hint
  input.addEventListener('change',()=>{setDebugFlag(name,input.checked);location.reload()})
  row.append(input,text);list.append(row)
 }
 let taps=[]
 target?.addEventListener('pointerdown',()=>{
  const now=performance.now();taps=taps.filter(t=>now-t<WITHIN_MS);taps.push(now)
  if(taps.length<TAPS)return
  taps=[];menu.hidden=!menu.hidden;showDebugMenu(!menu.hidden);if(menu.hidden)menu.open=false
 })
}
