import ImageTile from 'ol/ImageTile.js'
import TileState from 'ol/TileState.js'
import Triangulation from 'ol/reproj/Triangulation.js'
import {ERROR_THRESHOLD} from 'ol/reproj/common.js'
import {equivalent,getTransform} from 'ol/proj.js'
import {createEmpty,extend,getArea,getIntersection,getWidth,wrapAndSliceX} from 'ol/extent.js'

// The stitched source canvas may use at most 9× the output tile area.
// For a 256×256 tile at pixel ratio 1, this is 589,824 pixels (~2.25 MiB RGBA).
export const MAX_SOURCE_AREA_RATIO = 9
// Limit decoded source-image load as well as the stitch buffer. Ordinary 3×3
// source tiles remain at their preferred zoom; extreme polar footprints can
// fall back to a coarser source zoom before loading thousands of images.
export const MAX_NATIVE_SOURCE_AREA_RATIO = 32
const guardedSources = new WeakSet()
const BUDGET_EXCEEDED = Symbol('reprojection budget exceeded')

// Sources covering part of the world (e.g. Antarctic polar stereographic):
// whether a target tile overlaps the source's coverage at all. OpenLayers'
// triangulation can span a far-away tile's source footprint across the whole
// coverage (its corners lie far outside it), so such tiles would request and
// stitch source images they never show. Sampled both ways: coverage points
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

// Mirror ReprojTile's extent handling. We estimate with every candidate tile,
// including tiles that will later turn out to be empty, to stay conservative.
function sourceFootprint(source,sourceProjection,targetProjection,sourceGrid,targetGrid,tileCoord,sourceResolution,existingTriangulation) {
 const targetExtent=targetGrid.getTileCoordExtent(tileCoord)
 const maxTargetExtent=targetGrid.getExtent()
 const limitedTarget=maxTargetExtent?getIntersection(targetExtent,maxTargetExtent):targetExtent
 const projectionExtent=sourceProjection.getExtent()
 let maxSourceExtent=sourceGrid.getExtent()
 if(projectionExtent)maxSourceExtent=maxSourceExtent?getIntersection(maxSourceExtent,projectionExtent):projectionExtent
 const targetResolution=targetGrid.getResolution(tileCoord[0])
 const threshold=source.reprojectionErrorThreshold_ ?? ERROR_THRESHOLD
 // Reuse OpenLayers' current triangulation when available. If its internal
 // call order changes, retain the conservative independent calculation.
 const triangulation=existingTriangulation || new Triangulation(sourceProjection,targetProjection,limitedTarget,maxSourceExtent,sourceResolution*threshold,targetResolution)
 if(!triangulation.getTriangles().length)return null
 let extent=triangulation.calculateSourceExtent()
 if(maxSourceExtent){
  if(sourceProjection.canWrapX()){
   extent[1]=Math.max(maxSourceExtent[1],Math.min(maxSourceExtent[3],extent[1]))
   extent[3]=Math.max(maxSourceExtent[1],Math.min(maxSourceExtent[3],extent[3]))
  }else extent=getIntersection(extent,maxSourceExtent)
 }
 if(!extent.every(Number.isFinite))throw BUDGET_EXCEEDED
 return getArea(extent)>0?extent:null
}

export function estimateStitchSize(sourceExtent,sourceProjection,sourceGrid,z,pixelRatio) {
 const projectionExtent=sourceProjection.getExtent()
 const worldWidth=sourceProjection.canWrapX()?getWidth(projectionExtent):0
 let worldsAway=worldWidth?Math.floor((sourceExtent[0]-projectionExtent[0])/worldWidth):0
 const stitched=createEmpty()
 for(const extent of wrapAndSliceX(sourceExtent.slice(),sourceProjection,true)){
  const range=sourceGrid.getTileRangeForExtentAndZ(extent,z)
  if(range.maxX<range.minX||range.maxY<range.minY)continue
  const first=sourceGrid.getTileCoordExtent([z,range.minX,range.minY])
  const last=sourceGrid.getTileCoordExtent([z,range.maxX,range.maxY])
  const offset=worldsAway*worldWidth
  first[0]+=offset;first[2]+=offset;last[0]+=offset;last[2]+=offset
  extend(stitched,first);extend(stitched,last)
  worldsAway++
 }
 if(!stitched.every(Number.isFinite))return [Infinity,Infinity]
 const resolution=sourceGrid.getResolution(z)
 // Keep fractional dimensions so Canvas rounding is applied only once.
 return [(stitched[2]-stitched[0])*pixelRatio/resolution,(stitched[3]-stitched[1])*pixelRatio/resolution]
}

