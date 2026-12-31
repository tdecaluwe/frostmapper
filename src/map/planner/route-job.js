// Pool job (src/workers/pool.js): terrain routes between waypoints. Legs are
// cached per worker; route jobs share the 'route' affinity key, so they
// usually land on the worker holding the cache. Elevation tiles come from the
// page's shared elevation level (elevation-level.js), and waiting for them
// releases the worker; a newer request cancels this one (ctx.signal).
import {elevation} from '../terrain/elevation.js?v=route-compulsory-cut-resample-aligned-release-v1'
import {directLeg, groundDistance, makeCorridor, expandCorridor, makeRefinementCorridor, findLegInWorker} from './routing.js?v=route-scorer-combined-v1'
import {terrainGrid, planNativeRows, MAX_TERRAIN_ZOOM, METERS_PER_PIXEL} from './terrain-grid.js?v=route-compulsory-cut-coarse-page-wave-v1'
import {isDirect} from './cost.js?v=route-scorer-combined-v1'
import {makeEdgeScorer, refineLegInWorker} from './refine-leg.js?v=route-compulsory-cut-live-both-clip-release-v1'
import {padHeights, slopeField} from '../terrain/slope.js?v=route-normal-rolling64default-v1'
import {collectSampleBounds, routingWindows, finalHaloPlan, collectRoutingBlocks, createRoutingElevation, fineFieldAdmission, fieldSampleIndex, ROUTING_BLOCK, routingField} from './routing-terrain.js?v=route-compulsory-cut-terminal-idle-release-active-v1'
import {completeMaskedTerrain, isTerrainUnavailable, recoverMaskedBlocks, smoothedField} from '../terrain/terrain-field.js?v=route-compulsory-cut-resample-aligned-release-v1'

const legs = new Map()
const MAX_COARSE_PASSES = 4
const NEIGHBOURS = [-1, 0, 1].flatMap(dy => [-1, 0, 1].map(dx => [dx, dy]))
const SMOOTHED_TILES = 32

// Terrain legs route on the steepness layer's terrain: heights smoothed as
// in slope.js (feature-preserving, from the tile and its eight neighbours)
// and the Horn slope of those heights, so the planner and the map agree on
// what is steep. A neighbour that cannot be loaded repeats the tile's edge.
// Finished smoothed tiles are kept in `cache` (most recent SMOOTHED_TILES):
// one per worker for route jobs, else one per tile loader. Only finished
// ones, so a cancelled job never cancels another job's tile.
const smoothedCaches = new WeakMap()
const cacheFor = loadTile => {
 if (!smoothedCaches.has(loadTile)) smoothedCaches.set(loadTile, new Map())
 return smoothedCaches.get(loadTile)
}
async function smoothedTile(loadTile, z, x, y, cache = cacheFor(loadTile)) {
 const n = 2 ** z, key = `${z}/${((x % n) + n) % n}/${y}`
 if (cache.has(key)) {
  const field = cache.get(key)
  cache.delete(key)
  cache.set(key, field)
  return field
 }
 const neighbour = (dx, dy) => y + dy < 0 || y + dy >= n ? null
  : loadTile(z, x + dx, y + dy).catch(error => { if (error?.name === 'AbortError') throw error; return null })
 const centre = await loadTile(z, x, y)
 const tiles = await Promise.all(NEIGHBOURS.map(([dx, dy]) => dx || dy ? neighbour(dx, dy) : centre))
 const field = slopeField(padHeights(tiles), z, y)
 cache.set(key, field)
 if (cache.size > SMOOTHED_TILES) cache.delete(cache.keys().next().value)
 return field
}

