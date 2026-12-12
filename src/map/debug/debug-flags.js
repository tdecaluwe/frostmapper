// The debug tools (the bug menu in the toolbar, debug-menu.js): each is on when its URL parameter is 1
// (?debugBands=1) or when the menu has switched it on (kept in localStorage).
export const DEBUG_FLAGS=[
 {name:'debugBands',label:'Spline triangles and tile passes',hint:'blue certified, orange measured; per tile: zoom:loaded/total, m = masked'},
 {name:'debugZoom',label:'Source zoom overlay',hint:'every source tile as a colour per zoom, over the map at 30%'},
 {name:'debugTiles',label:'Replace the OpenTopoMap tiles by zoom tiles',hint:'no requests, flat colour per zoom with z/x/y'},
 {name:'debugCanvas',label:'Canvas memory diagnostic',hint:'logs the canvases the page holds'}
]
const KEY='frostmapper.debug.'
const storage=()=>{try{return globalThis.localStorage}catch{return null}}
export function debugFlag(name){
 if(new URL(globalThis.location?.href??'http://localhost/').searchParams.get(name)==='1')return true
 try{return storage()?.getItem(KEY+name)==='1'}catch{return false}
}
export function setDebugFlag(name,on){try{on?storage()?.setItem(KEY+name,'1'):storage()?.removeItem(KEY+name)}catch{}}
/** Whether the bug menu is shown (revealed by the gesture, again to hide it). */
export const debugMenuShown=()=>{try{return storage()?.getItem(KEY+'menu')==='1'}catch{return false}}
export function showDebugMenu(on){try{on?storage()?.setItem(KEY+'menu','1'):storage()?.removeItem(KEY+'menu')}catch{}}
