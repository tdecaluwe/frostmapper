// Updates of the stored app (sw.js): a newer index page replaces the stored
// one only once every file it leads to is stored.
//
// The index names app.js with a version tag, app.js its modules, and so on. A
// new index stored on its own would make the next start fetch every changed
// module, one import level after another: on a weak connection minutes, though
// a complete older version is on the device. So a new index is held back, its
// files are read as text to find those they name, and the missing ones are
// stored; a start in the meantime uses the stored version. An update that is
// cut short (the worker stopped, the connection lost) goes on where it was the
// next time the index is fetched: stored files are not fetched again.
//
// Versions are kept until an update is complete: then those of files that
// neither the new version nor the one before it uses are deleted (a page still
// running the previous version can go on loading its files).
//
// A classic script, as loader-core.js; tests/app-update-node.mjs loads it too.
// Exposes `FrostAppUpdate` on the global object.
;(root=>{
 // Quoted paths of the app's own files: imports, new URL(…, import.meta.url), href and src.
 const FILE=/['"`]((?:\.{1,2}\/|\/)[\w@./-]+?\.(?:m?js|css|wasm|wgsl)(?:\?v=[\w.-]+)?)['"`]/g
 // Any import, also of a bare name (resolved through the import map) or a CDN's minified code.
 const IMPORT=/\b(?:from|import)\s*\(?\s*['"]([^'"\s]+)['"]/g
 const LINKED=/\b(?:href|src)=['"](https:[^'"]+)['"]/g
 const CONCURRENCY=4

 function importMap(html){
  try{return Object.entries(JSON.parse(/<script type="importmap">([\s\S]*?)<\/script>/.exec(html)[1]).imports).sort((a,b)=>b[0].length-a[0].length)}catch{return []}
 }
 function resolve(specifier,base,map){
  if(/^(?:\.{0,2}\/|https?:)/.test(specifier))return new URL(specifier,base).href
  for(const [name,target] of map){
   if(name===specifier)return new URL(target,base).href
   if(name.endsWith('/')&&specifier.startsWith(name))return new URL(target+specifier.slice(name.length),base).href
  }
  return null
 }

 /**
  * @param {object} options
  * @param {string} options.index the index page's URL (its key in storage)
  * @param {(url:URL)=>boolean} options.accepts whether the app stores a file
  * @param {()=>Promise<Cache>} options.open
  * @param {(url:string,options?:{fresh:boolean})=>Promise<Response>} options.fetch
  */
 function createUpdater({index,accepts,open,fetch,log=()=>{}}){
  const origin=new URL(index).origin,manifest=new URL('.app-files',index).href
  let next=null,running=null

  /** Takes a fetched index page: stored at once if there is none yet, else
   * once its files are. Resolves when done (callers need not wait). */
  function offer(response){
   next=response
   return running??=(async()=>{
    while(next){const response=next;next=null;await update(response)}
   })().catch(error=>log('App update not finished:',error)).finally(()=>{running=null;if(next)offer(next)})
  }

  async function update(response){
   const cache=await open(),stored=await cache.match(index),html=await response.clone().text()
   if(!stored){await cache.put(index,response);return}
   if(await stored.text()===html)return
   const files=await collect(cache,html)
   if(next)return
   // Another version deployed meanwhile: files fetched since then are that version's.
   const latest=await fetch(index,{fresh:true})
   if(!latest.ok)throw new Error(`Index: HTTP ${latest.status}`)
   if(await latest.clone().text()!==html){next??=latest;return}
   const previous=await cache.match(manifest).then(response=>response?.json()).catch(()=>null)
   await cache.put(index,response)
   await cache.put(manifest,new Response(JSON.stringify([...files]),{headers:{'Content-Type':'application/json'}}))
   await prune(cache,files,previous)
  }

  // The URLs of every file reachable from the index, all stored. A file the
  // server does not have (a path in a comment) is left out; a failed request
  // ends the update.
  async function collect(cache,html){
   const map=importMap(html),files=new Set(),queue=[]
   const add=href=>{const url=new URL(href);url.hash='';if(url.href!==index&&!files.has(url.href)&&accepts(url)){files.add(url.href);queue.push(url.href)}}
   const scan=(text,base,own)=>{
    const found=[...text.matchAll(IMPORT)].map(match=>match[1])
    if(own)found.push(...[...text.matchAll(FILE)].map(match=>match[1]))
    for(const specifier of found){let href;try{href=resolve(specifier,base,map)}catch{continue}if(href)add(href)}
   }
   scan(html,index,true)
   for(const [,href] of html.matchAll(LINKED))add(href)
   async function visit(href){
    const url=new URL(href),own=url.origin===origin,script=/\.m?js$/.test(url.pathname)
    // The app's own files without a tag can change under their URL.
    let response=own&&!url.searchParams.has('v')?null:await cache.match(href)
    if(!response){
     response=await fetch(href,{fresh:own})
     if(response.type!=='opaque'&&!response.ok){files.delete(href);return}
     await cache.put(href,response.clone())
    }
    if(script||/javascript/.test(response.headers.get('Content-Type')??''))scan(await response.text(),response.url||href,own)
   }
   while(queue.length)await Promise.all(queue.splice(0,CONCURRENCY).map(visit))
   return files
  }

  async function prune(cache,files,previous){
   // Not known which files the version before used: nothing is deleted this time.
   if(!previous)return
   const keep=new Set([...files,...previous]),paths=new Set([...keep].map(href=>new URL(href).pathname))
   for(const {url} of await cache.keys()){
    const {origin:from,pathname}=new URL(url)
    if(from===origin&&paths.has(pathname)&&!keep.has(url))await cache.delete(url)
   }
  }
  return {offer}
 }

 root.FrostAppUpdate={createUpdater}
})(typeof self!=='undefined'?self:globalThis)
