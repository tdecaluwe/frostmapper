// The debug tools (the bug menu in the toolbar, debug-menu.js, shown while debug mode is on).
export const DEBUG_FLAGS=[
 {name:'debugBands',label:'Spline triangles',hint:'blue certified, orange measured'},
 {name:'debugTargets',label:'Target tiles and their source passes',hint:'outline and label per tile: z/x/y state, then per source zoom loaded/total, m = masked'},
 {name:'debugZoom',label:'Source zoom overlay',hint:'every source tile as a colour per zoom, over the map at 30%'},
 {name:'debugTiles',label:'Replace the OpenTopoMap tiles by zoom tiles',hint:'no requests, flat colour per zoom with z/x/y'},
 {name:'debugCanvas',label:'Canvas memory diagnostic',hint:'logs the canvases the page holds'}
]
const KEY='frostmapper.debug.',WEEK_MS=7*24*3600*1000
const storage=()=>{try{return globalThis.localStorage}catch{return null}}
/** Debug mode is on from its gesture until a week later; the tool settings below are kept while it is off. */
export function debugActive(){
 try{const since=Number(storage()?.getItem(KEY+'since'));return since>0&&Date.now()-since<WEEK_MS}catch{return false}
}
export function setDebugActive(on){try{on?storage()?.setItem(KEY+'since',String(Date.now())):storage()?.removeItem(KEY+'since')}catch{}}
/** A tool is on by its URL parameter (?debugBands=1), or by the menu's saved setting while debug mode is on. */
export function debugFlag(name){
 if(new URL(globalThis.location?.href??'http://localhost/').searchParams.get(name)==='1')return true
 try{return debugActive()&&storage()?.getItem(KEY+name)==='1'}catch{return false}
}
/** The saved setting, whether or not debug mode is on. */
export function debugSetting(name){try{return storage()?.getItem(KEY+name)==='1'}catch{return false}}
export function setDebugFlag(name,on){try{on?storage()?.setItem(KEY+name,'1'):storage()?.removeItem(KEY+name)}catch{}}
