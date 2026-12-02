// Pool jobs (src/workers/pool.js) building a contour atlas, orchestrated by
// contour-atlas-preparer.js:
//
//   build   one job per atlas, on one worker: refines each stage's mesh,
//           extracts its levels and assembles the stage, announcing each
//           stage to the page (ctx.notify). An expensive stage's levels are
//           spread over the pool instead: the job asks the page for them
//           (ctx.request) and is suspended meanwhile, so its worker helps.
//   levels  some levels of a stage, over the same field, with the stage's
//           mesh (kept per worker for its later chunks)
//
// The result is the atlas a sequential build makes.
import {get,PROJECTION_STRINGS} from '../projections/worker-index.js?v=tags-aligned-v1'
import {MAX_SOURCE_ZOOM} from './contour-atlas-config.js'
import {BoundedProjectionContourAtlas} from './bounded-contour-atlas-builder.js?v=worker-pool-v1'
import {atlasDefinition,GROUND} from './atlas-definitions.js?v=worker-atlas-v1'

// A stage whose levels are expected to take less than this is cheaper to
// finish in place than to spread.
const SPREAD_AFTER_MS=300,MAX_EXTRACTORS=2
const building=new Map(),extractors=new Map()

function create(init){
 const expected=atlasDefinition(PROJECTION_STRINGS,init.targetCode),expectedSource=atlasDefinition(PROJECTION_STRINGS,init.sourceCode)
 if(!expected||expected!==init.targetDefinition||!expectedSource||init.sourceDefinition!==expectedSource)throw Error('Projection definition changed while preparing the atlas')
 // Ground atlases (the ellipsoid as source) are always in target coordinates.
 const target=get(init.targetCode),source=init.sourceCode===GROUND?GROUND:get(init.sourceCode)
 const coordinateProjection=init.coordinateProjection==='source'&&source!==GROUND?source:target
 return new BoundedProjectionContourAtlas(target,source,{coordinateProjection,steps:init.steps||4,minZoom:-MAX_SOURCE_ZOOM,maxZoom:MAX_SOURCE_ZOOM,start:false})
}

function extract(engine,steps){
 const omitted=engine.stats.omittedComponents,results=[]
 for(const step of steps){const result=engine.levelResult(step);results.push(result);if(result.reason)break}
 return {results,omittedComponents:engine.stats.omittedComponents-omitted}
}

// An engine holding `pass`'s mesh: the building one on its own worker,
// otherwise one per atlas (the most recent few).
function extractor(init,pass,mesh){
 const engine=building.get(init.key)
 if(engine)return engine
 let entry=extractors.get(init.key)
 if(!entry){
  entry={atlas:create(init),pass:null};extractors.set(init.key,entry)
  while(extractors.size>MAX_EXTRACTORS){const [key,old]=extractors.entries().next().value;old.atlas.dispose();extractors.delete(key)}
 }
 if(entry.pass!==pass){entry.atlas.engine.loadMeshState(mesh);entry.pass=pass}
 return entry.atlas.engine
}

async function build(init,ctx){
 const atlas=create(init),engine=atlas.engine
 building.set(init.key,engine)
 try{
  // Expected level work: the previous stage's (measured, summed over the
  // workers when spread); for the first stage, its mesh refinement time.
  let levelMs=null
  for(;;){
   const started=performance.now(),stage=engine.beginPass()
   let results=[]
   if(stage.meshReady&&!stage.reason){
    const refined=performance.now()
    let extracted=null
    if((levelMs??refined-started)>=SPREAD_AFTER_MS){
     extracted=await ctx.request('atlas-levels',{key:init.key,pass:engine.pass,steps:stage.steps,mesh:engine.meshState()})
     if(extracted){levelMs=extracted.workMs;engine.stats.omittedComponents+=extracted.omittedComponents}
    }
    if(!extracted){const local=performance.now();extracted=extract(engine,stage.steps);levelMs=performance.now()-local}
    results=extracted.results
   }
   const published=atlas.publish(engine.finishPass(stage,results))
   const data=Object.assign(published.atlas,{targetDefinition:init.targetDefinition,sourceDefinition:init.sourceDefinition,highestSourceZoom:MAX_SOURCE_ZOOM})
   if(published.done)return data
   ctx.notify('atlas-stage',{key:init.key,stage:published.stage,data})
   // Refinement after the first stage is background work.
   ctx.setPriority('background')
  }
 }finally{building.delete(init.key);atlas.dispose()}
}

export async function run({op,init,pass,steps,mesh},ctx){
 if(op==='build')return {result:await build(init,ctx)}
 if(op==='levels'){const started=performance.now(),extracted=extract(extractor(init,pass,mesh),steps);extracted.ms=performance.now()-started;return {result:extracted}}
 // Loads this module (and the projections and builder) on a worker ahead of use.
 if(op==='warm')return {result:null}
 throw Error(`Unknown atlas job: ${op}`)
}
