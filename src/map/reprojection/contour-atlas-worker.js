import {get,PROJECTION_STRINGS} from '../projections/worker-index.js?v=antarctica-v1'
import {MAX_SOURCE_ZOOM} from './contour-atlas-config.js'
import {BoundedProjectionContourAtlas} from './bounded-contour-atlas-builder.js?v=parallel-levels-v1'
import {atlasDefinition,GROUND} from './atlas-definitions.js?v=worker-atlas-v1'
import {LevelPool} from './level-pool.js?v=parallel-levels-v1'

self.addEventListener('message',event=>{
 const message=event.data
 if(message.type==='build')void build(message)
})

async function build(message){
 let atlas,pool=null
 try{
  const expected=atlasDefinition(PROJECTION_STRINGS,message.targetCode)
  const expectedSource=atlasDefinition(PROJECTION_STRINGS,message.sourceCode)
  if(!expected||expected!==message.targetDefinition||!expectedSource||message.sourceDefinition!==expectedSource)throw Error('Projection definition changed while preparing the atlas')
  // Ground atlases (the ellipsoid as source) are always in target coordinates.
  const target=get(message.targetCode),source=message.sourceCode===GROUND?GROUND:get(message.sourceCode),coordinateProjection=message.coordinateProjection==='source'&&source!==GROUND?source:target
  const highestSourceZoom=message.highestSourceZoom||MAX_SOURCE_ZOOM
  const options={coordinateProjection,steps:message.steps||4,minZoom:-highestSourceZoom,maxZoom:highestSourceZoom}
  const metadata=atlas=>{
   atlas.targetDefinition=message.targetDefinition
   atlas.sourceDefinition=message.sourceDefinition
   atlas.highestSourceZoom=highestSourceZoom
   return atlas
  }
  const publish=(type,stage,atlas)=>self.postMessage({type,stage,id:message.id,data:metadata(atlas)})
  // Levels are extracted here and, for an expensive atlas, by a pool of
  // workers as well (each stage's mesh is refined here). The pool starts
  // once the first mesh refinement shows the build is slow: starting workers
  // costs more than a cheap atlas takes. Until they are up, levels are
  // extracted here.
  atlas=new BoundedProjectionContourAtlas(target,source,{...options,start:false})
  let data=null,poolUnavailable=false,passStart=0
  const extract=(steps,state,local)=>{
   if(!pool&&!poolUnavailable&&performance.now()-passStart>POOL_AFTER_MS){
    pool=LevelPool.create({targetCode:message.targetCode,sourceCode:message.sourceCode,coordinateProjection:message.coordinateProjection,options})
    poolUnavailable=!pool
   }
   if(pool)return pool.extract(steps,state,local)
   const results=[]
   for(const step of steps){const result=local(step);results.push(result);if(result.reason)break}
   return {results}
  }
  while(!atlas.complete){
   await yieldWorker()
   passStart=performance.now()
   const pass=await atlas.refineBlockWith(extract);data=pass.atlas
   publish('update',pass.stage,data)
  }
  pool?.dispose();pool=null
  metadata(data)
  const json=JSON.stringify(data)
  atlas.dispose()
  self.postMessage({type:'ready',id:message.id,data,json})
 }catch(error){
  atlas?.dispose();pool?.dispose()
  self.postMessage({type:'error',id:message.id,error:String(error?.stack||error)})
 }
}

const POOL_AFTER_MS=150

function yieldWorker(){return new Promise(resolve=>setTimeout(resolve,0))}
