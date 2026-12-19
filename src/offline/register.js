// Registers the offline service worker (../../sw.js, scoped to the app root)
// and, once the page has loaded, hands it the files fetched before it took
// control, so the very first visit is already enough to start offline.
// index.html raises the resource-timing buffer (default 250 entries) before
// the module graph loads, so the list of loaded files is complete.
export function enableOfflineStart({delayMs=2000,stuckMs=15000}={}){
 if(!('serviceWorker' in navigator))return
 const root=new URL('../../',import.meta.url)
 navigator.serviceWorker.register(new URL('sw.js',root),{scope:root.href}).then(()=>navigator.serviceWorker.ready).then(registration=>{
  const send=()=>registration.active?.postMessage({type:'precache',urls:[location.href,...performance.getEntriesByType('resource').map(entry=>entry.name)]})
  if(document.readyState==='complete')setTimeout(send,delayMs)
  else addEventListener('load',()=>setTimeout(send,delayMs),{once:true})
  setTimeout(()=>releaseStuckWorker(registration),stuckMs)
 }).catch(error=>console.warn('Offline start unavailable:',error))
}

// A new version of the worker activates only once the active one has no
// unfinished work. Versions before 2026-12-19 waited, for every page request,
// to save a copy in Cache Storage, which on an iPhone never answered: every
// update stayed waiting for good. A version waiting `stuckMs` after startup,
// when one was also waiting in an earlier session, is freed by
// unregistering: this page keeps running as it is (no reload), and the next
// start loads from the network and installs the new version afresh. A single
// slow update is left alone. Recorded for the startup report.
const WAITING_KEY='frostmapper.workerWaiting',RESET_KEY='frostmapper.workerReset'
function releaseStuckWorker(registration){
 const read=key=>{try{return JSON.parse(localStorage.getItem(key))}catch{return null}},write=(key,value)=>{try{value===null?localStorage.removeItem(key):localStorage.setItem(key,JSON.stringify(value))}catch{}}
 if(!registration.waiting||!registration.active){write(WAITING_KEY,null);return}
 const earlier=read(WAITING_KEY),session=performance.timeOrigin
 if(!earlier||earlier.session===session){write(WAITING_KEY,{session,at:new Date().toISOString()});return}
 const record={at:new Date().toISOString(),waitingSince:earlier.at}
 registration.unregister().then(done=>{record.unregistered=done},error=>{record.error=String(error?.message??error)}).finally(()=>{write(RESET_KEY,record);write(WAITING_KEY,null)})
}
