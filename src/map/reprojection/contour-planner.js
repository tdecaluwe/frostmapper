import {get} from 'ol/proj.js'
import {ContourAtlas as ContourAtlasIndex} from './contour-atlas-index.js?v=progressive-reproj-v1'
import {ContourAtlas} from '../../../geo/contour_atlas.js'
import {BandMaskPlanner} from './band-mask.js?v=band-default-v1'
import {scaleSampler,GROUND} from './scale-field.js?v=worker-atlas-v1'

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
  this.atlases.set(id,ContourAtlas.readable(data)?new ContourAtlas(data):new ContourAtlasIndex(data))
  // Anchor values come from the field the atlas was built from.
  const coordinate=data.coordinateProjection===data.source?'source':'target',pair=`${data.target}|${data.source}|${coordinate}`
  if(!this.fields.has(pair))this.fields.set(pair,scaleSampler(get(data.target),data.source===GROUND?GROUND:get(data.source),{coordinate}))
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
  const atlas=this.atlases.get(id),coordinate=atlas?.data.coordinateProjection===atlas?.data.source?'source':'target',field=atlas&&this.fields.get(`${atlas.data.target}|${atlas.data.source}|${coordinate}`)
  if(!atlas||!field)return null
  const distortionAt=point=>field(point)??NaN
  const [left,bottom,right,top]=extent
  const valueAt=(x,y)=>distortionAt([left+x/width*(right-left),top-y/height*(top-bottom)])
  const spans=this.planner.planPacked(atlas,extent,width,height,anchorFor(distortionAt,extent,width,height,atlas.steps||atlas.data.steps||1),{minimumStep,valueAt})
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
