import {PROJECTION_STRINGS} from '../projections/index.js?v=antarctica-v1'
import {MAX_SOURCE_ZOOM} from './contour-atlas-config.js'
import {atlasDefinition,ATLAS_VERSION} from './atlas-definitions.js?v=worker-atlas-v1'
import {workerPool} from '../../workers/pool.js?v=responsive-v7'

const ATLAS_JOB=new URL('./contour-atlas-job.js?v=tags-aligned-v1',import.meta.url).href,CHUNKS_PER_WORKER=2

const CACHE_PREFIX=`frostmapper:contour-atlas:${ATLAS_VERSION}:`

export function contourAtlasCacheKey(targetDefinition,sourceDefinition,coordinateProjection,steps=4){
 return `${CACHE_PREFIX}${coordinateProjection}:steps=${steps}:${targetDefinition}:${sourceDefinition}`
}

// Builds atlases with the shared worker pool (contour-atlas-job.js): one job
// per atlas builds it on one worker and announces each stage; an expensive
// stage's levels are spread over the pool from here at its request. The
// first stage is interactive (tiles wait for it); the job lowers itself to
// background work after it.
export class ContourAtlasPreparer{
 constructor({pool=null}={}){
  this.pending=new Map();this.poolInstance=pool&&connect(pool)
 }
 get pool(){return this.poolInstance??=connect(workerPool())}
 prepare(targetCode,sourceCode,coordinateProjection='target',steps=4,onUpdate=()=>{}){
  const targetDefinition=atlasDefinition(PROJECTION_STRINGS,targetCode),sourceDefinition=atlasDefinition(PROJECTION_STRINGS,sourceCode)
  if(!targetDefinition||!sourceDefinition)return Promise.reject(Error('Unsupported contour projection'))
  const key=contourAtlasCacheKey(targetDefinition,sourceDefinition,coordinateProjection,steps)
  // A cached atlas is used only if it was built for exactly these
  // definitions and settings.
  const valid=data=>data?.version===3&&data.target===targetCode&&data.source===sourceCode&&data.steps===steps&&data.coordinateProjection===(coordinateProjection==='source'?sourceCode:targetCode)&&data.targetDefinition===targetDefinition&&data.sourceDefinition===sourceDefinition&&data.highestSourceZoom===MAX_SOURCE_ZOOM
  const deliver=(data,stage,listeners)=>{for(const listener of listeners)try{listener(data,stage)}catch(error){console.error('Contour atlas update callback failed:',error)}}
  // ?rebuildAtlas=1 ignores a cached atlas (diagnosing a faulty one).
  const rebuild=new URL(globalThis.location?.href??'http://localhost/').searchParams.get('rebuildAtlas')==='1'
  try{
   const cached=rebuild?null:localStorage.getItem(key)
   if(cached){
    const data=JSON.parse(cached)
    if(valid(data)){deliver(data,'complete',[onUpdate]);return Promise.resolve(data)}
    localStorage.removeItem(key)
   }
  }catch{}
  if(this.pending.has(key)){const entry=this.pending.get(key);entry.listeners.add(onUpdate);return entry.promise}
  const entry={key,listeners:new Set([onUpdate])}
  const init={key,targetCode,sourceCode,coordinateProjection,steps,targetDefinition,sourceDefinition}
  entry.promise=this.build(init,(data,stage)=>deliver(data,stage,entry.listeners)).then(data=>{
   try{localStorage.setItem(key,JSON.stringify(data))}catch{}
   return data
  }).finally(()=>this.pending.delete(key))
  this.pending.set(key,entry)
  return entry.promise
 }
 async build(init,publish){
  const pool=this.pool
  const build={init,published:false,publish:(data,stage)=>{build.published=true;publish(data,stage)}}
  builds.set(init.key,build)
  try{
   // Load the atlas modules on the other workers meanwhile, so they can
   // take levels of the first expensive stage without a cold start.
   for(let i=1;i<pool.size;i++)pool.submit({module:ATLAS_JOB,priority:'background',payload:{op:'warm'}}).promise.catch(()=>{})
   const data=await pool.submit({module:ATLAS_JOB,priority:'interactive',affinity:`atlas/${init.key}`,pinned:true,payload:{op:'build',init}}).promise
   publish(data,'fine')
   return data
  }finally{builds.delete(init.key)}
 }
}


// Builds in progress, by atlas key, across preparers (the pool and its
// providers are shared).
const builds=new Map(),connected=new WeakSet()
function connect(pool){
 if(connected.has(pool))return pool
 connected.add(pool)
 pool.provide('atlas-stage',({key,stage,data})=>builds.get(key)?.publish(data,stage))
 pool.provide('atlas-levels',request=>spread(pool,request))
 return pool
}
// A stage's levels in a few chunks per worker, interleaved so neighbouring
// (similarly expensive) levels land in different chunks; null with one
// worker (the build then extracts them itself).
async function spread(pool,{key,pass,steps,mesh}){
 const build=builds.get(key)
 if(!build||pool.size<2)return null
 const priority=build.published?'background':'interactive'
 const count=Math.min(steps.length,pool.size*CHUNKS_PER_WORKER),results=[];let omittedComponents=0
 const jobs=Array.from({length:count},(_,i)=>pool.submit({module:ATLAS_JOB,priority,payload:{op:'levels',init:build.init,pass,steps:steps.filter((step,j)=>j%count===i),mesh}}).promise)
 let workMs=0
 for(const extracted of await Promise.all(jobs)){results.push(...extracted.results);omittedComponents+=extracted.omittedComponents;workMs+=extracted.ms}
 return {results,omittedComponents,workMs}
}
