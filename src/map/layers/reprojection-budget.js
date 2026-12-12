import ImageTile from 'ol/ImageTile.js'
import TileState from 'ol/TileState.js'
import Triangulation from 'ol/reproj/Triangulation.js'
import {ERROR_THRESHOLD} from 'ol/reproj/common.js'
import {calculateSourceExtentResolution} from 'ol/reproj.js'
import {equivalent,getTransform} from 'ol/proj.js'
import {createEmpty,extend,extendCoordinate,getArea,getIntersection,getWidth,wrapAndSliceX} from 'ol/extent.js'
import {WarpTile,meetsTriangle} from '../reprojection/warp-tile.js?v=warp-tile-v1'

// Limit decoded source-image load: the source tiles of a reprojected tile may
// cover at most 32× its output area, in source pixels. Ordinary 3×3 source tiles
// remain at their preferred zoom; extreme polar footprints can fall back to a
// coarser source zoom before loading thousands of images.
export const MAX_NATIVE_SOURCE_AREA_RATIO = 32
const guardedSources = new WeakSet()

// Sources covering part of the world (e.g. Antarctic polar stereographic):
// whether a target tile overlaps the source's coverage at all. OpenLayers'
// triangulation can span a far-away tile's source footprint across the whole
// coverage (its corners lie far outside it), so such tiles would request and
// load source images they never show. Sampled both ways: coverage points
// into the target projection (cached), and tile points into the source.
const COVERAGE_SAMPLES=40,TILE_SAMPLES=8
const coverageSamples=new WeakMap()
function coveragePoints(sourceExtent,sourceProjection,targetProjection){
 let byTarget=coverageSamples.get(sourceProjection);if(!byTarget){byTarget=new Map();coverageSamples.set(sourceProjection,byTarget)}
 const key=targetProjection.getCode()+'|'+sourceExtent.join(',')
 if(!byTarget.has(key)){
  const transform=getTransform(sourceProjection,targetProjection),points=[]
  for(let i=0;i<=COVERAGE_SAMPLES;i++)for(let j=0;j<=COVERAGE_SAMPLES;j++){
   try{const p=transform([sourceExtent[0]+(sourceExtent[2]-sourceExtent[0])*i/COVERAGE_SAMPLES,sourceExtent[1]+(sourceExtent[3]-sourceExtent[1])*j/COVERAGE_SAMPLES]);if(Number.isFinite(p[0])&&Number.isFinite(p[1]))points.push(p)}catch{}
  }
  byTarget.set(key,points)
 }
 return byTarget.get(key)
}
export function tileOverlapsCoverage(tileExtent,sourceExtent,sourceProjection,targetProjection){
 const [minX,minY,maxX,maxY]=tileExtent
 for(const [x,y] of coveragePoints(sourceExtent,sourceProjection,targetProjection))if(x>=minX&&x<=maxX&&y>=minY&&y<=maxY)return true
 const transform=getTransform(targetProjection,sourceProjection)
 for(let i=0;i<=TILE_SAMPLES;i++)for(let j=0;j<=TILE_SAMPLES;j++){
  try{const [x,y]=transform([minX+(maxX-minX)*i/TILE_SAMPLES,minY+(maxY-minY)*j/TILE_SAMPLES]);if(x>=sourceExtent[0]&&x<=sourceExtent[2]&&y>=sourceExtent[1]&&y<=sourceExtent[3])return true}catch{}
 }
 return false
}

/** The size in source pixels (at `pixelRatio`) of the source tiles covering `sourceExtent` at zoom z. */
export function estimateSourceSize(sourceExtent,sourceProjection,sourceGrid,z,pixelRatio) {
 const projectionExtent=sourceProjection.getExtent()
 const worldWidth=sourceProjection.canWrapX()?getWidth(projectionExtent):0
 let worldsAway=worldWidth?Math.floor((sourceExtent[0]-projectionExtent[0])/worldWidth):0
 const covered=createEmpty()
 for(const extent of wrapAndSliceX(sourceExtent.slice(),sourceProjection,true)){
  const range=sourceGrid.getTileRangeForExtentAndZ(extent,z)
  if(range.maxX<range.minX||range.maxY<range.minY)continue
  const first=sourceGrid.getTileCoordExtent([z,range.minX,range.minY])
  const last=sourceGrid.getTileCoordExtent([z,range.maxX,range.maxY])
  const offset=worldsAway*worldWidth
  first[0]+=offset;first[2]+=offset;last[0]+=offset;last[2]+=offset
  extend(covered,first);extend(covered,last)
  worldsAway++
 }
 if(!covered.every(Number.isFinite))return [Infinity,Infinity]
 const resolution=sourceGrid.getResolution(z)
 // Keep fractional dimensions so Canvas rounding is applied only once.
 return [(covered[2]-covered[0])*pixelRatio/resolution,(covered[3]-covered[1])*pixelRatio/resolution]
}

