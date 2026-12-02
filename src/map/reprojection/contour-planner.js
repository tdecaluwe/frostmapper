import {get,getTransform} from 'ol/proj.js'
import {PROJECTION_STRINGS} from '../projections/index.js?v=antarctica-v1'
import {ContourAtlas} from '../../../geo/contour_atlas.js'
import {DistortionField} from '../../../geo/distortion_field.js'
import {BandMaskPlanner} from './band-mask.js?v=band-oriented-v1'

// Plans contour band masks synchronously, on demand, while a tile is built.
// A mask costs tens of microseconds, so a tile never waits for one and is
// always built from its final mask. Masks are cached (LRU) per atlas and key.
// A mask the planner cannot resolve (e.g. an ambiguous crossing near a
// projection singularity) is split into quadrants up to `maxDepth` levels;
// if a piece still fails the whole mask is null and the caller falls back to
// ordinary reprojection for that tile.
export class ContourPlanner {
 constructor({cacheSize=8192,maxDepth=4,planner=new BandMaskPlanner()}={}){
  this.cache=new Map();this.atlases=new Map();this.fields=new Map();this.cacheSize=cacheSize;this.maxDepth=maxDepth;this.planner=planner
 }
 register(id,data){
  this.atlases.set(id,new ContourAtlas(data))
  // Anchor values come from the field the atlas was built from.
  const key=JSON.stringify(data.field)
  if(!this.fields.has(key)){
   const field=DistortionField.fromData(data.field,{projection:get,transforms:getTransform,definitions:PROJECTION_STRINGS})
   this.fields.set(key,field&&(point=>field.at(point)))
  }
 }
 peek(atlas,key){
  const fullKey=`${atlas}|${key}`
  if(!this.cache.has(fullKey))return null
  const spans=this.cache.get(fullKey);this.cache.delete(fullKey);this.cache.set(fullKey,spans)
  return {ready:!!spans,complete:!!spans,spans}
 }
 /** `request`: {extent,width,height,minimumStep}; `makeChildren` returns the
  * quadrant requests used when the whole mask cannot be resolved. */
 plan(atlas,key,request,makeChildren=null){
  const cached=this.peek(atlas,key);if(cached)return cached
  let spans=null
  try{spans=this.compute(atlas,request,makeChildren,0)}catch(error){console.error('Contour plan failed:',error)}
  const fullKey=`${atlas}|${key}`
  this.cache.set(fullKey,spans)
  while(this.cache.size>this.cacheSize)this.cache.delete(this.cache.keys().next().value)
  return {ready:!!spans,complete:!!spans,spans}
 }
 compute(id,{extent,width,height,minimumStep},makeChildren,depth){
  const atlas=this.atlases.get(id),field=atlas&&this.fields.get(JSON.stringify(atlas.data.field))
  if(!atlas||!field)return null
  const distortionAt=point=>field(point)??NaN
  const spans=this.planner.planPacked(atlas,extent,width,height,anchorFor(distortionAt,extent,width,height,atlas.data.steps),{minimumStep})
  if(spans)return spans
  const children=depth<this.maxDepth?makeChildren?.():null
  if(!children?.length)return null
  const packed=[]
  for(const child of children){
   const part=this.compute(id,child.request,child.makeChildren,depth+1)
   if(!part)return null
   const [dx,dy]=child.offset
   for(let i=0;i<part.length;i+=4)packed.push(part[i]+dx,part[i+1]+dy,part[i+2],part[i+3])
  }
  return Int32Array.from(packed)
 }
 whenIdle(){return Promise.resolve()}
}

// The mask carries the anchor's band through the atlas crossings, so the
// anchor must lie clearly inside one band: next to a contour, the fitted curve
// and the true level line can fall on opposite sides of it (where the field is
// flat this is many pixels) and a whole region would inherit the wrong band.
// Take the first interior sample at least `margin` bands from a level, else
// the sample farthest from one.
export function anchorFor(distortionAt,extent,width,height,steps=1,margin=.15){
 let best=null,bestDistance=-1
 for(const [fx,fy] of [[.5,.5],[.25,.5],[.75,.5],[.5,.25],[.5,.75],[.25,.25],[.75,.25],[.25,.75],[.75,.75]]){
  const value=distortionAt([extent[0]+fx*(extent[2]-extent[0]),extent[3]-fy*(extent[3]-extent[1])])
  if(!Number.isFinite(value))continue
  const scaled=value*steps,distance=Math.abs(scaled-Math.round(scaled))
  if(distance>=margin)return {value,x:fx*width,y:fy*height}
  if(distance>bestDistance){best={value,x:fx*width,y:fy*height};bestDistance=distance}
 }
 return best
}
