import {PROJECTION_STRINGS} from '../projections/index.js?v=antarctica-v1'
import {MAX_SOURCE_ZOOM} from './contour-atlas-config.js'
import {atlasDefinition,ATLAS_VERSION,prebuiltFile} from './atlas-definitions.js?v=band-default-v1'

const CACHE_PREFIX=`frostmapper:contour-atlas:${ATLAS_VERSION}:`

export function contourAtlasCacheKey(targetDefinition,sourceDefinition,coordinateProjection,steps=4){
 return `${CACHE_PREFIX}${coordinateProjection}:steps=${steps}:${targetDefinition}:${sourceDefinition}`
}

export class ContourAtlasPreparer{
 constructor(){
  this.pending=new Map();this.nextId=0
  this.worker=null
 }
 createWorker(){
  if(this.worker)return true
  try{
   this.worker=new Worker(new URL('./contour-atlas-worker.js?v=band-default-v1',import.meta.url),{type:'module'})
   this.worker.onmessage=event=>this.receive(event.data)
   this.worker.onerror=event=>this.failAll(event.message||'Contour atlas worker failed')
  }catch{this.worker=null}
  return !!this.worker
 }
 prepare(targetCode,sourceCode,coordinateProjection='target',steps=4,onUpdate=()=>{}){
  const targetDefinition=atlasDefinition(PROJECTION_STRINGS,targetCode),sourceDefinition=atlasDefinition(PROJECTION_STRINGS,sourceCode)
  if(!targetDefinition||!sourceDefinition)return Promise.reject(Error('Unsupported contour projection'))
  const key=contourAtlasCacheKey(targetDefinition,sourceDefinition,coordinateProjection,steps)
  // An atlas from the cache or the app's own files is used only if it was
  // built for exactly these definitions and settings.
  const valid=data=>data?.version===3&&data.target===targetCode&&data.source===sourceCode&&data.steps===steps&&data.coordinateProjection===(coordinateProjection==='source'?sourceCode:targetCode)&&data.targetDefinition===targetDefinition&&data.sourceDefinition===sourceDefinition&&data.highestSourceZoom===MAX_SOURCE_ZOOM
  const deliver=(data,listeners)=>{for(const listener of listeners)try{listener(data,'complete')}catch(error){console.error('Contour atlas update callback failed:',error)}}
  // ?rebuildAtlas=1 ignores cached and prebuilt atlases (diagnosing a faulty one).
  const rebuild=new URL(globalThis.location?.href??'http://localhost/').searchParams.get('rebuildAtlas')==='1'
  try{
   const cached=rebuild?null:localStorage.getItem(key)
   if(cached){
    const data=JSON.parse(cached)
    if(valid(data)){deliver(data,[onUpdate]);return Promise.resolve(data)}
    localStorage.removeItem(key)
   }
  }catch{}
  if(this.pending.has(key)){const entry=this.pending.get(key);entry.listeners.add(onUpdate);return entry.promise}
  let resolve,reject
  const promise=new Promise((yes,no)=>{resolve=yes;reject=no})
  const entry={id:null,promise,resolve,reject,key,listeners:new Set([onUpdate]),hasUpdates:false}
  this.pending.set(key,entry)
  const build=()=>{
   if(!this.createWorker()){this.pending.delete(key);reject(Error('Contour atlas worker unavailable'));return}
   entry.id=++this.nextId
   try{this.worker.postMessage({type:'build',id:entry.id,key,targetCode,targetDefinition,sourceCode,sourceDefinition,coordinateProjection,steps})}
   catch(error){this.pending.delete(key);reject(error)}
  }
  // Shipped atlases (data/atlases): fetched (and cached by the service
  // worker), not built. A missing or stale file falls back to the worker.
  const file=rebuild?null:prebuiltFile(targetCode,sourceCode,coordinateProjection,steps)
  if(!file){build();return promise}
  fetch(new URL(`../../../data/atlases/${file}?v=${ATLAS_VERSION}`,import.meta.url)).then(response=>response.ok?response.json():null).catch(()=>null).then(data=>{
   if(!valid(data)){if(data)console.warn('Prebuilt contour atlas is stale; building it:',file);build();return}
   this.pending.delete(key);deliver(data,entry.listeners);resolve(data)
  })
  return promise
 }
 receive(message){
  const entry=[...this.pending.values()].find(item=>item.id===message.id)
  if(!entry)return
  if(message.type==='update'){
   entry.hasUpdates=true
   for(const listener of entry.listeners)try{listener(message.data,message.stage)}catch(error){console.error('Contour atlas update callback failed:',error)}
   return
  }
  this.pending.delete(entry.key)
  if(message.type==='error'){
   entry.reject(Error(message.error));this.retireWorkerIfIdle();return
  }
  try{localStorage.setItem(entry.key,message.json)}catch{}
  if(!entry.hasUpdates)for(const listener of entry.listeners)try{listener(message.data,'complete')}catch(error){console.error('Contour atlas update callback failed:',error)}
  entry.resolve(message.data);this.retireWorkerIfIdle()
 }
 retireWorkerIfIdle(){if(this.pending.size===0&&this.worker){this.worker.terminate();this.worker=null}}
 failAll(message){
  for(const entry of this.pending.values())entry.reject(Error(message))
  this.pending.clear()
  this.worker?.terminate();this.worker=null
 }
}