// Heights (and slope, as percent grade) at the corridor's nodes. With
// `smooth`, from smoothed tiles: `smoothed(z, x, y)` where it is a function
// (the shared terrain, terrain-field.js), else smoothedTile with `smoothed`
// as its cache; otherwise the raw DEM, its
// slope from the bilinear surface. `zoom` asks for that DEM zoom instead of
// the one matching the node spacing (still lowered to stay within the tile
// budget).
export async function terrain(corridor, cancelled, loadTile, smooth = true, smoothed, zoom, loadFineField, prefetch, planCoarse, maskedGPU, maskedZoom) {
 const {nodes, spacing} = corridor
 const {z, size, tiles, locate, samples} = terrainGrid(corridor, zoom)
 if(!loadFineField&&maskedGPU&&(z===maskedZoom||
   maskedZoom===MAX_TERRAIN_ZOOM-1&&z===MAX_TERRAIN_ZOOM&&maskedGPU.keepAtFinest))loadFineField=maskedGPU
 if (loadFineField) collectRoutingBlocks(tiles, samples, spacing, size)
 const requests = [...tiles.values()]
 const clipped=requests.length>0&&loadFineField?.clipFinal?.(z)&&samples.every(sample=>
  !sample||(Number.isFinite(sample.left)&&Number.isFinite(sample.top)))
 let native
 if(clipped){
  collectSampleBounds(corridor,tiles,size,samples)
  for(const tile of requests)tile.windows=routingWindows(tile.blocks,tile.bounds,true)
  const rows=planNativeRows(z,requests,false)
  native=finalHaloPlan(z,requests)
  for(const tile of requests)tile.crop={windows:tile.windows,halo:tile.halo,omitted:tile.omitted,rows}
 }
 if(loadFineField)loadFineField.planRows?.(z,requests,false,false,native)
 else planCoarse?.(z,requests,true)
 const warmTerminal = z === MAX_TERRAIN_ZOOM - 1 ? prefetch?.() : null
 let cursor = 0
 const nextRequest = loadFineField?.admit?.(z, requests) ?? (() => requests[cursor++])
 const loading = Promise.all(Array.from({length: Math.min(loadFineField && loadFineField!==maskedGPU ? 16 : 8, requests.length)}, async () => {
  while (!cancelled()) {
   const tile = nextRequest()
   if (!tile) break
   try {
    tile.data = !smooth ? {heights: await loadTile(z, tile.tx, tile.ty)}
     : loadFineField ? await loadFineField(z,tile.tx,tile.ty,tile.blocks,tile.crop)
     : typeof smoothed === 'function' ? await smoothed(z, tile.tx, tile.ty)
     : await smoothedTile(loadTile, z, tile.tx, tile.ty, smoothed)
   } catch (error) { if (error?.name === 'AbortError') throw error }
  }
 }))
 if (typeof warmTerminal === 'function') warmTerminal()
 await loading
 const hasSparse=requests.some(tile=>tile.data?.sparse)
 const missing=new Map()
 const markSparseMiss=(...samples)=>{
  for(const [field,index] of samples){
   if(!field?.sparse||(Number.isFinite(field.heights[index])&&Number.isFinite(field.grades[index])))continue
   if(!missing.has(field))missing.set(field,new Set())
   missing.get(field).add((index>>13)*8+((index&255)>>5))
  }
 }
 if(clipped)for(const tile of requests)if(tile.data?.covered){
  const {restore,covered,fill}=tile.data
  Object.assign(tile,{restore,covered,fill})
 }
 async function restore(){
  const pending=requests.filter(tile=>tile.restore)
  let index=0
  await Promise.all(Array.from({length:Math.min(8,pending.length)},async()=>{
   while(!cancelled()&&index<pending.length)await pending[index++].restore()
  }))
 }
 if(clipped&&samples.some(sample=>sample?.pixels.some(([tile,offset])=>{
  const {covered,blocks}=tile??{}
  if(!covered)return false
  const x=offset&255,y=offset>>8
  return blocks.has((y>>5)*8+(x>>5))&&!(covered[y*8+(x>>5)]&(1<<(x&31)))
 })))await restore()
 const heights = new Float64Array(samples.length).fill(NaN)
 const grades = new Float64Array(samples.length).fill(NaN)
 const read = (sample, out) => {
  if (!sample) return null
  const {fx, fy, metersPerPixel, pixels} = sample
  const pa=pixels[0],pb=pixels[1],pc=pixels[2],pd=pixels[3]
  const ta=pa[0]?.data,tb=pb[0]?.data,tc=pc[0]?.data,td=pd[0]?.data
  const ia=fieldSampleIndex(ta,pa[1]),ib=fieldSampleIndex(tb,pb[1])
  const ic=fieldSampleIndex(tc,pc[1]),id=fieldSampleIndex(td,pd[1])
  const a=ta?.heights[ia],b=tb?.heights[ib],c=tc?.heights[ic],d=td?.heights[id]
  const ix=1-fx,iy=1-fy
  const height=(a*ix+b*fx)*iy+(c*ix+d*fx)*fy
  if(!Number.isFinite(height)){
   if(hasSparse)markSparseMiss([ta,pa[1]],[tb,pb[1]],[tc,pc[1]],[td,pd[1]])
   return null
  }
  const ga=ta?.grades,gb=tb?.grades,gc=tc?.grades,gd=td?.grades
  const point=out??{}
  point.height=height
  if(ga&&gb&&gc&&gd){
   point.grade=100*((ga[ia]*ix+gb[ib]*fx)*iy+(gc[ic]*ix+gd[id]*fx)*fy)
  }else{
   // Differentiate the bilinear DEM in both directions.
   const dx=(b-a)*iy+(d-c)*fy,dy=(c-a)*ix+(d-b)*fx
   point.grade=100*Math.hypot(dx,dy)/metersPerPixel
  }
  return point
 }
 // Keep the lowest local pixel spacing and the original logical sample order.
 const scratch={height:0,grade:0}
 let pixelSpacing=Infinity
 for(let i=0;i<samples.length;i++){
  const sample=samples[i]
  if(!sample)continue
  pixelSpacing=Math.min(pixelSpacing,sample.metersPerPixel)
  if(read(sample,scratch)){
   heights[i]=scratch.height
   grades[i]=scratch.grade
  }
 }
 const field = {heights, grades, traceSpacing: Math.min(spacing, pixelSpacing) / 2, sample: point => read(locate(point))}
 if (smooth) Object.assign(field, pixelSampler(tiles, size,hasSparse?markSparseMiss:null))
 if(hasSparse){
  field.sparseShortcut=true
  Object.defineProperty(field,'missed',{get:()=>missing.size>0})
  Object.defineProperty(field,'missedTiles',{get:()=>missing.size})
  field.restoreDense=()=>terrain(corridor,cancelled,loadTile,smooth,smoothed,z,undefined,undefined,planCoarse)
  let restored=0,attempts=0
  field.recoverMisses=async()=>{
   const patch=attempts++===0
   const needed=requests.filter(tile=>missing.has(tile.data)&&tile.data.sparse)
   if(!needed.length||restored+needed.length>24)return false
   let next=0,failed=false,rowsPlanned=false
   await Promise.all(Array.from({length:Math.min(8,needed.length)},async()=>{
    while(!cancelled()&&!failed){
     const tile=needed[next++]
     if(!tile)break
     const previous=tile.data
     try{
      const blocks=new Set()
      if(patch)for(const b of missing.get(previous)){
       const col=b%8,row=b>>3
       for(let y=Math.max(0,row-1);y<=Math.min(7,row+1);y++){
        for(let x=Math.max(0,col-1);x<=Math.min(7,col+1);x++){
         const adjacent=y*8+x
         if(!previous.covered.has(adjacent))blocks.add(adjacent)
        }
       }
      }
      if(blocks.size&&await maskedGPU?.recover?.(previous,blocks)){
       missing.delete(previous)
       continue
      }
      if(!patch&&await maskedGPU?.complete?.(previous)){
       missing.delete(previous)
       restored++
       continue
      }
      if(!rowsPlanned){planCoarse?.(z,requests,true);rowsPlanned=true}
      const dense=await smoothed(z,tile.tx,tile.ty)
      if(!dense||dense.sparse){failed=true;break}
      previous.heights=dense.heights
      previous.grades=dense.grades
      previous.sparse=false
      missing.delete(previous)
      restored++
     }catch(error){
      if(error?.name==='AbortError')throw error
      failed=true
     }
    }
   }))
   return !failed&&!cancelled()
  }
 }
 if(clipped){
  const fill=refinementFill(tiles,size,field.traceSpacing,cancelled)
  fill.install(field)
  field.resumePixels=fill.resume
  field.beforeRelax=points=>fill.beforeRelax(points,restore)
  field.isDeferred=fill.isDeferred
  field.restoreFinalBounds=restore
  field.ensureProfile=fill.profile
 }
 return field
}

