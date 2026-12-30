// The app's versions, whole (sw.js). The index page names every module of a
// version through its tags, so a stored index without its modules is a start
// that needs the network, one module after another: on a bad connection it
// does not finish. The stored index is therefore replaced only when every
// file of the new version is stored too; until then starts use the version
// that is complete.
//
// update() fetches the index, reads the version's modules as text to find the
// files they import, and stores what is missing. Files with a version tag (and
// the pinned library modules) are stored as they arrive: an update cut short
// goes on from there at the next one. Files without a tag have the same URL
// in every version, so they are stored together with the index, at the end.
//
// Loaded by sw.js with importScripts (a classic script), and by
// tests/release-core-node.mjs. Exposes `FrostRelease` on the global object.
;(root=>{
 // Module specifiers of imports, bare ones included.
 const IMPORT=/(?:\bfrom|\bimport)\s*\(?\s*['"]([^'"\s]+)['"]/g
 // Other quoted relative files of the app: jobs, workers, shaders (new URL('…', import.meta.url)).
 const FILE=/['"`]((?:\.{1,2}\/|\/)[\w@./-]+?\.(?:m?js|wgsl)(?:\?v=[\w.-]+)?)['"`]/g

 /** The import map's resolution of a specifier; null for a bare name it does not have. */
 function resolve(specifier,base,imports){
  if(/^(\.{0,2}\/|https?:)/.test(specifier))try{return new URL(specifier,base).href}catch{return null}
  if(imports[specifier])return new URL(imports[specifier],imports.base).href
  const prefix=Object.keys(imports).filter(key=>key.endsWith('/')&&specifier.startsWith(key)).sort((a,b)=>b.length-a.length)[0]
  return prefix?new URL(imports[prefix]+specifier.slice(prefix.length),imports.base).href:null
 }
 /** What an index page loads: {imports, files}. */
 function readIndex(html,entry){
  let imports={};try{imports=JSON.parse(/<script type="importmap">([^]*?)<\/script>/.exec(html)?.[1]??'{}').imports??{}}catch{}
  const files=[]
  for(const [tag] of html.matchAll(/<(?:script|link)\b[^>]*>/g)){
   const href=/^<script/.test(tag)?/\ssrc="([^"]+)"/.exec(tag)?.[1]:/rel="stylesheet"/.test(tag)?/\shref="([^"]+)"/.exec(tag)?.[1]:null
   if(href)files.push(new URL(href,entry).href)
  }
  return {imports:{...imports,base:entry},files}
 }

 /**
  * @param {object} options
  * @param {string} options.entry the index page's URL
  * @param {(url:string)=>boolean} options.accepts whether a file is kept (the app's own, the pinned libraries)
  * @param {(url:string)=>boolean} options.versioned whether the file at a URL never changes
  * @param {(url:string,signal:AbortSignal)=>Promise<Response>} options.load a versioned file, from storage or the network; stores it
  * @param {(url:string,signal:AbortSignal)=>Promise<Response>} options.fetch the network's current copy
  * @param {(url:string)=>Promise<string|null>} options.read a stored file's text
  * @param {(url:string,response:Response)=>Promise<void>} options.write
  * @param {()=>Promise<object|null>} options.readRecord the stored version's record: {index, files, previous}
  * @param {(record:object)=>Promise<void>} options.writeRecord
  */
 function createReleases({entry,accepts,versioned,load,fetch,read,write,readRecord,writeRecord,concurrency=6}){
  const own=url=>new URL(url).origin===new URL(entry).origin
  const appIn=files=>files.some(url=>own(url)&&/\.m?js$/.test(new URL(url).pathname))
  let current=null

  /** Fetches the index and stores its version. Joins an update under way, or with `restart` replaces it (its
   * requests may be stalled). Returns {index, complete, stored}: promises of the index's answer, of every file having
   * arrived, and of the version being the stored one (false: nothing changed). */
  function update({restart=false}={}){
   if(current&&!restart)return current
   current?.controller.abort()
   const controller=new AbortController(),{signal}=controller
   const index=fetch(entry,signal)
   const collected=index.then(response=>response.ok?response.clone().text():Promise.reject(new TypeError(`Index: ${response.status}`))).then(html=>find(html,signal).catch(error=>first(html,error,signal)))
   const run={controller,index,complete:collected.then(()=>{}),stored:null}
   run.stored=collected.then(result=>result?commit(result,signal):false).finally(()=>{if(current===run)current=null})
   current=run
   for(const promise of [run.index,run.complete,run.stored])promise.catch(()=>{})
   return run
  }

  // No version is stored yet and this one did not arrive in full (a library
  // host that does not answer): its index alone, with the files that did, is
  // more than nothing. An update completes it later.
  async function first(html,error,signal){
   if(!signal.aborted&&appIn(readIndex(html,entry).files)&&await read(entry)===null)await write(entry,new Response(html,{headers:{'Content-Type':'text/html; charset=utf-8'}}))
   throw error
  }

  // The version's files; null when it is the stored one. Both ways start at once: a storage that does not answer
  // must not hold up reading the files, and one that does ends that reading right away.
  async function find(html,signal){
   const full=new AbortController(),stop=()=>full.abort(signal.reason);signal.addEventListener('abort',stop,{once:true});if(signal.aborted)stop()
   const known=(async()=>{
    const record=await readRecord()
    if(record?.index!==html||await read(entry)!==html)return false
    full.abort();return record
   })().catch(()=>false)
   try{return await collect(html,full.signal)}catch(error){
    signal.throwIfAborted()
    if(!full.signal.aborted)throw error
    return await unchanged(await known,signal)?null:collect(html,signal)
   }finally{signal.removeEventListener('abort',stop)}
  }
  // The index is the same: only files without a tag can differ.
  async function unchanged(record,signal){
   const queue=record.files.filter(url=>!versioned(url));let same=true
   await Promise.all(Array.from({length:concurrency},async()=>{
    while(queue.length&&same){
     const url=queue.shift(),response=await fetch(url,signal)
     if(!response.ok)throw new TypeError(`${url}: ${response.status}`)
     if(await response.text()!==await read(url))same=false
    }
   }))
   return same
  }

  async function collect(html,signal){
   const {imports,files:first}=readIndex(html,entry)
   // Not the app (the sign-in page of a public network, for one).
   if(!appIn(first))throw new TypeError('Index: not the app')
   const seen=new Set(),queue=[],changed=new Map()
   const add=url=>{if(url&&!seen.has(url)&&accepts(url)){seen.add(url);queue.push(url)}}
   first.forEach(add)
   async function visit(url){
    const response=await (versioned(url)?load(url,signal):fetch(url,signal));signal.throwIfAborted()
    // Named in a comment only, or gone: the version does without it.
    if(response.status===404||response.status===410){seen.delete(url);return}
    if(!response.ok){if(response.type==='opaque')return;throw new TypeError(`${url}: ${response.status}`)}
    const copy=versioned(url)?null:response.clone(),text=await response.text()
    if(copy)changed.set(url,{copy,text})
    if(!/\.m?js$/.test(new URL(url).pathname)&&own(url))return
    for(const [,specifier] of text.matchAll(IMPORT))add(resolve(specifier,url,imports))
    if(own(url))for(const [,path] of text.matchAll(FILE))add(new URL(path,url).href)
   }
   await new Promise((done,fail)=>{
    let active=0
    const next=()=>{
     if(!active&&!queue.length)return done()
     while(active<concurrency&&queue.length){active++;visit(queue.shift()).then(()=>{active--;next()},fail)}
    }
    signal.addEventListener('abort',()=>fail(signal.reason),{once:true});next()
   })
   return {html,files:[...seen],changed}
  }

  async function commit({html,files,changed},signal){
   const record=await readRecord(),same=record?.index===html
   const writes=[]
   for(const [url,{copy,text}] of changed)if(await read(url)!==text)writes.push([url,copy])
   if(same&&!writes.length&&await read(entry)===html)return false
   // Tagged URLs serve the deployed content whatever their tag: with another deployment in between, what was read may
   // be a mix of two versions.
   const again=await fetch(entry,signal)
   if(!again.ok||await again.clone().text()!==html)throw new Error('Another version was deployed meanwhile')
   // Files that did not get stored are missing at the next start.
   for(const url of files)if(!changed.has(url)&&await read(url)===null)await write(url,await load(url,signal))
   signal.throwIfAborted()
   // The record goes first: it keeps this version's files, and the ones before, from being cleared away.
   await writeRecord({index:html,files,previous:same?record.previous:record?.files??[]})
   for(const [url,copy] of writes)await write(url,copy)
   await write(entry,again)
   return true
  }
  return {update}
 }
 root.FrostRelease={createReleases,readIndex,resolve}
})(typeof self!=='undefined'?self:globalThis)
