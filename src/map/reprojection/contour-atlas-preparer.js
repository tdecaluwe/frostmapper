import {PROJECTION_STRINGS} from '../projections/index.js?v=antarctica-v1'
import {MAX_SOURCE_ZOOM} from './contour-atlas-config.js'
import {atlasDefinition} from './atlas-definitions.js?v=atlas-rework-v1'

const CACHE_PREFIX='frostmapper:contour-atlas:v14:'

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
   this.worker=new Worker(new URL('./contour-atlas-worker.js?v=atlas-rework-v1',import.meta.url),{type:'module'})
   this.worker.onmessage=event=>this.receive(event.data)
   this.worker.onerror=event=>this.failAll(event.message||'Contour atlas worker failed')
  }catch{this.worker=null}
  return !!this.worker
 }
 prepare(targetCode,sourceCode,coordinateProjection='source',steps=4,onUpdate=()=>{}){
  const targetDefinition=atlasDefinition(PROJECTION_STRINGS,targetCode),sourceDefinition=atlasDefinition(PROJECTION_STRINGS,sourceCode)
  if(!targetDefinition||!sourceDefinition)return Promise.reject(Error('Unsupported contour projection'))
  const key=contourAtlasCacheKey(targetDefinition,sourceDefinition,coordinateProjection,steps)
  try{
   // ?rebuildAtlas=1 ignores a cached atlas (diagnosing a faulty one).
   const cached=new URL(globalThis.location?.href??'http://localhost/').searchParams.get('rebuildAtlas')==='1'?null:localStorage.getItem(key)
   if(cached){
    const data=JSON.parse(cached)
    if(data.version===3&&data.target===targetCode&&data.source===sourceCode&&data.steps===steps&&data.coordinateProjection===(coordinateProjection==='source'?sourceCode:targetCode)&&data.targetDefinition===targetDefinition&&data.sourceDefinition===sourceDefinition&&data.highestSourceZoom===MAX_SOURCE_ZOOM){try{onUpdate(data,'complete')}catch(error){console.error('Contour atlas update callback failed:',error)}return Promise.resolve(data)}
    localStorage.removeItem(key)
   }
  }catch{}
  if(this.pending.has(key)){const entry=this.pending.get(key);entry.listeners.add(onUpdate);return entry.promise}
  if(!this.createWorker())return Promise.reject(Error('Contour atlas worker unavailable'))
  const id=++this.nextId
  let resolve,reject
  const promise=new Promise((yes,no)=>{resolve=yes;reject=no})
  this.pending.set(key,{id,promise,resolve,reject,key,listeners:new Set([onUpdate]),hasUpdates:false})
  try{this.worker.postMessage({type:'build',id,key,targetCode,targetDefinition,sourceCode,sourceDefinition,coordinateProjection,steps})}
  catch(error){this.pending.delete(key);reject(error)}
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
