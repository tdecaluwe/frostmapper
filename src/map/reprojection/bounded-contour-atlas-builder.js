// Projection-pair contour atlas: the scale field of scale-field.js (transform
// evaluations only) contoured by the compact quadtree engine, in stages.
import {transform} from 'https://esm.sh/ol@10.6.1/proj.js'
import {scaleSampler,GROUND} from './scale-field.js?v=worker-atlas-v1'
import {CompactContourAtlas} from './compact-contours.js'
import {BoundedContourAtlas} from './bounded-contours.js'
import {MAX_SOURCE_ZOOM} from './contour-atlas-config.js'

export class BoundedProjectionContourAtlas {
 constructor(target,source,{coordinateProjection=source,scaleSample=null,steps=4,minZoom=-MAX_SOURCE_ZOOM,maxZoom=MAX_SOURCE_ZOOM,tolerance=.01,algorithm='compact',finiteDifferenceStep=null,start=true,...options}={}){
  // Ground (the ellipsoid itself) has no plane: its atlases use target coordinates.
  if(source===GROUND)coordinateProjection=target
  const extent=coordinateProjection.getExtent()
  if(!extent)throw Error('Contour coordinate projection requires a finite extent')
  this.targetCode=target.getCode();this.sourceCode=source===GROUND?GROUND:source.getCode();this.coordinateCode=coordinateProjection.getCode()
  const field=scaleSample?null:scaleSampler(target,source,{coordinate:coordinateProjection===target?'target':'source',step:finiteDifferenceStep})
  const sample=scaleSample??(p=>field(p)??NaN)
  // The field's domain (scale-field.js) is where the atlas is needed; the
  // visibility below only prunes contours too small to see at their zoom.
  if(!['compact','bounded'].includes(algorithm))throw Error('Unknown contour algorithm')
  const Engine=algorithm==='compact'?CompactContourAtlas:BoundedContourAtlas
  const targetExtent=target.getExtent()
  const visibility={
   project:p=>coordinateProjection===target?p:transform(p,coordinateProjection,target),
   resolutionAtZoom:z=>(targetExtent?Math.max(targetExtent[2]-targetExtent[0],targetExtent[3]-targetExtent[1]):Math.max(extent[2]-extent[0],extent[3]-extent[1]))/256/2**z,
   worldWidth:target.canWrapX()&&targetExtent?targetExtent[2]-targetExtent[0]:0,
   ...options.visibility
  }
  this.engine=new Engine({...options,visibility,sample,extent,steps,minZoom,maxZoom,tolerance,periodicX:coordinateProjection.canWrapX()})
  this.complete=false;this.disposed=false;this.data=null;this.stage=null;this.stats=null
  if(start)this.refineBlock()
 }
 refineBlock(){
  if(this.complete||this.disposed)return null
  return this.publish(this.engine.next())
 }
 // The same stage with its levels extracted by `extract(steps,meshState,local)`
 // (local(step) extracts here; other engines, e.g. workers, hold the same
 // field). It resolves to {results,omittedComponents} in any order; the
 // stage is assembled here.
 async refineBlockWith(extract){
  if(this.complete||this.disposed)return null
  const pass=this.engine.beginPass()
  let results=[]
  if(pass.meshReady&&!pass.reason){
   // If the extractor fails, this engine holds the same mesh: extract here.
   let extracted=null
   try{extracted=await extract(pass.steps,this.engine.meshState(),step=>this.engine.levelResult(step))}catch(error){console.warn('Parallel contour extraction failed; continuing here:',error)}
   if(this.disposed)return null
   if(extracted){results=extracted.results;this.engine.stats.omittedComponents+=extracted.omittedComponents||0}
   else results=this.engine.extractLevels(pass.steps)
  }
  return this.publish(this.engine.finishPass(pass,results))
 }
 publish(result){
  Object.assign(result.atlas,{target:this.targetCode,source:this.sourceCode,coordinateProjection:this.coordinateCode})
  this.data=result.atlas;this.stage=result.stage;this.stats=result.stats;this.complete=result.done
  return result
 }
 dispose(){if(!this.disposed){this.engine.dispose();this.engine=null;this.data=null;this.disposed=true}}
}
export function* buildBoundedContourAtlasPasses(target,source,options={}){
 const atlas=new BoundedProjectionContourAtlas(target,source,options)
 try{
  yield {stage:atlas.stage,atlas:atlas.data,done:atlas.complete,stats:atlas.stats}
  while(!atlas.complete)yield atlas.refineBlock()
 }finally{atlas.dispose()}
}
