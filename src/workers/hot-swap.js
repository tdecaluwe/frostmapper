// Hot swap of pool jobs (pool.js, runtime.js): when a newer version of the
// app has been deployed, its job modules replace the running ones in the
// worker pool, without reloading the page. Only pool jobs are swapped; the
// page's own code stays as it started until the next start.
//
// The check: the app's index (from the service worker, refreshed in the
// background, sw.js) names app.js with its version tag; every changed file
// changes the tags up to it (tests/version-tags-node.mjs), so another tag
// there means another version. The new version's modules are then read as
// text, not run, to find the URL each file has in it (moduleVersions); the
// pool offers those to its workers, which take a job module when its
// `protocol` is unchanged. Reading them also stores them for the next start.
const CHECK_MS=30*60*1000,FIRST_CHECK_MS=5000
// Quoted relative or root-relative module specifiers, with an optional version tag
// (static imports, dynamic imports, new URL(…, import.meta.url)).
const SPECIFIER=/['"`]((?:\.{1,2}\/|\/)[\w@./-]+?\.m?js)(\?v=[\w.-]+)?['"`]/g

/** The URL of every same-origin module reachable from `entry` (a page's
 * URL or a module's): Map(pathname → href). Comments may add a few
 * harmless extra reads. fetchText(url) → text, or null where unavailable. */
export async function moduleVersions(entry,{fetchText,concurrency=4}={}){
 const origin=new URL(entry).origin,versions=new Map(),seen=new Set([entry]),queue=[entry]
 async function visit(url){
  const text=await fetchText(url).catch(()=>null);if(text==null)return
  for(const [,path,tag=''] of text.matchAll(SPECIFIER)){
   let target;try{target=new URL(path+tag,url)}catch{continue}
   if(target.origin!==origin||seen.has(target.href))continue
   seen.add(target.href);versions.set(target.pathname,target.href);queue.push(target.href)
  }
 }
 const worker=async()=>{while(queue.length)await visit(queue.shift())}
 // Workers stop when the queue is empty for a moment: run rounds until nothing is left.
 while(queue.length)await Promise.all(Array.from({length:concurrency},worker))
 return versions
}

const appTag=html=>/src\/app\.js\?v=([\w.-]+)/.exec(html)?.[1]??null

/** Checks for a newer deployed version now and then, and hands its job
 * modules to `pool`. Returns {check(), stop()}. */
export function enableJobHotSwap(pool,{root=new URL('../../',import.meta.url).href,running=globalThis.document?.querySelector('script[type="module"][src*="src/app.js"]')?.src,fetchImpl=(...args)=>fetch(...args),schedule=true}={}){
 const runningTag=running?new URL(running,root).searchParams.get('v'):null
 let applied=runningTag,checking=null,timer=0
 const fetchText=async url=>{const response=await fetchImpl(url,{credentials:'same-origin'});return response.ok?response.text():null}
 async function check(){
  if(!runningTag||checking)return checking
  checking=(async()=>{
   const index=await fetchText(root).catch(()=>null),tag=index&&appTag(index)
   if(!tag||tag===applied)return false
   pool.useVersions(await moduleVersions(root,{fetchText}))
   applied=tag;return true
  })().finally(()=>{checking=null})
  return checking
 }
 // schedule: false checks only when asked (tests).
 if(!schedule||!globalThis.document)return {check,stop(){}}
 const visible=()=>{if(document.visibilityState==='visible')check().catch(()=>{})}
 document.addEventListener('visibilitychange',visible)
 const first=setTimeout(visible,FIRST_CHECK_MS);timer=setInterval(visible,CHECK_MS)
 return {check,stop(){clearTimeout(first);clearInterval(timer);document.removeEventListener('visibilitychange',visible)}}
}
