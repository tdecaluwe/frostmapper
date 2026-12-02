import Triangulation from 'ol/reproj/Triangulation.js'
import {calculateSourceResolution} from 'ol/reproj.js'
import {equivalent,getTransform} from 'ol/proj.js'
import {buffer,containsCoordinate,getCenter,getIntersection,getWidth,isEmpty,wrapAndSliceX} from 'ol/extent.js'
import RBush from 'ol/structs/RBush.js'

// Which tiles of a source grid a view uses, in any view and source projection.
//
// A region classifies tiles as OUTSIDE, PARTIAL (overlapping its edge) or
// INSIDE. Classification is hierarchical: a tile inside the region has all
// its descendants inside, and a tile outside has none, so walkers only
// descend into PARTIAL tiles (see tile-walk.js).
//
// The view's footprint is triangulated into the source projection the way
// OpenLayers reprojects (ol/reproj/Triangulation), so a tile overlaps the
// view when it overlaps a triangle. Interior triangle edges are not edges of
// the footprint, so a tile is INSIDE when its densified outline transforms
// into the view (forward), not by triangle containment. A layer's coverage
// (its border clip, see layers/coverage.js) classifies tiles the same way;
// a tile is used when it overlaps both, exactly as OpenLayers requests it.
export const OUTSIDE=0,PARTIAL=1,INSIDE=2
// Not used itself (hidden under an occluder, see below), but tiles below it
// may be: walkers descend into it without counting or listing it.
export const HIDDEN=3

/** The view as a plain value: the region of the map currently shown. */
export function viewSnapshot(map){
 const view=map.getView(),size=map.getSize(),resolution=view.getResolution()
 if(!size||!size[0]||!size[1]||!Number.isFinite(resolution))return null
 return {extent:view.calculateExtent(size),projection:view.getProjection(),resolution}
}

/** Tiles of `tiles` (see layer-tiles.js) used by the view `snapshot`.
 * Tiles hidden under the opaque layers above (`tiles.occluders`, see
 * layer-tiles.js) are left out where those layers' own tiles are stored:
 * where they are not (failed, cancelled or not downloaded), the map shows
 * this layer instead, so its tiles are needed. Pass `{occlusion:false}` for
 * every tile of the view (clearing). */
