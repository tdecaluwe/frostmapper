// Registers the offline service worker (../../sw.js, scoped to the app root)
// and, once the page has loaded, hands it the files fetched before it took
// control, so the very first visit is already enough to start offline.
// index.html raises the resource-timing buffer (default 250 entries) before
// the module graph loads, so the list of loaded files is complete.
export function enableOfflineStart({delayMs=2000}={}){
 if(!('serviceWorker' in navigator))return
 reportOnline()
 const root=new URL('../../',import.meta.url)
 // Registering checks for a newer worker: offline, the running one is enough.
 const registered=navigator.onLine===false&&navigator.serviceWorker.controller?Promise.resolve():navigator.serviceWorker.register(new URL('sw.js',root),{scope:root.href})
 registered.then(()=>navigator.serviceWorker.ready).then(registration=>{
  const send=()=>precacheLoaded(registration)
  if(document.readyState==='complete')setTimeout(send,delayMs)
  else addEventListener('load',()=>setTimeout(send,delayMs),{once:true})
 }).catch(error=>console.warn('Offline start unavailable:',error))
}

// The service worker sends nothing to the network while the device is offline (a
// phone shows a message for every such attempt). Its own navigator.onLine can lag
// behind the page's, so the page reports its value whenever it may have changed.
function reportOnline(){
 const report=()=>navigator.serviceWorker.controller?.postMessage({type:'online',online:navigator.onLine!==false})
 for(const type of ['online','offline','pageshow'])addEventListener(type,report)
 document.addEventListener('visibilitychange',report)
 navigator.serviceWorker.addEventListener('controllerchange',report)
 navigator.serviceWorker.addEventListener('message',({data})=>{if(data?.type==='report-online')report()})
 navigator.serviceWorker.startMessages?.()
 report()
}

/** Hands the service worker more files to keep: those a worker loaded, which
 * the page's resource timing does not list (e.g. remote-spline.js's worker). */
export function precacheFiles(urls){
 if(!('serviceWorker' in navigator)||!urls?.length)return
 navigator.serviceWorker.ready.then(registration=>registration.active?.postMessage({type:'precache',urls})).catch(()=>{})
}

/** Hands the service worker every file this page loaded (again, e.g. after
 * its cache was emptied). */
export function precacheLoaded(registration=null){
 if(!('serviceWorker' in navigator))return
 const post=registration=>registration.active?.postMessage({type:'precache',urls:[location.href,...performance.getEntriesByType('resource').map(entry=>entry.name)]})
 if(registration)post(registration);else navigator.serviceWorker.ready.then(post).catch(()=>{})
}