// Find the largest stitch scale whose rounded dimensions stay within budget.
function stitchScale(width,height,maxArea) {
 if(Math.round(width)*Math.round(height)<=maxArea)return 1
 let low=0,high=1
 for(let i=0;i<48;i++){
  const middle=(low+high)/2
  if(Math.round(width*middle)*Math.round(height*middle)<=maxArea)low=middle
  else high=middle
 }
 return low
}

export function guardReprojection(source) {
 if(guardedSources.has(source))return
 guardedSources.add(source)
 const getTile=source.getTile
 function guardedTile(z,x,y,pixelRatio,targetProjection,requestedZoom,areaRatio=MAX_SOURCE_AREA_RATIO,nativeRatio=MAX_NATIVE_SOURCE_AREA_RATIO,selectSourceZoom=null,keepTriangle=null){
  const sourceProjection=this.getProjection()
  if(!sourceProjection||!targetProjection||equivalent(sourceProjection,targetProjection))return getTile.call(this,z,x,y,pixelRatio,targetProjection)
  const sourceGrid=this.getTileGridForProjection(sourceProjection)
  const targetGrid=this.getTileGridForProjection(targetProjection)
  const coord=this.getTileCoordForTileUrlFunction([z,x,y],targetProjection)||[z,x,y]
  const coverage=!sourceProjection.isGlobal()&&(sourceGrid.getExtent()??sourceProjection.getExtent())
  if(coverage&&!tileOverlapsCoverage(targetGrid.getTileCoordExtent(coord),coverage,sourceProjection,targetProjection)){
   const empty=new ImageTile([z,x,y],TileState.EMPTY,'',null,()=>{});empty.key=this.getKey();return empty
  }
  const original=sourceGrid.getZForResolution
  const hadOwn=Object.prototype.hasOwnProperty.call(sourceGrid,'getZForResolution')
  // The output canvas follows the screen (reprojectionPixelRatio); the stitch
  // of source images stays at their own resolution, so source pixels are
  // resampled once (by the warp), not first upscaled into the stitch.
  const effectiveRatio=this.reprojectionPixelRatio?.(pixelRatio,z,targetGrid)??this.getTilePixelRatio(pixelRatio)
  const stitchRatio=this.getTilePixelRatio(pixelRatio)
  const targetSize=targetGrid.getTileSize(z)
  const [targetWidth,targetHeight]=typeof targetSize==='number'?[targetSize,targetSize]:targetSize
  const outputArea=Math.round(targetWidth*stitchRatio)*Math.round(targetHeight*stitchRatio)
  const maxArea=outputArea*areaRatio
  const owner=this
  let scale=1
  let currentTriangulation,sourceBoxes=null
  const getTriangles=Triangulation.prototype.getTriangles
  // ReprojTile calls getTriangles() immediately before selecting source zoom.
  // Capture only this projection pair and only during this synchronous call.
  Triangulation.prototype.getTriangles=function(...args){
   const result=getTriangles.apply(this,args)
   if(this.sourceProj_===sourceProjection && this.targetProj_===targetProjection)currentTriangulation=this
   return result
  }
  try{
   // ReprojTile selects the source zoom synchronously, before enumerating tiles.
   sourceGrid.getZForResolution=function(resolution,...args){
    // Culling (band layers): only triangles touching the caller's pixels are
    // kept, so the source footprint, its tiles and the drawing shrink with them.
    if(keepTriangle&&currentTriangulation&&!sourceBoxes){
     currentTriangulation.triangles_=currentTriangulation.triangles_.filter(triangle=>keepTriangle(triangle.target))
     sourceBoxes=currentTriangulation.triangles_.map(({source:[a,b,c]})=>[Math.min(a[0],b[0],c[0]),Math.min(a[1],b[1],c[1]),Math.max(a[0],b[0],c[0]),Math.max(a[1],b[1],c[1])])
    }
    let sourceZ=Number.isInteger(requestedZoom)?Math.max(this.getMinZoom(),Math.min(this.getMaxZoom(),requestedZoom)):original.call(this,resolution,...args)
    const extent=sourceFootprint(owner,sourceProjection,targetProjection,sourceGrid,targetGrid,coord,resolution,currentTriangulation)
    if(extent&&selectSourceZoom){
     const selected=selectSourceZoom(extent,{resolution,sourceZoom:sourceZ})
     if(Number.isInteger(selected))sourceZ=Math.max(sourceGrid.getMinZoom(),Math.min(sourceGrid.getMaxZoom(),selected))
    }
    if(!extent){sourceGrid.getZForResolution.lastZoom=sourceZ;return sourceZ}
    for(;sourceZ>=sourceGrid.getMinZoom();sourceZ--){
     const [width,height]=estimateStitchSize(extent,sourceProjection,sourceGrid,sourceZ,stitchRatio)
     // Avoid excessive image loading independently of the stitch budget.
     if(Math.round(width)*Math.round(height)<=outputArea*nativeRatio){
      scale=stitchScale(width,height,maxArea)
      sourceGrid.getZForResolution.lastZoom=sourceZ
      return sourceZ
     }
    }
    throw BUDGET_EXCEEDED
   }
   // Source tiles in the footprint's box but under no kept triangle are skipped.
   let tile
   if(keepTriangle){
    const ownInternal=Object.prototype.hasOwnProperty.call(this,'getTileInternal'),internal=this.getTileInternal,worldWidth=sourceProjection.canWrapX()?getWidth(sourceProjection.getExtent()):0
    this.getTileInternal=function(tz,tx,ty,...rest){
     if(sourceBoxes&&tz===sourceGrid.getZForResolution.lastZoom){
      const e=sourceGrid.getTileCoordExtent([tz,tx,ty])
      const under=box=>[0,worldWidth,-worldWidth].some(shift=>box[0]<e[2]+shift&&box[2]>e[0]+shift&&box[1]<e[3]&&box[3]>e[1])
      if(!sourceBoxes.some(under))return null
     }
     return internal.call(this,tz,tx,ty,...rest)
    }
    try{tile=getTile.call(this,z,x,y,pixelRatio,targetProjection)}
    finally{if(ownInternal)this.getTileInternal=internal;else delete this.getTileInternal}
   }else tile=getTile.call(this,z,x,y,pixelRatio,targetProjection)
   // ReprojTile draws the stitch at its own pixel ratio: undo that for the stitch.
   const stitchFactor=scale*stitchRatio/effectiveRatio
   if(stitchFactor!==1 && tile.sourceTileGrid_){
    // ReprojTile uses this grid twice: first for the real source extents, then
    // for the stitch resolution. Preserve the former and scale only the latter.
    const stitchGrid=Object.create(sourceGrid)
    stitchGrid.getTileCoordExtent=sourceGrid.getTileCoordExtent.bind(sourceGrid)
    stitchGrid.getResolution=level=>sourceGrid.getResolution(level)/stitchFactor
    tile.sourceTileGrid_=stitchGrid
   }
   return tile
  }catch(error){
   if(error!==BUDGET_EXCEEDED)throw error
   // No source zoom fits: an empty tile is preferable to an unsafe allocation.
   const empty=new ImageTile([z,x,y],TileState.EMPTY,'',null,()=>{})
   empty.key=this.getKey()
   return empty
  }finally{
   Triangulation.prototype.getTriangles=getTriangles
   if(hadOwn)sourceGrid.getZForResolution=original;else delete sourceGrid.getZForResolution
  }
 }
 source.getTile=function(z,x,y,pixelRatio,targetProjection){return guardedTile.call(this,z,x,y,pixelRatio,targetProjection)}
 // Reuse the same bounds when a contour band requests a specific source zoom.
 source.getTileAtSourceZoom=function(z,x,y,pixelRatio,targetProjection,sourceZoom,areaRatio,nativeRatio,selectSourceZoom,keepTriangle){return guardedTile.call(this,z,x,y,pixelRatio,targetProjection,sourceZoom,areaRatio,nativeRatio,selectSourceZoom,keepTriangle)}
}
