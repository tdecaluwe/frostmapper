import {DEBUG_FLAGS,debugSetting,setDebugFlag,debugActive,setDebugActive} from '../debug/debug-flags.js?v=debug-menu-v4'

// The bug menu: the debug tools as switches, in the toolbar's menus but hidden. Debug mode is switched by pressing the
// © button for five seconds (again to switch it off); it lasts a week, and the tools keep their settings meanwhile off.
// Tools are read at start, so a changed switch or mode shows a reload button; nothing reloads by itself.
const HOLD_MS=5000
export function attachDebugMenu(){
 const menu=document.querySelector('#menu-debug'),list=document.querySelector('#layers-debug'),target=document.querySelector('.ol-attribution button')
 if(!menu||!list)return
 menu.hidden=!debugActive()
 const reload=document.createElement('button');reload.type='button';reload.textContent='Reload to apply';reload.hidden=true;reload.addEventListener('click',()=>location.reload())
 for(const {name,label,hint} of DEBUG_FLAGS){
  const row=document.createElement('label'),input=document.createElement('input'),text=document.createElement('span')
  input.type='checkbox';input.checked=debugSetting(name);text.textContent=label;row.title=hint
  input.addEventListener('change',()=>{setDebugFlag(name,input.checked);reload.hidden=false})
  row.append(input,text);list.append(row)
 }
 list.append(reload)
 if(!target)return
 let timer=0,fired=false
 const cancel=()=>{clearTimeout(timer);timer=0}
 target.addEventListener('pointerdown',()=>{fired=false;cancel();timer=setTimeout(()=>{fired=true;setDebugActive(!debugActive());menu.hidden=!debugActive();if(menu.hidden)menu.open=false;reload.hidden=false;globalThis.dispatchEvent(new Event('frostmapper:debug'))},HOLD_MS)})
 for(const type of ['pointerup','pointercancel','pointerleave'])target.addEventListener(type,cancel)
 target.addEventListener('contextmenu',event=>event.preventDefault())
 target.addEventListener('click',event=>{if(fired){fired=false;event.stopImmediatePropagation();event.preventDefault()}},true)
}