const RELAXATION_SWEEPS=30
// Original point coordinates stay in a single longitude chart. Return
// null near the seam or outside the Mercator latitude range.
function relaxationEnvelope(points,sweeps=RELAXATION_SWEEPS) {
 const limit=85.05112878,rounding=1e-10
 const boxes=new Float64Array(4*points.length)
 let left=180,right=-180
 for(let i=0;i<points.length;i++){
  const [lon,lat]=points[i]
  if(!Number.isFinite(lon)||!Number.isFinite(lat)||Math.abs(lat)>limit-1e-5||
     Math.abs(lon)>180-1e-5)return null
  left=Math.min(left,lon);right=Math.max(right,lon)
  const k=4*i
  boxes[k]=boxes[k+1]=lon
  boxes[k+2]=boxes[k+3]=lat
 }
 if(right-left>=90)return null
 // A proposal is one half the current vertex plus a quarter of each
 // neighbour. The padding encloses the rounding of the existing Float64
 // formulas (including the two longitude wraps) inside this chart.
 // Keep the previous bounds too, since the cost test can reject a move.
 for(let turn=0;turn<sweeps;turn++){
  for(const parity of [1,2]) for(let i=parity;i<points.length-1;i+=2){
   const k=i*4
   for(let axis=0;axis<4;axis+=2){
    const lo=k+axis,hi=lo+1
    const lower=boxes[lo]*.5+(boxes[lo-4]+boxes[lo+4])*.25-rounding
    const upper=boxes[hi]*.5+(boxes[hi-4]+boxes[hi+4])*.25+rounding
    boxes[lo]=Math.min(boxes[lo],lower)
    boxes[hi]=Math.max(boxes[hi],upper)
   }
  }
 }
 return boxes
}

// Score segments in Mercator pixels using the same projection as the
// route. Round the rectangle outward for endpoint arithmetic and corners.
function scanRelaxationEnvelope(points,size,mark){
 const boxes=relaxationEnvelope(points)
 if(!boxes)return false
 const mx=lon=>(lon+180)/360*size-.5
 const my=lat=>Math.max(0,Math.min(size-1,
  (1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)*size/2-.5))
 for(let i=0;i+4<boxes.length;i+=4){
  const l=Math.floor(mx(Math.min(boxes[i],boxes[i+4]))-1e-5)
  const r=Math.floor(mx(Math.max(boxes[i+1],boxes[i+5]))+1e-5)+1
  const t=Math.max(0,Math.floor(my(Math.max(boxes[i+3],boxes[i+7]))-1e-5))
  const b=Math.min(size-1,Math.floor(my(Math.min(boxes[i+2],boxes[i+6]))+1e-5)+1)
  mark(l,r,t,b)
 }
 return true
}

const DEFERRED_PIXEL=Symbol('Terrain pixel not computed')

