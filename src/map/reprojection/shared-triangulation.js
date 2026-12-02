import Triangulation from 'ol/reproj/Triangulation.js'

// The band layers of one target tile are separate OpenLayers reprojections
// (band-tile.js) of the same tile extent, and OpenLayers derives their
// triangulation from that extent alone (the source zoom is chosen after it),
// so every layer would triangulate the tile again. Within withShared…() the
// first triangulation's triangles are reused by the others: same projections,
// extents, error threshold and subdivision limit, hence the same triangles.
// Each triangulation gets its own list (OpenLayers and the reprojection guard
// replace triangles and filter the list; neither changes a point in place).
let scope=null,depth=0
const addQuad=Triangulation.prototype.addQuad_
Triangulation.prototype.addQuad_=function(a,b,c,d,aSrc,bSrc,cSrc,dSrc,maxSubdivision){
 // Only the top-level call (from the constructor) is shared.
 if(!scope||depth){depth++;try{return addQuad.apply(this,arguments)}finally{depth--}}
 const key=[this.sourceProj_.getCode(),this.targetProj_.getCode(),this.errorThresholdSquared_,this.maxSourceExtent_?.join(','),a,b,c,d,maxSubdivision].join('|')
 const shared=scope.get(key)
 if(shared){this.triangles_=shared.triangles.map(({source,target})=>({source,target}));this.wrapsXInSource_=shared.wraps;return}
 depth++
 try{addQuad.apply(this,arguments)}finally{depth--}
 scope.set(key,{triangles:this.triangles_.map(({source,target})=>({source,target})),wraps:this.wrapsXInSource_})
}

/** Runs fn with triangulations of identical inputs shared. */
export function withSharedTriangulation(fn){
 const previous=scope;scope=new Map()
 try{return fn()}finally{scope=previous}
}
