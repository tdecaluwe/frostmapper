// Extracts contour levels for a parallel atlas build (level-pool.js): holds
// an engine over the same field as the coordinating atlas worker, receives
// each stage's refined mesh and returns the levels it is given.
import {get} from '../projections/worker-index.js?v=antarctica-v1'
import {BoundedProjectionContourAtlas} from './bounded-contour-atlas-builder.js?v=parallel-levels-v1'
import {GROUND} from './atlas-definitions.js?v=worker-atlas-v1'

let atlas=null
self.addEventListener('message',({data:message})=>{
 try{
  if(message.type==='init'){
   const target=get(message.targetCode),source=message.sourceCode===GROUND?GROUND:get(message.sourceCode)
   const coordinateProjection=message.coordinateProjection==='source'&&source!==GROUND?source:target
   atlas=new BoundedProjectionContourAtlas(target,source,{...message.options,coordinateProjection,start:false})
   self.postMessage({type:'ready'})
  }else if(message.type==='mesh'){atlas.engine.loadMeshState(message.state);self.postMessage({type:'ready'})}
  else if(message.type==='levels'){
   const engine=atlas.engine,omitted=engine.stats.omittedComponents,results=[]
   for(const step of message.steps){const result=engine.levelResult(step);results.push(result);if(result.reason)break}
   self.postMessage({type:'levels',results,omittedComponents:engine.stats.omittedComponents-omitted})
  }
 }catch(error){self.postMessage({type:'error',error:String(error?.stack||error)})}
})