// The same packed blocks still exist. Only their pixel coverage is partial.
// A successful read takes the regular sampler path with no mask lookup.
function refinementFill(tiles,size,spacing,cancelled){
 const keyed=new Map()
 const mask=size-1,clamp=y=>Math.max(0,Math.min(mask,y))
 for(const tile of tiles.values())if(tile.data)keyed.set(tile.ty*65536+tile.tx,tile)
 const locate=([lon,lat])=>[((lon+180)/360)*size-.5,clamp((1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)*size/2-.5)]
 const crop=(tile,x,y)=>tile?.data&&tile.blocks.has((y>>5)*8+(x>>5))
 const has=(tile,x,y)=>!tile.covered||!!(tile.covered[y*8+(x>>5)]&(1<<(x&31)))

 function check(x,y){
  const left=Math.floor(x),top=Math.floor(y),bottom=clamp(top+1)
  let omitted=false
  for(const yy of [top,bottom])for(const xx of [left,left+1]){
   const px=xx&mask,tile=keyed.get((yy>>8)*65536+(px>>8)),u=px&255,v=yy&255
   if(!crop(tile,u,v))return
   omitted||=!has(tile,u,v)
  }
  if(omitted)throw DEFERRED_PIXEL
 }

 function mark(group,tile,u,v,lo,hi){
  const word=((1<<(hi-lo+1))-1)<<lo
  const request=hi-lo===31?-1:word
  const bits=request&~tile.covered[v*8+(u>>5)]
  if(!bits)return
  let bounds=group.get(tile)
  if(!bounds){bounds=new Int16Array(64*4).fill(-1);group.set(tile,bounds)}
  const col=u&~31
  const left=col+31-Math.clz32(bits&-bits),right=col+32-Math.clz32(bits)
  const b=4*((v>>5)*8+(u>>5))
  if(bounds[b]<0){
   bounds[b]=left;bounds[b+1]=right;bounds[b+2]=v;bounds[b+3]=v+1
  }else{
   bounds[b]=Math.min(bounds[b],left);bounds[b+1]=Math.max(bounds[b+1],right)
   bounds[b+2]=Math.min(bounds[b+2],v);bounds[b+3]=Math.max(bounds[b+3],v+1)
  }
 }

 function add(group,x,y,cluster){
  const left=Math.floor(x),top=Math.floor(y),bottom=clamp(top+1)
  for(const yy of [top,bottom])for(const xx of [left,left+1]){
   const px=xx&mask,tile=keyed.get((yy>>8)*65536+(px>>8)),u=px&255,v=yy&255
   if(!crop(tile,u,v))return false
   if(!tile.covered||has(tile,u,v))continue
   if(cluster){
    const lo=(u&31)&~3
    for(let row=v&~3;row<(v&~3)+4;row++)mark(group,tile,u,row,lo,lo+3)
   }else mark(group,tile,u,v,u&31,u&31)
  }
  return true
 }

 function addBox(group,left,right,top,bottom){
  for(let y=top;y<=bottom;y++)for(let col=left>>5;col<=right>>5;col++){
   const x=(col<<5)&mask,tile=keyed.get((y>>8)*65536+(x>>8)),u=x&255,v=y&255
   if(!tile?.covered||!crop(tile,u,v))continue
   mark(group,tile,u,v,col===(left>>5)?left&31:0,col===(right>>5)?right&31:31)
  }
 }

 async function apply(group){
  let index=0
  const entries=[...group]
  await Promise.all(Array.from({length:Math.min(8,entries.length)},async()=>{
   while(!cancelled()&&index<entries.length){
    const [tile,bounds]=entries[index++]
    await tile.fill(bounds,tile.covered)
   }
  }))
 }

 return {
  install(field){
   const sample=field.samplePixel,block=field.sampleSegmentBlock
   field.samplePixel=(x,y,result)=>sample(x,y,result)??(check(x,y),null)
   field.sampleSegmentBlock=(x,y,info,result)=>block(x,y,info,result)??(check(x,y),null)
  },
  resume(error,a,b){
   if(error!==DEFERRED_PIXEL)return null
   const group=new Map(),[ax,ay]=locate(a),[bx,by]=locate(b)
   const count=Math.ceil(groundDistance(a,b)/spacing)
   let dx=bx-ax
   if(dx>size/2)dx-=size
   if(dx<-size/2)dx+=size
   const dy=by-ay
   for(let n=0;n<=count;n++){
    const t=n/count
    if(!add(group,ax+dx*t,ay+dy*t,true))return {blocked:true}
   }
   if(!group.size)throw Error('Terrain fill requested for covered pixels')
   return {pending:apply(group)}
  },
  isDeferred(error){return error===DEFERRED_PIXEL},
  async beforeRelax(points,restore){
   const group=new Map()
   if(!scanRelaxationEnvelope(points,size,(...rect)=>addBox(group,...rect))){
    await restore()
   }else{
    if(group.size)await apply(group)
   }
  },
  async profile(points){
   const group=new Map()
   // Profile nodes can have some missing corners. Do not stop collecting
   // the other corners just because one is absent.
   for(const [lon,lat] of points)if(Math.abs(lat)<=85.05112878){
    const [px,py]=locate([lon,lat]),x=Math.floor(px),y=Math.floor(py)
    addBox(group,x,x+1,y,clamp(y+1))
   }
   if(group.size)await apply(group)
  },
 }
}

