import Triangulation from 'ol/reproj/Triangulation.js'

// The band layers of one target tile are separate OpenLayers reprojections
// (band-tile.js) of the same tile extent, and OpenLayers derives their
// triangulation from that extent alone (the source zoom is chosen after it),
// so every layer would triangulate the tile again, and so would every other
// reprojected layer (national overlays, steepness, sun) for the same tile.
// Within withShared…() triangulations are reused from a small cache: same
// projections, extents, error threshold and subdivision limit, hence the same
// triangles. Each triangulation gets its own list (OpenLayers replaces
// triangles when the source wraps; it never changes a point in place).
// A scope may also cull: only triangles whose target triangle passes `keep`
// stay in triangulations made within it (a band layer keeps those touching
// its pixels). The cache holds the whole triangulation.
const CACHE_SIZE=256
const cache=new Map(),culled=new WeakMap()
let scope=null,keep=null,depth=0
const addQuad=Triangulation.prototype.addQuad_
Triangulation.prototype.addQuad_=function(a,b,c,d,aSrc,bSrc,cSrc,dSrc,maxSubdivision){
 // Only the top-level call (from the constructor) is shared.
 if(!scope||depth){depth++;try{return addQuad.apply(this,arguments)}finally{depth--}}
 const key=[this.sourceProj_.getCode(),this.targetProj_.getCode(),this.errorThresholdSquared_,this.maxSourceExtent_?.join(','),a,b,c,d,maxSubdivision].join('|')
 let shared=scope.get(key)
 if(shared){scope.delete(key);scope.set(key,shared)}
 else{
  depth++
  try{addQuad.apply(this,arguments)}finally{depth--}
  shared={triangles:this.triangles_,wraps:this.wrapsXInSource_};scope.set(key,shared)
  while(scope.size>CACHE_SIZE)scope.delete(scope.keys().next().value)
 }
 // A culled list per keep (the guard and the tile triangulate the same).
 let triangles=shared.triangles
 if(keep){let lists=culled.get(shared);if(!lists){lists=new WeakMap();culled.set(shared,lists)}triangles=lists.get(keep);if(!triangles){triangles=shared.triangles.filter(({target})=>keep(target));lists.set(keep,triangles)}}
 this.triangles_=triangles.map(({source,target})=>({source,target}));this.wrapsXInSource_=shared.wraps
}

/** Runs fn with triangulations of identical inputs shared (cached), culled
 * to the triangles passing keep(targetTriangle) if given. */
export function withSharedTriangulation(fn,cull=null){
 const previous=[scope,keep];scope=cache;keep=cull
 try{return fn()}finally{[scope,keep]=previous}
}
