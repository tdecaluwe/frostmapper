// Canvas memory diagnostic: the live canvas pixels, how many canvases are alive and how many contexts the browser
// refused (iOS Safari stops allocating canvases past its total canvas memory limit). Written once a second into
// `output` (the bug menu's readout) and kept on window.__canvasMemory for the console. Only canvases made after it
// starts are counted, plus the ones in the page then. Returns a function that stops it.
export function enableCanvasMemoryDiagnostic(output){
 const canvases=[...document.querySelectorAll('canvas')].map(canvas=>new WeakRef(canvas)),stats={failedContexts:0,peakMB:0,created:0}
 const create=Document.prototype.createElement
 Document.prototype.createElement=function(tag,...rest){
  const element=create.call(this,tag,...rest)
  if(String(tag).toLowerCase()==='canvas'){canvases.push(new WeakRef(element));stats.created++}
  return element
 }
 const Offscreen=globalThis.OffscreenCanvas
 if(Offscreen){globalThis.OffscreenCanvas=class extends Offscreen{constructor(...args){super(...args);canvases.push(new WeakRef(this));stats.created++}}}
 const getContext=HTMLCanvasElement.prototype.getContext
 HTMLCanvasElement.prototype.getContext=function(...args){
  const context=getContext.apply(this,args)
  if(!context&&this.width*this.height>0){stats.failedContexts++;console.warn('Canvas context refused',this.width,this.height)}
  return context
 }
 const measure=()=>{
  let live=0,pixels=0,largest=0
  for(let i=canvases.length-1;i>=0;i--){const canvas=canvases[i].deref();if(!canvas){canvases.splice(i,1);continue}const area=canvas.width*canvas.height;if(area>1){live++;pixels+=area;largest=Math.max(largest,area)}}
  const mb=pixels*4/1048576;stats.peakMB=Math.max(stats.peakMB,mb)
  Object.assign(stats,{live,mb:+mb.toFixed(1),largest:`${Math.round(Math.sqrt(largest))}²`})
  output.textContent=`Canvas memory ${stats.mb} MB (peak ${stats.peakMB.toFixed(0)}) · ${live} canvases · ${stats.failedContexts} refused`
 }
 const timer=setInterval(measure,1000);globalThis.__canvasMemory=stats
 return ()=>{
  clearInterval(timer);output.textContent='';Document.prototype.createElement=create;HTMLCanvasElement.prototype.getContext=getContext
  if(Offscreen)globalThis.OffscreenCanvas=Offscreen
  delete globalThis.__canvasMemory
 }
}
