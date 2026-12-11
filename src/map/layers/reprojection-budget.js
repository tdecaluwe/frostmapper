import ImageTile from 'ol/ImageTile.js'
import TileState from 'ol/TileState.js'
import ReprojTile from 'ol/reproj/Tile.js'
import Triangulation from 'ol/reproj/Triangulation.js'
import {ERROR_THRESHOLD} from 'ol/reproj/common.js'
import {calculateSourceExtentResolution} from 'ol/reproj.js'
import {equivalent,getTransform} from 'ol/proj.js'
import {createEmpty,extend,getArea,getIntersection,getWidth,wrapAndSliceX} from 'ol/extent.js'
import {withSharedTriangulation} from '../reprojection/shared-triangulation.js?v=responsive-v7'

// The stitched source canvas may use at most 9× the output tile area.
// For a 256×256 tile at pixel ratio 1, this is 589,824 pixels (~2.25 MiB RGBA).
export const MAX_SOURCE_AREA_RATIO = 9
// Limit decoded source-image load as well as the stitch buffer. Ordinary 3×3
// source tiles remain at their preferred zoom; extreme polar footprints can
// fall back to a coarser source zoom before loading thousands of images.
export const MAX_NATIVE_SOURCE_AREA_RATIO = 32
const guardedSources = new WeakSet()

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

// Grid adapters: OpenLayers' reprojected tile (ol/reproj/Tile.js) is built
// from a source grid and a target grid. Instead of steering it while it is
// built, it is given grids that already answer as wanted. In OL 10.6.1 the
// tile asks the target grid for its tile's extent, the level's resolution and
// tile size and the grid's extent; and the source grid for the zoom to use
// (getZForResolution), tile ranges and extents, its extent, and (when
// drawing) the resolution of the stitch.

// The source grid at a fixed zoom, its stitch drawn at the level's resolution
// divided by `stitchFactor` (the screen's pixel ratio undone, and the stitch
// budget). Ranges and extents are the real grid's.
function sourceGridAt(grid,zoom,stitchFactor){
 const adapter=Object.create(grid)
 adapter.getZForResolution=()=>zoom
 adapter.getTileRangeForExtentAndZ=grid.getTileRangeForExtentAndZ.bind(grid)
 adapter.getTileCoordExtent=grid.getTileCoordExtent.bind(grid)
 adapter.getExtent=grid.getExtent.bind(grid)
 adapter.getResolution=level=>grid.getResolution(level)/stitchFactor
 return adapter
}
// The target grid whose tile at `coord` is a box of it: {x,y,width,height} in
// canvas pixels at `ratio`, once crop() is called. The tile is built (and
// triangulated) as the whole tile, so its triangles are the whole tile's (the
// same as the other band layers'); crop() then makes it draw only the box,
// on the same pixel grid.
function targetGridBox(grid,coord,box,ratio){
 const tile=grid.getTileCoordExtent(coord),pixel=grid.getResolution(coord[0])/ratio
 const extent=[tile[0]+box.x*pixel,tile[3]-(box.y+box.height)*pixel,tile[0]+(box.x+box.width)*pixel,tile[3]-box.y*pixel]
 const adapter=Object.create(grid),same=c=>c[0]===coord[0]&&c[1]===coord[1]&&c[2]===coord[2]
 let cropped=false
 adapter.crop=()=>{cropped=true}
 adapter.getTileCoordExtent=(c,dest)=>cropped&&same(c)?extent.slice():grid.getTileCoordExtent(c,dest)
 adapter.getTileSize=level=>cropped&&level===coord[0]?[box.width/ratio,box.height/ratio]:grid.getTileSize(level)
 return adapter
}

// Bounding boxes of the source triangles, for the source tiles under them.
function sourceBoxes(triangulation){
 return triangulation.getTriangles().map(({source:[a,b,c]})=>[Math.min(a[0],b[0],c[0]),Math.min(a[1],b[1],c[1]),Math.max(a[0],b[0],c[0]),Math.max(a[1],b[1],c[1])])
}

/**
 * A reprojected tile of `source` for target tile z/x/y, within the budgets
 * above: OpenLayers' reprojected tile (or `TileClass`, a subclass), built
 * from grid adapters.
 * - zoom: the source zoom to use (a band's); else OpenLayers' choice.
 * - box: only this part of the tile ({x,y,width,height} in canvas pixels).
 * - keep(targetTriangle): only the triangles passing it (a band's pixels);
 *   only source tiles under them are loaded: under keep.footprint(triangle)
 *   (source boxes of the pixels it carries), if given, else the whole triangle.
 * - sourceTile(z,x,y,pixelRatio,projection): the source tiles (default: the
 *   source's own getTileInternal).
 * The canvas is at the source's reprojection pixel ratio (the screen's, see
 * refreshable-tile-source.js); source images are stitched at their own
 * resolution, scaled down further if the stitch would exceed its budget. If no
 * source zoom fits the budget the tile is empty.
 */
