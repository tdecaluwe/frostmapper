// The one worker (gpu-worker.js) that decodes tiles and runs the WebGPU warp, and the calls to it.
// Messages with an id are answered ({id,...} or {id,error}; call()'s promise carries its id); the others ({forget,release,ranks}) are not.
// keep: the worker keeps the bitmaps it decodes (for the warp's textures); set once its WebGPU is ready.
let link=null
export function workerLink(){
 if(link!==null)return link||null
 if(typeof Worker!=='function'||typeof createImageBitmap!=='function'){link=false;return null}
 let worker
 try{worker=new Worker(new URL('./gpu-worker.js?v=warp-worker-v21',import.meta.url),{type:'module'})}catch{link=false;return null}
 const waiting=new Map();let nextId=0,failed=null
 worker.onmessage=({data})=>{const w=waiting.get(data.id);waiting.delete(data.id);if(!w)return;if(data.error)w.reject(new Error(data.error));else w.resolve(data)}
 worker.onerror=event=>{failed=new Error('worker: '+(event.message||'failed'));for(const w of waiting.values())w.reject(failed);waiting.clear()}
 link={keep:false,
  call(message,transfer=[]){
   if(failed)return Promise.reject(failed)
   const id=++nextId,promise=new Promise((resolve,reject)=>{waiting.set(id,{resolve,reject});worker.postMessage({id,...message},transfer)})
   promise.id=id;return promise},
  post(message){if(!failed)worker.postMessage(message)},
  stop(){worker.terminate();link=false}}
 return link
}
