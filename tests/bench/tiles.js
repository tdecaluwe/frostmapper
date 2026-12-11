// Hosted benchmark page: serves map tiles without a network. Tile URLs of the
// form bench-tile:<layer>/… (the page builder rewrites the providers' hosts)
// are drawn by tile workers and handed to the image as a blob URL after a
// fixed latency; a repeated URL is served at once, as a browser's memory
// cache would. HTMLImageElement.src and decode() are wrapped so OpenLayers
// sees an image with a source from the start (its decode() path).
const LATENCY=globalThis.__benchEnv?.latency??60,MAX_URLS=3000
const workers=Array.from({length:2},()=>new Worker(new URL('./tile-worker.js',import.meta.url)))
let next=0;const waiting=new Map(),urls=new Map(),pending=new WeakMap()
for(const worker of workers)worker.onmessage=({data})=>{const w=waiting.get(data.id);waiting.delete(data.id);data.error?w.reject(Error(data.error)):w.resolve(data.blob)}
export const tileStats={requests:0,generated:0}
function parse(url){
 const [layer,...rest]=url.slice('bench-tile:'.length).split('/'),path=rest.join('/')
 if(layer==='otm'){const m=path.match(/^(\d+)\/(\d+)\/(\d+)\.(png|webp)/);return m&&{layer,z:+m[1],x:+m[2],y:+m[3]}}
 if(layer==='kartverket'){const m=path.match(/(\d+)\/(\d+)\/(\d+)\.png/);return m&&{layer,z:+m[1],x:+m[3],y:+m[2]}}
 if(layer==='terrain'){const m=path.match(/^(\d+)\/(\d+)\/(\d+)\.webp/);return m&&{layer,z:+m[1],x:+m[2],y:+m[3]}}
 if(layer==='geopf'){const q=new URLSearchParams(url.split('?')[1]||''),g=k=>q.get(k)??q.get(k.toUpperCase());return {layer,z:+g('TileMatrix'),x:+g('TileCol'),y:+g('TileRow')}}
 return null
}
function tileURL(url){
 tileStats.requests++
 const cached=urls.get(url)
 if(cached){urls.delete(url);urls.set(url,cached);return cached.then(u=>new Promise(r=>setTimeout(()=>r(u),0)))}
 const tile=parse(url);if(!tile)return Promise.reject(Error('bad tile '+url))
 const started=performance.now(),id=next++
 const promise=new Promise((resolve,reject)=>{waiting.set(id,{resolve,reject});workers[id%workers.length].postMessage({id,...tile})})
  .then(blob=>{tileStats.generated++;const u=URL.createObjectURL(blob);return new Promise(r=>setTimeout(()=>r(u),Math.max(0,LATENCY-(performance.now()-started))))})
 urls.set(url,promise)
 while(urls.size>MAX_URLS){const [key,old]=urls.entries().next().value;urls.delete(key);old.then(u=>setTimeout(()=>URL.revokeObjectURL(u),30000))}
 return promise
}
// Elevation tiles are fetched (terrain/elevation.js): answer those too.
function tileBlob(url){return tileURL(url).then(u=>fetchNative(u)).then(r=>r.blob())}
// A tile worker (src/map/reprojection/worker-tile-load.js) cannot see these URLs: it gets blob URLs.
globalThis.__resolveTileUrl=url=>typeof url==='string'&&url.startsWith('bench-tile:')?tileURL(url):url
const fetchNative=globalThis.fetch.bind(globalThis)
globalThis.fetch=function(input,init){
 const url=typeof input==='string'?input:input?.url
 if(typeof url==='string'&&url.startsWith('bench-tile:'))return tileBlob(url).then(blob=>new Response(blob,{status:200,headers:{'Content-Type':'image/png'}}))
 return fetchNative(input,init)
}
const src=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,'src'),decode=HTMLImageElement.prototype.decode
Object.defineProperty(HTMLImageElement.prototype,'src',{configurable:true,enumerable:true,
 get(){return pending.get(this)?.url??src.get.call(this)},
 set(value){
  if(typeof value!=='string'||!value.startsWith('bench-tile:')){pending.delete(this);return src.set.call(this,value)}
  const image=this,ticket={url:value}
  ticket.ready=tileURL(value).then(u=>{if(pending.get(image)===ticket){pending.delete(image);src.set.call(image,u)}},()=>{if(pending.get(image)===ticket){pending.delete(image);src.set.call(image,'data:,')}})
  pending.set(this,ticket)
 }})
HTMLImageElement.prototype.decode=function(){const ticket=pending.get(this);return ticket?ticket.ready.then(()=>decode.call(this)):decode.call(this)}