export function reprojectTile(source,{z,x,y,pixelRatio,projection:targetProjection,zoom=null,box=null,keep=null,TileClass=ReprojTile,sourceTile=null}){
 const sourceProjection=source.getProjection()
 const sourceGrid=source.getTileGridForProjection(sourceProjection),targetGrid=source.getTileGridForProjection(targetProjection)
 const coord=source.getTileCoordForTileUrlFunction([z,x,y],targetProjection)||[z,x,y]
 const empty=()=>{const tile=new ImageTile([z,x,y],TileState.EMPTY,'',null,()=>{});tile.key=source.getKey();return tile}
 const coverage=!sourceProjection.isGlobal()&&(sourceGrid.getExtent()??sourceProjection.getExtent())
 if(coverage&&!tileOverlapsCoverage(targetGrid.getTileCoordExtent(coord),coverage,sourceProjection,targetProjection))return empty()
 const ratio=source.reprojectionPixelRatio?.(pixelRatio,z,targetGrid)??source.getTilePixelRatio(pixelRatio),stitchRatio=source.getTilePixelRatio(pixelRatio)
 const getTile=sourceTile?(tz,tx,ty,r)=>sourceTile(tz,tx,ty,r,sourceProjection):(tz,tx,ty,r)=>source.getTileInternal(tz,tx,ty,r,sourceProjection)
 // Culled: source tiles in the footprint's range but under no kept triangle
 // are not loaded.
 let under=null,pad=0
 const worldWidth=sourceProjection.canWrapX()?getWidth(sourceProjection.getExtent()):0
 const getSourceTile=(tz,tx,ty,r)=>{
  if(under){
   const e=sourceGrid.getTileCoordExtent([tz,tx,ty])
   if(!under.some(b=>[0,worldWidth,-worldWidth].some(shift=>b[0]-pad<e[2]+shift&&b[2]+pad>e[0]+shift&&b[1]-pad<e[3]&&b[3]+pad>e[1])))return null
  }
  return getTile(tz,tx,ty,r)
 }
 const build=(sourceZ,stitchFactor)=>{
  pad=2*sourceGrid.getResolution(sourceZ)
  const tileGrid=box?targetGridBox(targetGrid,coord,box,ratio):targetGrid
  const tile=new TileClass(sourceProjection,sourceGridAt(sourceGrid,sourceZ,stitchFactor),targetProjection,tileGrid,[z,x,y],coord,ratio,source.getGutter(),getSourceTile,source.reprojectionErrorThreshold_,source.renderReprojectionEdges_,source.tileOptions)
  tileGrid.crop?.();tile.key=source.getKey();return tile
 }
 // The tile's triangulation, as OpenLayers' tile computes it (the same one:
 // the shared triangulation hands the tile the triangles computed here,
 // culled the same way).
 const targetExtent=targetGrid.getTileCoordExtent(coord),maxTargetExtent=targetGrid.getExtent()
 const limitedTarget=maxTargetExtent?getIntersection(targetExtent,maxTargetExtent):targetExtent
 const projectionExtent=sourceProjection.getExtent()
 let maxSourceExtent=sourceGrid.getExtent()
 if(projectionExtent)maxSourceExtent=maxSourceExtent?getIntersection(maxSourceExtent,projectionExtent):projectionExtent
 const targetResolution=targetGrid.getResolution(coord[0])
 const sourceResolution=getArea(limitedTarget)?calculateSourceExtentResolution(sourceProjection,targetProjection,limitedTarget,targetResolution):NaN
 const preferred=Number.isInteger(zoom)?Math.max(sourceGrid.getMinZoom(),Math.min(sourceGrid.getMaxZoom(),zoom)):Number.isFinite(sourceResolution)&&sourceResolution>0?sourceGrid.getZForResolution(sourceResolution):sourceGrid.getMinZoom()
 // Invalid geometry: OpenLayers' tile makes itself empty.
 if(!(Number.isFinite(sourceResolution)&&sourceResolution>0))return build(preferred,stitchRatio/ratio)
 return withSharedTriangulation(()=>{
  const triangulation=new Triangulation(sourceProjection,targetProjection,limitedTarget,maxSourceExtent,sourceResolution*(source.reprojectionErrorThreshold_??ERROR_THRESHOLD),targetResolution)
  if(!triangulation.getTriangles().length)return build(preferred,stitchRatio/ratio)
  if(keep)under=keep.footprint?triangulation.getTriangles().flatMap(keep.footprint):sourceBoxes(triangulation)
  let extent=triangulation.calculateSourceExtent()
  if(maxSourceExtent){
   if(sourceProjection.canWrapX()){
    extent[1]=Math.max(maxSourceExtent[1],Math.min(maxSourceExtent[3],extent[1]))
    extent[3]=Math.max(maxSourceExtent[1],Math.min(maxSourceExtent[3],extent[3]))
   }else extent=getIntersection(extent,maxSourceExtent)
  }
  if(!extent.every(Number.isFinite))return empty()
  if(!(getArea(extent)>0))return build(preferred,stitchRatio/ratio)
  // Budgets are relative to the whole tile's area at the source's ratio.
  const size=targetGrid.getTileSize(z),[w,h]=typeof size==='number'?[size,size]:size
  const outputArea=Math.round(w*stitchRatio)*Math.round(h*stitchRatio)
  for(let sourceZ=preferred;sourceZ>=sourceGrid.getMinZoom();sourceZ--){
   const [width,height]=estimateStitchSize(extent,sourceProjection,sourceGrid,sourceZ,stitchRatio)
   // Avoid excessive image loading independently of the stitch budget.
   if(Math.round(width)*Math.round(height)<=outputArea*MAX_NATIVE_SOURCE_AREA_RATIO)return build(sourceZ,stitchScale(width,height,outputArea*MAX_SOURCE_AREA_RATIO)*stitchRatio/ratio)
  }
  // No source zoom fits: an empty tile is preferable to an unsafe allocation.
  return empty()
 },keep)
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
