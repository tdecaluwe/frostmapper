// Registers the offline service worker (../../sw.js, scoped to the app root)
// and, once the page has loaded, hands it the files fetched before it took
// control, so the very first visit is already enough to start offline.
// index.html raises the resource-timing buffer (default 250 entries) before
// the module graph loads, so the list of loaded files is complete.
export function enableOfflineStart({delayMs=2000}={}){
 if(!('serviceWorker' in navigator))return
 const root=new URL('../../',import.meta.url)
 // Registering checks for a newer worker: offline, the running one is enough.
 const registered=navigator.onLine===false&&navigator.serviceWorker.controller?Promise.resolve():navigator.serviceWorker.register(new URL('sw.js',root),{scope:root.href})
 registered.then(()=>navigator.serviceWorker.ready).then(registration=>{
  const send=()=>precacheLoaded(registration)
  if(document.readyState==='complete')setTimeout(send,delayMs)
  else addEventListener('load',()=>setTimeout(send,delayMs),{once:true})
 }).catch(error=>console.warn('Offline start unavailable:',error))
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