// For scoring segments (refine-leg.js): `toPixel(point)` gives a point's
// position in this zoom's pixels, and `samplePixel(x, y)` the height and
// grade there, read as `sample` does (bilinear, pixel centres at .5) but
// without projecting each sample or allocating per pixel. Segments are then
// sampled along a straight line in Web Mercator, within a metre of the
// geodesic over a few kilometres.
function pixelSampler(tiles, size, markSparseMiss) {
 const byKey = new Map(), mask = size - 1
 const clampY = y => Math.max(0, Math.min(mask, y))
 const keyOf = (x, y) => (y >> 8) * 65536 + ((x & mask) >> 8)
 for (const {tx, ty, data} of tiles.values()) if (data?.grades) byKey.set(ty * 65536 + tx, data)

 const interpolate = (a, b, c, d, ai, bi, ci, di, fx, fy, ix, iy) =>
  (a[ai] * ix + b[bi] * fx) * iy +
  (c[ci] * ix + d[di] * fx) * fy

 return {
  pixelWidth: size,
  boundedHeights: [...tiles.values()].every(({data}) =>
   !data?.heights || data.heights instanceof Float32Array),
  toPixel: ([lon, lat]) => [((lon + 180) / 360) * size - 0.5,
   clampY((1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) * size / 2 - 0.5)],
  prepareSegmentBlock(ax, ay, dx, dy, block) {
   const left=Math.floor(ax),top=Math.floor(ay)
   const tile=byKey.get(keyOf(left,top))
   if(!tile)return false
   const stride=tile.blockOffsets?ROUTING_BLOCK:256
   const originX=Math.floor(left/stride)*stride,originY=Math.floor(top/stride)*stride
   const bx=ax+dx,by=ay+dy
   // Each computed sample lies between the computed endpoints. Both
   // bilinear corners must stay in the same packed block or dense tile.
   if(Math.min(ax,bx)<originX || Math.max(ax,bx)>=originX+stride-1 ||
    Math.min(ay,by)<originY || Math.max(ay,by)>=originY+stride-1)return false
   const offset=tile.blockOffsets?fieldSampleIndex(tile,(top&255)*256+(left&255))-
    ((top-originY)*stride+left-originX):0
   if(offset<0)return false
   block.tile=tile
   block.originX=originX
   block.originY=originY
   block.offset=offset
   block.stride=stride
   return true
  },
  sampleSegmentBlock(x,y,block,sample) {
   const {tile,originX,originY,offset,stride}=block
   const left=Math.floor(x),top=Math.floor(y)
   const fx=x-left,fy=y-top
   const oneMinusX = 1 - fx, oneMinusY = 1 - fy
   const a=offset+(top-originY)*stride+left-originX
   const c=a+stride
   const height=interpolate(tile.heights,tile.heights,tile.heights,tile.heights,a,a+1,c,c+1,fx,fy, oneMinusX, oneMinusY)
   const grade=interpolate(tile.grades,tile.grades,tile.grades,tile.grades,a,a+1,c,c+1,fx,fy, oneMinusX, oneMinusY)
   if(!Number.isFinite(height)||!Number.isFinite(grade)){
    markSparseMiss?.([tile,a],[tile,a+1],[tile,c],[tile,c+1])
    return null
   }
   sample.height=height
   sample.grade=100*grade
   return sample
  },
  samplePixel(x, y, sample = {}) {
   const left = Math.floor(x), top = Math.floor(y), bottom = clampY(top + 1)
   const a = byKey.get(keyOf(left, top))
   if (!a) return null
   const ix = left & 255, iy = (top & 255) * 256
   const nextX = (left + 1) & 255, nextY = (bottom & 255) * 256
   const b = nextX ? a : byKey.get(keyOf(left + 1, top))
   const sameRowTile = bottom === top || nextY !== 0
   const c = sameRowTile ? a : byKey.get(keyOf(left, bottom))
   const d = sameRowTile ? b : nextX ? c : byKey.get(keyOf(left + 1, bottom))
   if (!b || !c || !d) return null
   const fx = x - left, fy = y - top
   let ai = ix + iy, bi = nextX + iy, ci = ix + nextY, di = nextX + nextY
   if (a.blockOffsets || b.blockOffsets || c.blockOffsets || d.blockOffsets) {
    ai = fieldSampleIndex(a, ai)
    if (ai < 0) return null
    if (a.blockOffsets && ix % ROUTING_BLOCK !== ROUTING_BLOCK - 1 &&
      ((top % ROUTING_BLOCK) !== ROUTING_BLOCK - 1 || bottom === top)) {
     bi = ai + 1
     ci = ai + (bottom === top ? 0 : ROUTING_BLOCK)
     di = ci + 1
    } else {
     bi = fieldSampleIndex(b, bi)
     ci = fieldSampleIndex(c, ci)
     di = fieldSampleIndex(d, di)
     if (bi < 0 || ci < 0 || di < 0) return null
    }
   }
   const oneMinusX = 1 - fx, oneMinusY = 1 - fy
   const height = interpolate(a.heights, b.heights, c.heights, d.heights, ai, bi, ci, di, fx, fy, oneMinusX, oneMinusY)
   const grade = interpolate(a.grades, b.grades, c.grades, d.grades, ai, bi, ci, di, fx, fy, oneMinusX, oneMinusY)
   if (!Number.isFinite(height) || !Number.isFinite(grade)){
    markSparseMiss?.([a,ai],[b,bi],[c,ci],[d,di])
    return null
   }
   sample.height = height
   sample.grade = 100 * grade
   return sample
  },
 }
}