export function tileRegion(tiles,snapshot,{occlusion=true}={}){
 if(!tiles||!snapshot)return null
 const {grid,projection,coverage,margin=0}=tiles,footprint=new Footprint(snapshot,projection)
 const occluders=occlusion?tiles.occluders??[]:[]
 if(footprint.empty)return null
 const worldRanges=new Map(),world=projection.getExtent(),met=new Map()
 const rangeAt=z=>{
  if(!worldRanges.has(z)){const full=grid.getFullTileRange(z)??(world?grid.getTileRangeForExtentAndZ(world,z):null);worldRanges.set(z,full)}
  return worldRanges.get(z)
 }
 return {
  grid,minZoom:tiles.minZoom,maxZoom:tiles.maxZoom,extent:footprint.extent,rangeAt,
  classify(z,x,y){
   const range=rangeAt(z);if(range&&!range.containsXY(x,y))return OUTSIDE
   let extent=grid.getTileCoordExtent([z,x,y])
   if(margin)extent=buffer(extent,margin*getWidth(extent))
   const inView=footprint.classify(extent);if(inView===OUTSIDE)return OUTSIDE
   const inCoverage=coverage?coverage.classify([z,x,y]):INSIDE;if(inCoverage===OUTSIDE)return OUTSIDE
   const hidden=occluders.length?occluded(occluders,z,x,y,grid.getTileCoordExtent([z,x,y]),tiles.maxZoom):OUTSIDE
   if(hidden===INSIDE)return OUTSIDE
   if(hidden===HIDDEN)return HIDDEN
   if(inView===INSIDE&&inCoverage===INSIDE&&hidden===OUTSIDE)return INSIDE
   // Overlapping the view's edge and the border, the tile is used only where
   // they meet: inside one and overlapping the other, here or below.
   if(inView===PARTIAL&&inCoverage===PARTIAL){
    const key=`${z}/${x}/${y}`
    if(!met.has(key))met.set(key,meets(footprint,coverage,extent,MEET_DEPTH))
    if(!met.get(key))return OUTSIDE
   }
   return PARTIAL
  }
 }
}
// How the occluders hide a tile (its extent in the source projection):
// INSIDE: hidden at this zoom and every deeper one (the subtree goes);
// HIDDEN: hidden at this zoom only (look deeper); PARTIAL: perhaps partly,
// deeper (the tile is used); OUTSIDE: not at all.
// A tile is hidden when it lies, with the clip's antialiasing margin,
// inside an occluder's border at a zoom the occluder draws, and the
// occluder's tile there is available: stored offline (`o.stored`, the tile
// index of its store `o.store`, in the same grid). Without a store (tests,
// or a caller that does not track stores) its tiles are taken as available.
export const OCCLUSION_MARGIN=2/256
function occluded(occluders,z,x,y,extent,maxZoom){
 let result=OUTSIDE
 for(const o of occluders){
  const padded=buffer(extent,OCCLUSION_MARGIN*getWidth(extent))
  if(o.extent&&!(padded[0]<o.extent[2]&&padded[2]>o.extent[0]&&padded[1]<o.extent[3]&&padded[3]>o.extent[1]))continue
  const state=o.classifyExtent(padded)
  if(state===OUTSIDE)continue
  if(state!==INSIDE){result=PARTIAL;continue}
  // A store not yet loaded counts as empty: never hide on a guess.
  const drawn=level=>level>=o.minZoom&&level<=o.maxZoom&&(o.stored?storedRect(o.stored,level,z,x,y):!o.store)
  // Beyond this layer's deepest zoom the map scales its last tiles up, while
  // the occluder may draw deeper ones: those must be there too.
  const deepest=o.stored?Math.max(maxZoom,o.storedMaxZoom??maxZoom):maxZoom
  let subtree=true
  for(let level=z;level<=deepest&&subtree;level++)subtree=drawn(level)
  if(subtree)return INSIDE
  if(z<maxZoom&&drawn(z)){result=HIDDEN;continue}
  if(result===OUTSIDE)result=PARTIAL
 }
 return result
}
// Whether every tile below [z,x,y] at `level` is in a stored-tile index.
function storedRect(index,level,z,x,y){
 const scale=2**(level-z),minX=x*scale,minY=y*scale
 return index.countRect(level,minX,minY,minX+scale-1,minY+scale-1)===scale*scale
}
// Whether view and coverage overlap within `extent`, both overlapping its
// edge: some quadrant is inside one and overlaps the other, recursively.
function meets(footprint,coverage,[minX,minY,maxX,maxY],depth){
 const midX=(minX+maxX)/2,midY=(minY+maxY)/2
 for(const quadrant of [[minX,minY,midX,midY],[midX,minY,maxX,midY],[minX,midY,midX,maxY],[midX,midY,maxX,maxY]]){
  const a=footprint.classify(quadrant);if(a===OUTSIDE)continue
  const b=coverage.classifyExtent(quadrant);if(b===OUTSIDE)continue
  if(a===INSIDE||b===INSIDE||!depth||meets(footprint,coverage,quadrant,depth-1))return true
 }
 return false
}
// How far below a tile on both edges to look for where view and border meet
// (beyond that, they are taken to meet).
const MEET_DEPTH=8

const EDGE_SAMPLES=4

