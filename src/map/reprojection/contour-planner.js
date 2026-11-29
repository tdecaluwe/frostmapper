import {get} from 'ol/proj.js'
import {ContourAtlas} from './contour-atlas-index.js?v=progressive-reproj-v1'
import {BandMaskPlanner} from './band-mask.js?v=fast-masks-v1'
import {DistortionField} from './distortion.js?v=atlas-fast-v2'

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
  const pair=`${data.target}|${data.source}`
  if(!this.fields.has(pair))this.fields.set(pair,new DistortionField(get(data.target),get(data.source)))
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
  const atlas=this.atlases.get(id),field=atlas&&this.fields.get(`${atlas.data.target}|${atlas.data.source}`)
  if(!atlas||!field)return null
  const atSource=atlas.data.coordinateProjection===atlas.data.source,distortionAt=point=>atSource?field.atSource(point):field.at(point)
  const [left,bottom,right,top]=extent
  const valueAt=(x,y)=>distortionAt([left+x/width*(right-left),top-y/height*(top-bottom)])
  const spans=this.planner.plan(atlas,extent,width,height,anchorFor(distortionAt,extent,width,height),{minimumStep,valueAt})
  if(spans)return pack(spans)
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

// The first finite field sample among a few interior points of the tile.
function anchorFor(distortionAt,extent,width,height){
 for(const [fx,fy] of [[.5,.5],[.25,.5],[.75,.5],[.5,.25],[.5,.75],[.25,.25],[.75,.25],[.25,.75],[.75,.75]]){
  const value=distortionAt([extent[0]+fx*(extent[2]-extent[0]),extent[3]-fy*(extent[3]-extent[1])])
  if(Number.isFinite(value))return {value,x:fx*width,y:fy*height}
 }
 return null
}
function pack(spans){
 const packed=new Int32Array(spans.length*4)
 for(let i=0;i<spans.length;i++){const span=spans[i],offset=i*4;packed[offset]=span.x;packed[offset+1]=span.y;packed[offset+2]=span.width;packed[offset+3]=span.band}
 return packed
}