// Bounding boxes of the source triangles, for the source tiles under them.
function sourceBoxes(triangles){
 return triangles.map(({source:[a,b,c]})=>[Math.min(a[0],b[0],c[0]),Math.min(a[1],b[1],c[1]),Math.max(a[0],b[0],c[0]),Math.max(a[1],b[1],c[1])])
}

// OpenLayers' triangulation of a target extent depends on the projections and
// the extent alone (the source zoom is chosen after it), so the band layers of
// one target tile, and every other reprojected layer for the same tile, share
// it: a small cache. Its triangles are only read.
const CACHE_SIZE=256
const triangulations=new Map()
function triangulate(sourceProjection,targetProjection,extent,maxSourceExtent,sourceResolution,errorThreshold,targetResolution){
 const key=[sourceProjection.getCode(),targetProjection.getCode(),extent,maxSourceExtent?.join(','),sourceResolution*errorThreshold,targetResolution].join('|')
 let found=triangulations.get(key)
 if(found)triangulations.delete(key)
 else found=new Triangulation(sourceProjection,targetProjection,extent,maxSourceExtent,sourceResolution*errorThreshold,targetResolution).getTriangles()
 triangulations.set(key,found)
 while(triangulations.size>CACHE_SIZE)triangulations.delete(triangulations.keys().next().value)
 return found
}

/**
 * A reprojected tile of `source` for target tile z/x/y: a WarpTile
 * (warp-tile.js) planned within the budgets above.
 * - zoom: the source zoom to use (a band's); else OpenLayers' choice.
 * - box: only this part of the tile ({x,y,width,height} in canvas pixels, at
 *   the tile's pixel ratio): the tile's frame. Its triangles are the whole
 *   tile's (the same as the other band layers'), culled by keep.
 * - keep(targetTriangle): only the triangles passing it (a band's pixels);
 *   only source tiles under them are loaded: under keep.footprint(triangle)
 *   (source boxes of the pixels it carries), if given, else the whole triangle.
 * - sourceTile(z,x,y,pixelRatio,projection): the source tiles (default: the
 *   source's own getTileInternal).
 * The canvas is at the source's reprojection pixel ratio (the screen's, see
 * refreshable-tile-source.js), warped from the source images as they are (the
 * warp worker, warp.js). If no source zoom fits the budget the tile is empty.
 */