class Footprint{
 constructor({extent,projection:viewProjection,resolution},sourceProjection){
  this.sourceWidth=sourceProjection.canWrapX()?getWidth(sourceProjection.getExtent()):0
  // A wrapping view repeats the world: its parts inside the world are the view.
  const viewWorld=viewProjection.getExtent()
  this.parts=viewProjection.canWrapX()&&viewWorld?wrapAndSliceX(extent.slice(),viewProjection,true).map(part=>getIntersection(part,viewWorld)).filter(part=>!isEmpty(part)):[extent]
  this.identity=equivalent(viewProjection,sourceProjection)
  this.forward=this.identity?null:getTransform(sourceProjection,viewProjection)
  const triangles=[],boxes=[]
  if(this.identity)for(const part of this.parts){triangles.push(null);boxes.push(part.slice())}
  else for(const part of this.parts){
   const sourceResolution=calculateSourceResolution(sourceProjection,viewProjection,getCenter(part),resolution)
   if(!Number.isFinite(sourceResolution)||sourceResolution<=0)continue
   const triangulation=new Triangulation(sourceProjection,viewProjection,part,sourceProjection.getExtent(),sourceResolution*0.5,resolution)
   for(const {source} of triangulation.getTriangles()){
    if(!source.every(point=>Number.isFinite(point[0])&&Number.isFinite(point[1])))continue
    triangles.push(source)
    boxes.push([Math.min(source[0][0],source[1][0],source[2][0]),Math.min(source[0][1],source[1][1],source[2][1]),Math.max(source[0][0],source[1][0],source[2][0]),Math.max(source[0][1],source[1][1],source[2][1])])
   }
  }
  this.empty=!boxes.length
  this.extent=boxes.reduce((e,b)=>[Math.min(e[0],b[0]),Math.min(e[1],b[1]),Math.max(e[2],b[2]),Math.max(e[3],b[3])],[Infinity,Infinity,-Infinity,-Infinity])
  this.index=new RBush();this.index.load(boxes,triangles.map((triangle,i)=>({triangle,box:boxes[i]})))
 }
 shifts(extent){
  if(!this.sourceWidth)return [0]
  const shifts=[];for(let k=Math.floor((this.extent[0]-extent[2])/this.sourceWidth);k<=Math.ceil((this.extent[2]-extent[0])/this.sourceWidth);k++)shifts.push(k*this.sourceWidth)
  return shifts
 }
 classify(extent){
  let overlaps=false
  for(const shift of this.shifts(extent)){
   const shifted=shift?[extent[0]+shift,extent[1],extent[2]+shift,extent[3]]:extent
   for(const {triangle,box} of this.index.getInExtent(shifted)){
    if(!triangle){if(box[0]<shifted[2]&&box[2]>shifted[0]&&box[1]<shifted[3]&&box[3]>shifted[1]){overlaps=true;if(box[0]<=shifted[0]&&box[1]<=shifted[1]&&box[2]>=shifted[2]&&box[3]>=shifted[3])return INSIDE}continue}
    if(triangleOverlaps(triangle,shifted)){overlaps=true;break}
   }
   if(overlaps)break
  }
  if(!overlaps)return OUTSIDE
  if(this.identity)return PARTIAL
  return this.outlineInView(extent)?INSIDE:PARTIAL
 }
 // The tile's outline, densified, lands inside the view (any world part).
 outlineInView([minX,minY,maxX,maxY]){
  const point=[0,0]
  for(let i=0;i<EDGE_SAMPLES;i++){
   const t=i/EDGE_SAMPLES
   for(const [x,y] of [[minX+(maxX-minX)*t,minY],[maxX,minY+(maxY-minY)*t],[maxX-(maxX-minX)*t,maxY],[minX,maxY-(maxY-minY)*t]]){
    point[0]=x;point[1]=y
    let target;try{target=this.forward(point,undefined,2)}catch{return false}
    if(!Number.isFinite(target[0])||!Number.isFinite(target[1])||!this.parts.some(part=>containsCoordinate(part,target)))return false
   }
  }
  return true
 }
}

// Separating axis test of a triangle against an axis-aligned rectangle;
// touching edges do not overlap (as OpenLayers' tile ranges).
function triangleOverlaps(t,[minX,minY,maxX,maxY]){
 if(Math.max(t[0][0],t[1][0],t[2][0])<=minX||Math.min(t[0][0],t[1][0],t[2][0])>=maxX||Math.max(t[0][1],t[1][1],t[2][1])<=minY||Math.min(t[0][1],t[1][1],t[2][1])>=maxY)return false
 for(let i=0;i<3;i++){
  const a=t[i],b=t[(i+1)%3],c=t[(i+2)%3],nx=b[1]-a[1],ny=a[0]-b[0]
  const side=nx*(c[0]-a[0])+ny*(c[1]-a[1])
  // Rectangle corners all on the far side of this edge: separated.
  const corners=[nx*(minX-a[0])+ny*(minY-a[1]),nx*(maxX-a[0])+ny*(minY-a[1]),nx*(maxX-a[0])+ny*(maxY-a[1]),nx*(minX-a[0])+ny*(maxY-a[1])]
  if(side>0?corners.every(v=>v<=0):side<0?corners.every(v=>v>=0):false)return false
 }
 return true
}