// Keep complete fields along the coarse path when both refinement passes
// can share finest-zoom terrain. Sparse tiles elsewhere still use the
// ordinary missing-sample recovery when refinement needs more coverage.
export function finestPathTiles(path){
 const tilesWide=2**MAX_TERRAIN_ZOOM,size=tilesWide*256,keys=new Set()
 const pixel=([lon,lat])=>[
  (lon+180)/360*size-.5,
  Math.max(0,Math.min(size-1,(1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)/2*size-.5)),
 ]
 let previous
 for(const point of path){
  const current=pixel(point)
  if(previous){
   const [ax,ay]=previous,[sampleX,by]=current
   const dx=sampleX-ax
   const bx=dx>size/2?sampleX-size:dx<-size/2?sampleX+size:sampleX
   const left=Math.floor(Math.min(ax,bx)/256),right=Math.floor(Math.max(ax,bx)/256)
   const top=Math.floor(Math.min(ay,by)/256),bottom=Math.floor(Math.max(ay,by)/256)
   // Only local segments inform the dense-tile preference.
   if((right-left+1)*(bottom-top+1)<=16){
    for(let y=top;y<=bottom;y++)for(let x=left;x<=right;x++){
     keys.add(((x%tilesWide)+tilesWide)%tilesWide+'/'+y)
    }
   }
  }
  previous=current
 }
 return keys
}

async function solveTerrainLeg(a, b, weights, cancelled, loadTile, smoothed, pause, fineFieldLoader, showDraft, prefetch) {
 fineFieldLoader?.clearRows?.()
 let next = makeCorridor(a, b)
 let corridor, field, path, previousForecast
 let coarseActive=true
 const latitude = (a[1] + b[1]) / 2 * Math.PI / 180
 const minimumSpacing = Math.max(8, METERS_PER_PIXEL * Math.cos(latitude) / 2 ** MAX_TERRAIN_ZOOM)
 const search = (grid, sampled, frontier) =>
  findLegInWorker(grid, sampled, weights, makeEdgeScorer(grid, sampled, weights), frontier, pause, cancelled)
 try{
  for (let pass = 0; next && pass < MAX_COARSE_PASSES; pass++) {
   const before = performance.now()
   const sampled = await terrain(next, cancelled, loadTile, true, smoothed, undefined, undefined, undefined, fineFieldLoader?.planRows)
   const loaded = performance.now()
   if (cancelled()) return null
   const frontier = new Set()
   const candidate = await search(next, sampled, frontier)
   console.log('Router pass time','coarse',pass,Math.round(loaded-before),Math.round(performance.now()-loaded))
   if (cancelled()) return null
   if (candidate) {
    corridor = next
    field = sampled
    path = candidate
   }
   const expanded=pass+1<MAX_COARSE_PASSES?expandCorridor(next,frontier):null
   if(pass<=1&&candidate&&expanded&&fineFieldLoader?.forecastFirst){
    const wanted=new Set(candidate),positions=new Map()
    for(let i=0;i<next.nodes.length;i++)if(wanted.has(next.nodes[i]))positions.set(next.nodes[i],i)
    const current={margins:next.margins,cells:candidate.map(point=>positions.get(point))}
    if(pass===1&&previousForecast&&current.cells.every(Number.isInteger)){
     fineFieldLoader.forecastFirst({a,b,plans:[previousForecast,current],minimumSpacing},()=>coarseActive)
    }
    if(pass===0&&current.cells.every(Number.isInteger))previousForecast=current
   }
   next=expanded
  }
 }finally{coarseActive=false}
 if (!path) return null
 showDraft?.(path)
 fineFieldLoader?.maskedGPU?.notePath?.(path)

 let maskedFirst=false
 for (let pass = 0; pass < 2; pass++) {
  const finer = makeRefinementCorridor(corridor, path, minimumSpacing)
  if (!finer) break
  // The steepness layer's own zoom (z15, 2.2 m pixels). At the zoom matching
  // the node spacing (z14 for 8 m) smoothing spans twice the ground, and a
  // steep patch a few metres across, which the map shows at 30°+, reads as
  // 20–25° (Danskehytta, 62.100° N 7.532° E: 32° on the map, 25° at z14).
  const loadFineField = fineFieldLoader?.(pass)
  const prefetchFinal = !pass && loadFineField && prefetch ? () => prefetch(path, MAX_TERRAIN_ZOOM, finer) : null
  const before = performance.now()
  // GPU routing can share exactly the same covered blocks between two
  // passes at the finest zoom, then add only newly required blocks.
  const maskedGPU=pass===0||maskedFirst ? fineFieldLoader?.maskedGPU : null
  const maskedZoom=pass===0 ? MAX_TERRAIN_ZOOM-1 : MAX_TERRAIN_ZOOM
  let finerField = await terrain(finer, cancelled, loadTile, true, smoothed, MAX_TERRAIN_ZOOM,
   loadFineField, prefetchFinal, fineFieldLoader?.planDenseRows, maskedGPU, maskedZoom)
  if (cancelled()) return null
  const loaded = performance.now()
  let finerPath
  try{
   finerPath=await search(finer,finerField)
  }catch(error){
   if(!finerField.isDeferred?.(error))throw error
   await finerField.restoreFinalBounds()
   if(cancelled())return null
   finerPath=await search(finer,finerField)
  }
  if(finerField.missed&&!cancelled()){
   finerField=await finerField.restoreDense()
   finerPath=await search(finer,finerField)
  }
  console.log('Router pass time','fine',pass,Math.round(loaded-before),Math.round(performance.now()-loaded))
  if (cancelled()) return null
  if (!finerPath) break
  if(pass===0)maskedFirst=!!finerField.restoreDense
  corridor = finer
  field = finerField
  path = finerPath
 }
 fineFieldLoader?.clearFine?.()
 const before = performance.now()
 async function finish(deferRelaxation=false){
  const refined=await refineLegInWorker(path,field,corridor,weights,pause,cancelled,deferRelaxation)
  if(cancelled()||!refined)return null
  if(field.ensureProfile)await field.ensureProfile(refined)
  if(cancelled())return null
  return {points:refined,heights:refined.map(point=>{
   const h=field.sample(point)?.height
   return Number.isFinite(h)?Math.round(h*10)/10:null
  })}
 }
 let result
 for(let attempt=0;;attempt++){
  // A provisional trial can yield to repair before relaxing its path.
  // The last trial and any dense fallback always run full refinement.
  result=await finish(attempt<2)
  if(cancelled()||!field.missed)break
  // Each trial uses a fresh scorer and the unchanged exact search path.
  // Never publish a trial that accessed terrain outside the current mask.
  if(attempt<3&&await field.recoverMisses?.())continue
  field=await field.restoreDense()
  result=await finish()
  break
 }
 console.log('Router pass time','finish',0,Math.round(performance.now()-before),0)
 return result
}