export function reprojectTile(source,{z,x,y,pixelRatio,projection:targetProjection,zoom=null,box=null,keep=null,sourceTile=null}){
 const sourceProjection=source.getProjection()
 const sourceGrid=source.getTileGridForProjection(sourceProjection),targetGrid=source.getTileGridForProjection(targetProjection)
 const coord=source.getTileCoordForTileUrlFunction([z,x,y],targetProjection)||[z,x,y]
 const empty=()=>{const tile=new ImageTile([z,x,y],TileState.EMPTY,'',null,()=>{});tile.key=source.getKey();return tile}
 const targetExtent=targetGrid.getTileCoordExtent(coord)
 const coverage=!sourceProjection.isGlobal()&&(sourceGrid.getExtent()??sourceProjection.getExtent())
 if(coverage&&!tileOverlapsCoverage(targetExtent,coverage,sourceProjection,targetProjection))return empty()
 const ratio=source.reprojectionPixelRatio?.(pixelRatio,z,targetGrid)??source.getTilePixelRatio(pixelRatio),tileRatio=source.getTilePixelRatio(pixelRatio)
 const getTile=sourceTile?(tz,tx,ty,r)=>sourceTile(tz,tx,ty,r,sourceProjection):(tz,tx,ty,r)=>source.getTileInternal(tz,tx,ty,r,sourceProjection)
 // The triangulation, as OpenLayers' reprojected tile computes it.
 const maxTargetExtent=targetGrid.getExtent()
 const limitedTarget=maxTargetExtent?getIntersection(targetExtent,maxTargetExtent):targetExtent
 if(!getArea(limitedTarget))return empty()
 const projectionExtent=sourceProjection.getExtent()
 let maxSourceExtent=sourceGrid.getExtent()
 if(projectionExtent)maxSourceExtent=maxSourceExtent?getIntersection(maxSourceExtent,projectionExtent):projectionExtent
 const targetResolution=targetGrid.getResolution(coord[0])
 const sourceResolution=calculateSourceExtentResolution(sourceProjection,targetProjection,limitedTarget,targetResolution)
 // Invalid geometry (the edges of a projection without an extent): empty.
 if(!(Number.isFinite(sourceResolution)&&sourceResolution>0))return empty()
 const all=triangulate(sourceProjection,targetProjection,limitedTarget,maxSourceExtent,sourceResolution,source.reprojectionErrorThreshold_??ERROR_THRESHOLD,targetResolution)
 const triangles=keep?all.filter(({target})=>keep(target)):all
 if(!triangles.length)return empty()
 // Culled: source tiles in the footprint's range but under no kept triangle
 // are not loaded.
 const under=keep?keep.footprint?triangles.flatMap(keep.footprint):sourceBoxes(triangles):null
 const worldWidth=sourceProjection.canWrapX()?getWidth(projectionExtent):0
 const preferred=Number.isInteger(zoom)?Math.max(sourceGrid.getMinZoom(),Math.min(sourceGrid.getMaxZoom(),zoom)):sourceGrid.getZForResolution(sourceResolution)
 let sourceExtent=createEmpty()
 for(const {source:points} of triangles)for(const point of points)extendCoordinate(sourceExtent,point)
 if(maxSourceExtent){
  if(sourceProjection.canWrapX()){
   sourceExtent[1]=Math.max(maxSourceExtent[1],Math.min(maxSourceExtent[3],sourceExtent[1]))
   sourceExtent[3]=Math.max(maxSourceExtent[1],Math.min(maxSourceExtent[3],sourceExtent[3]))
  }else sourceExtent=getIntersection(sourceExtent,maxSourceExtent)
 }
 if(!sourceExtent.every(Number.isFinite)||!(getArea(sourceExtent)>0))return empty()
 // The source tiles of a zoom: those of the extent (one range per world it
 // wraps into), under a kept triangle, meeting one.
 const sourcesAt=sourceZ=>{
  const pad=2*sourceGrid.getResolution(sourceZ),sources=[]
  let worldsAway=worldWidth?Math.floor((sourceExtent[0]-projectionExtent[0])/worldWidth):0
  for(const extent of wrapAndSliceX(sourceExtent.slice(),sourceProjection,true)){
   const range=sourceGrid.getTileRangeForExtentAndZ(extent,sourceZ),offset=worldsAway*worldWidth
   for(let tx=range.minX;tx<=range.maxX;tx++)for(let ty=range.minY;ty<=range.maxY;ty++){
    const [x0,y0,x1,y1]=sourceGrid.getTileCoordExtent([sourceZ,tx,ty])
    if(!triangles.some(({source:[a,b,c]})=>meetsTriangle(x0+offset,y0,x1+offset,y1,a,b,c)))continue
    if(under&&!under.some(b=>[0,worldWidth,-worldWidth].some(shift=>b[0]-pad<x1+shift&&b[2]+pad>x0+shift&&b[1]-pad<y1&&b[3]+pad>y0)))continue
    const tile=getTile(sourceZ,tx,ty,ratio)
    if(tile)sources.push({tile,offset})
   }
   worldsAway++
  }
  return sources
 }
 // The frame: the whole tile, or the box of it, on the same pixel grid.
 const size=targetGrid.getTileSize(z),[w,h]=typeof size==='number'?[size,size]:size
 const pixel=targetResolution/ratio
 const frame=box?{extent:[targetExtent[0]+box.x*pixel,targetExtent[3]-(box.y+box.height)*pixel,targetExtent[0]+(box.x+box.width)*pixel,targetExtent[3]-box.y*pixel],width:box.width/ratio,height:box.height/ratio}:{extent:targetExtent,width:w,height:h}
 // The budget is relative to the whole tile's area at the source's ratio.
 const outputArea=Math.round(w*tileRatio)*Math.round(h*tileRatio)
 for(let sourceZ=preferred;sourceZ>=sourceGrid.getMinZoom();sourceZ--){
  const [width,height]=estimateSourceSize(sourceExtent,sourceProjection,sourceGrid,sourceZ,tileRatio)
  if(Math.round(width)*Math.round(height)>outputArea*MAX_NATIVE_SOURCE_AREA_RATIO)continue
  const sources=sourcesAt(sourceZ)
  if(!sources.length)return empty()
  const tile=new WarpTile([z,x,y],{frame,triangles,sources,sourceGrid,sourceZ,targetResolution,targetExtent,clipExtent:sourceProjection.canWrapX()?projectionExtent:undefined,pixelRatio:ratio,gutter:source.getGutter(),renderEdges:source.renderReprojectionEdges_},source.tileOptions)
  tile.key=source.getKey();return tile
 }
 // No source zoom fits: an empty tile is preferable to an unsafe allocation.
 return empty()
}

// Sources outside the reprojection-aware family (refreshable-tile-source.js
// builds its tiles with reprojectTile itself) get the same budgets.
export function guardReprojection(source) {
 if(guardedSources.has(source))return
 guardedSources.add(source)
 const getTile=source.getTile
 source.getTile=function(z,x,y,pixelRatio,targetProjection){
  const sourceProjection=this.getProjection()
  if(!sourceProjection||!targetProjection||equivalent(sourceProjection,targetProjection))return getTile.call(this,z,x,y,pixelRatio,targetProjection)
  return reprojectTile(this,{z,x,y,pixelRatio,projection:targetProjection})
 }
}
