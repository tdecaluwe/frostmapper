// Canvas memory diagnostic (?debugCanvas=1): live canvas pixels, the largest
// canvases and contexts the browser refused (iOS Safari stops allocating
// canvases past its total canvas memory limit). Shown in a small overlay and
// kept on window.__canvasMemory for the console.
// Returns a function that switches it off again.
export function enableCanvasMemoryDiagnostic(){
 const canvases=[],stats={failedContexts:0,peakMB:0,created:0}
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
 const overlay=document.createElement('pre')
 overlay.style.cssText='position:fixed;left:4px;top:4px;z-index:9;margin:0;padding:3px 5px;background:#000c;color:#fff;font:10px/1.3 ui-monospace,monospace;pointer-events:none'
 document.body.append(overlay)
 const measure=()=>{
  let live=0,pixels=0,largest=0
  for(let i=canvases.length-1;i>=0;i--){const canvas=canvases[i].deref();if(!canvas){canvases.splice(i,1);continue}const area=canvas.width*canvas.height;if(area>1){live++;pixels+=area;largest=Math.max(largest,area)}}
  const mb=pixels*4/1048576;stats.peakMB=Math.max(stats.peakMB,mb)
  Object.assign(stats,{live,mb:+mb.toFixed(1),largest:`${Math.round(Math.sqrt(largest))}²`})
  overlay.textContent=`canvas ${stats.mb} MB (peak ${stats.peakMB.toFixed(0)}) · ${live} live · refused ${stats.failedContexts}`
 }
 const timer=setInterval(measure,1000);globalThis.__canvasMemory=stats
 return ()=>{
  clearInterval(timer);overlay.remove();Document.prototype.createElement=create;HTMLCanvasElement.prototype.getContext=getContext
  if(Offscreen)globalThis.OffscreenCanvas=Offscreen
  delete globalThis.__canvasMemory
 }
}