// A straight (crow fly) leg: the geodesic, about every 25 m, with heights
// where the elevation tiles have them.
async function straightLeg(a, b, cancelled, loadTile) {
 const length = directLeg(a, b, 1).length
 const steps = Math.max(1, Math.min(400, Math.ceil(length / 25)))
 const points = directLeg(a, b, steps).points
 let field = null
 try {
  field = await terrain({nodes: points, spacing: length / steps, start: 0, end: points.length - 1}, cancelled, loadTile, false)
 } catch (error) { if (error?.name === 'AbortError') throw error }
 return {points, heights: points.map((_, i) => {
  const height = field?.heights[i]
  return Number.isFinite(height) ? Math.round(height * 10) / 10 : null
 })}
}

/** Plans `points` with `weights` (one set, or one per leg): per leg the
 * path, its heights (null when unknown) and whether the terrain route failed
 * (then the path is direct). Crow-fly legs are straight and never fail.
 * `loadTile(z, x, y)` resolves to a Terrarium tile's heights; `smoothed`
 * is either `(z, x, y)` → a smoothed tile {heights, grades} (the shared
 * terrain) or a Map keeping tiles smoothed here between calls (default: one
 * per loadTile). */
export async function planRoute(points, weights, {loadTile, cancelled = () => false, cache = legs, smoothed, pause, fineFieldLoader, showDraft, prefetch} = {}) {
 const paths = [], heights = [], failed = []
 const weightsOf = Array.isArray(weights) ? i => weights[i] : () => weights
 for (let i = 0; i + 1 < points.length && !cancelled(); i++) {
  const weights = weightsOf(i), straight = isDirect(weights)
  let a = points[i], b = points[i + 1]
  // Solve each pair in a stable direction so reversing the waypoints also
  // reverses the chosen path, even when the grid has multiple equal optima.
  const reverse = a[0] > b[0] || (a[0] === b[0] && a[1] > b[1])
  if (reverse) [a, b] = [b, a]
  const direct = directLeg(a, b)
  const key = JSON.stringify([a, b, weights])
  let result = cache.get(key)
  if (!result) {
   if (direct.length < 1) result = {points: direct.points, heights: direct.points.map(() => null)}
   else if (straight) result = await straightLeg(a, b, cancelled, loadTile)
   else {
    try {
     const draft = showDraft && (path => showDraft(i, reverse ? path.slice().reverse() : path))
     result = await solveTerrainLeg(a, b, weights, cancelled, loadTile, smoothed, pause, fineFieldLoader, draft, prefetch)
    } catch (error) { if (error?.name === 'AbortError') throw error }
   }
   // A straight leg without any heights (offline) is tried again next time.
   if (result && !cancelled() && !(straight && result.heights.every(h => h === null))) {
    cache.set(key, result)
    if (cache.size > 64) cache.delete(cache.keys().next().value)
   }
  }
  const path = result?.points || direct.points
  const height = result?.heights || path.map(() => null)
  paths.push(reverse ? path.slice().reverse() : path)
  heights.push(reverse ? height.slice().reverse() : height)
  failed.push(!result)
 }
 if (cancelled()) throw Object.assign(new Error('Route cancelled'), {name: 'AbortError'})
 return {paths, heights, failed}
}

// Hot swap (src/workers/hot-swap.js): a newer version of this module replaces
// it in running workers only with the same protocol. Raise it whenever the
// payload, the result, the requests or notifications to the page, or a
// storage format the page also reads or writes changes.
export const protocol=9
export async function run({points, weights, terrain = {}, preview}, ctx) {
 const canPoolTerrain = (globalThis.navigator?.hardwareConcurrency ?? 2) >= 3
 const routingElevation = createRoutingElevation(ctx, {pooled: canPoolTerrain})
 let nextYield = performance.now() + 8
 const terrainCtx = {...ctx, async yield() {
  ctx.signal.throwIfAborted()
  if (performance.now() < nextYield) return
  await ctx.yield()
  nextYield = performance.now() + 8
 }}
 const computeCPU = canPoolTerrain
  ? async (input,z,y,blocks,packed,windows,direct) => {
   try {
    return await ctx.request('route-smoothing', {input,z,y,blocks,packed,windows,direct})
   } catch {
    ctx.signal.throwIfAborted()
    return null
   }
  } : null
 const gpuRecovery=new Map()
 const partialKeys=new Set()
 let options = {ctx: terrainCtx, elevation: routingElevation, owner: 'routing', partialKeys,
  computeCPU, warmRaw:routingElevation.warmRaw, ...terrain}
 const smoothed = async (z, x, y, gpuBlocks) => {
  try {
   return await smoothedField(z, x, y, gpuBlocks?{...options,gpuBlocks,gpuRecovery}:options)
  } catch (error) {
   if (!isTerrainUnavailable(error)) throw error
   options = {...options, device: 'cpu', context: 'worker'}
   return smoothedField(z, x, y, options)
  }
 }
 const loadTile = (z, x, y) => elevation(z, x, y, ctx, 'routing')
 let previousPass, firstZoom
 const fineFieldLoader = pass => {
  if (options.device !== 'cpu') return null
  if (!pass) previousPass = globalThis.WeakRef ? new WeakMap() : null
  const loadField = (z, x, y, blocks, crop) => {
   if(!pass)firstZoom=z
   // The final pass normally reads the finest zoom. Lower-zoom fields from
   // the first pass cannot help and do not need to be retained.
   if (!pass && z < MAX_TERRAIN_ZOOM) previousPass = null
   return routingField(z, x, y, blocks, routingElevation, ctx.yield, computeCPU,
    z === MAX_TERRAIN_ZOOM ? previousPass : null, !pass, true, crop)
  }
  // Keep the original field reuse for two fine passes at the same zoom.
  loadField.clipFinal=z=>canPoolTerrain&&points.length===2&&
   (pass===0&&z===MAX_TERRAIN_ZOOM-1||pass===1&&firstZoom===MAX_TERRAIN_ZOOM-1&&z===MAX_TERRAIN_ZOOM)
  loadField.planRows=routingElevation.planRows
  if (canPoolTerrain) loadField.admit = (z, requests) => fineFieldAdmission(z, requests, routingElevation.needsSource)
  return loadField
 }
 if(canPoolTerrain&&options.device==='cpu'&&points.length===2&&ctx.send){
  fineFieldLoader.forecastFirst=(preview,active)=>{
   void ctx.send('route-first-fine-preview',preview).then(offer=>{
    if(!offer?.keys.length||!active()||ctx.signal.aborted)return
    const tiles=offer.keys.map(key=>{
     const [,x,y]=key.split('/').map(Number)
     return [x*2,y*2]
    })
    void ctx.send('route-warm-terminal',{z:offer.z,tiles}).catch(()=>{})
   }).catch(()=>{})
  }
 }
 fineFieldLoader.clearRows=routingElevation.clearRows
 fineFieldLoader.planRows=routingElevation.planRows
 // Dense worker terrain still uses the whole tile and halo. Its pass
 // can use the same exact row limits as other full-tile loads.
 if (canPoolTerrain && options.context !== 'page') {
  fineFieldLoader.planDenseRows=(z,requests)=>routingElevation.planRows(z,requests,true,true)
  if(points.length===2&&options.device!=='cpu'){
   const routeFields=new Map()
   let activeZoom,roughPath,completeTiles=new Set()
   const maskedGPU=async(z,x,y,blocks)=>{
    const key=x+'/'+y
    if(z===MAX_TERRAIN_ZOOM&&completeTiles.has(key))return smoothed(z,x,y)
    const prior=z===MAX_TERRAIN_ZOOM?routeFields.get(key):null
    if(prior&&blocks?.size){
     const missing=new Set([...blocks].filter(block=>!prior.covered.has(block)))
     if(!missing.size||await recoverMaskedBlocks(ctx,gpuRecovery.get(prior),prior,missing))return prior
    }
    const field=await smoothed(z,x,y,blocks)
    routeFields.delete(key)
    if(z===MAX_TERRAIN_ZOOM&&field?.sparse){
     routeFields.set(key,field)
     if(routeFields.size>48)routeFields.delete(routeFields.keys().next().value)
    }
    return field
   }
   maskedGPU.keepAtFinest=true
   maskedGPU.notePath=path=>{roughPath=path}
   fineFieldLoader.clearFine=()=>{routeFields.clear();completeTiles.clear();roughPath=null}
   maskedGPU.planRows=(z,requests)=>{
    if(roughPath){
     if(z===MAX_TERRAIN_ZOOM)completeTiles=finestPathTiles(roughPath)
     roughPath=null
    }
    if(z!==activeZoom||z!==MAX_TERRAIN_ZOOM){
     routeFields.clear()
     gpuRecovery.clear()
    }
    activeZoom=z
    fineFieldLoader.planDenseRows(z,requests)
   }
   maskedGPU.recover=(field,blocks)=>recoverMaskedBlocks(ctx,gpuRecovery.get(field),field,blocks)
   maskedGPU.complete=async field=>{
    const entry=gpuRecovery.get(field)
    if(!await completeMaskedTerrain(ctx,entry,field))return false
    partialKeys.delete(entry.partial.key)
    gpuRecovery.delete(field)
    return true
   }
   fineFieldLoader.maskedGPU=maskedGPU
  }
 }
 const result = await planRoute(points, weights, {
  cancelled: () => ctx.signal.aborted,
  pause: ctx.yield,
  smoothed,
  fineFieldLoader,
  prefetch: routingElevation.prefetch,
  showDraft: preview ? (leg, path) => ctx.notify?.('route-draft', {...preview, leg, path}) : null,
  loadTile,
 }).finally(routingElevation.finishWarm)
 return {result}
}
