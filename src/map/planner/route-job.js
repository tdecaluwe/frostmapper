// Pool job (src/workers/pool.js): terrain routes between waypoints. Legs are
// cached per worker; route jobs share the 'route' affinity key, so they
// usually land on the worker holding the cache. Elevation tiles come from the
// page's shared elevation level (elevation-level.js), and waiting for them
// releases the worker; a newer request cancels this one (ctx.signal).
import {elevation} from '../terrain/elevation.js?v=route-compulsory-cut-compact-prefix-main-v1'
import {directLeg, makeCorridor, expandCorridor, makeRefinementCorridor, findLegInWorker} from './routing.js?v=route-scorer-combined-v1'
import {isDirect} from './cost.js?v=route-scorer-combined-v1'
import {makeEdgeScorer, refineLegInWorker} from './refine-leg.js?v=route-scorer-combined-v1'
import {padHeights, slopeField} from '../terrain/slope.js?v=route-normal-rolling64default-v1'
import {collectRoutingBlocks, createRoutingElevation, fineFieldAdmission, fieldSampleIndex, ROUTING_BLOCK, routingField} from './routing-terrain.js?v=route-compulsory-cut-compact-prefix-main-v1'
import {isTerrainUnavailable, smoothedField} from '../terrain/terrain-field.js?v=route-compulsory-cut-compact-prefix-main-v1'

const legs = new Map()
const MAX_TERRAIN_ZOOM = 15
const MAX_CORRIDOR_TILES = 64
const MAX_COARSE_PASSES = 4
const METERS_PER_PIXEL = 156543.03392804097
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
export async function terrain(corridor, cancelled, loadTile, smooth = true, smoothed, zoom, loadFineField, prefetch, planCoarse) {
 const {nodes, spacing} = corridor
 const latitude = (nodes[corridor.start][1] + nodes[corridor.end][1]) / 2 * Math.PI / 180
 // Aim for DEM samples at least as close as the graph nodes. Reduce source
 // zoom for long corridors that would exceed the tile request budget.
 let z = zoom ?? Math.min(MAX_TERRAIN_ZOOM, Math.max(0, Math.ceil(Math.log2(METERS_PER_PIXEL * Math.cos(latitude) / spacing))))
 let size = 256 * 2 ** z
 const tiles = new Map()
 const locate = ([lon, lat], collect = false) => {
  if (Math.abs(lat) > 85.05112878) return null
  const x = ((lon + 180) / 360) * size - 0.5
  const y = Math.max(0, Math.min(size - 1, (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) * size / 2 - 0.5))
  const left = Math.floor(x), top = Math.floor(y)
  const pixels = [[left, top], [left + 1, top], [left, top + 1], [left + 1, top + 1]].map(([px, py]) => {
   px = (px + size) % size
   py = Math.min(size - 1, py)
   const tx = Math.floor(px / 256), ty = Math.floor(py / 256), key = tx + '/' + ty
   if (collect && !tiles.has(key)) tiles.set(key, {tx, ty})
   return [tiles.get(key), (py % 256) * 256 + px % 256]
  })
  return {pixels, left, top, fx: x - left, fy: y - top, metersPerPixel: METERS_PER_PIXEL * Math.cos(lat * Math.PI / 180) / 2 ** z}
 }
 let samples = nodes.map(node => locate(node, true))
 while (tiles.size > MAX_CORRIDOR_TILES && z > 0) {
  z--
  size /= 2
  tiles.clear()
  samples = nodes.map(node => locate(node, true))
 }
 if (loadFineField) collectRoutingBlocks(tiles, samples, spacing, size)
 const requests = [...tiles.values()]
 if(loadFineField)loadFineField.planRows?.(z,requests)
 else planCoarse?.(z,requests,true)
 const warmTerminal = z === MAX_TERRAIN_ZOOM - 1 ? prefetch?.() : null
 let cursor = 0
 const nextRequest = loadFineField?.admit?.(z, requests) ?? (() => requests[cursor++])
 const loading = Promise.all(Array.from({length: Math.min(loadFineField ? 16 : 8, requests.length)}, async () => {
  while (!cancelled()) {
   const tile = nextRequest()
   if (!tile) break
   try {
    tile.data = !smooth ? {heights: await loadTile(z, tile.tx, tile.ty)}
     : loadFineField ? await loadFineField(z, tile.tx, tile.ty, tile.blocks)
     : typeof smoothed === 'function' ? await smoothed(z, tile.tx, tile.ty)
     : await smoothedTile(loadTile, z, tile.tx, tile.ty, smoothed)
   } catch (error) { if (error?.name === 'AbortError') throw error }
  }
 }))
 if (typeof warmTerminal === 'function') warmTerminal()
 await loading
 const heights = new Float64Array(samples.length).fill(NaN)
 const grades = new Float64Array(samples.length).fill(NaN)
 const read = sample => {
  if (!sample) return null
  const {fx, fy, metersPerPixel} = sample
  const [a, b, c, d] = sample.pixels.map(([tile, index]) => tile?.data?.heights[fieldSampleIndex(tile?.data, index)])
  const height = (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy
  if (!Number.isFinite(height)) return null
  if (sample.pixels.every(([tile]) => tile?.data?.grades)) {
   const [ga, gb, gc, gd] = sample.pixels.map(([tile, index]) => tile.data.grades[fieldSampleIndex(tile.data, index)])
   return {height, grade: 100 * ((ga * (1 - fx) + gb * fx) * (1 - fy) + (gc * (1 - fx) + gd * fx) * fy)}
  }
  // Differentiate the bilinear DEM in both directions for heading-independent slope.
  const dx = (b - a) * (1 - fy) + (d - c) * fy
  const dy = (c - a) * (1 - fx) + (d - b) * fx
  return {height, grade: 100 * Math.hypot(dx, dy) / metersPerPixel}
 }
 samples.forEach((sample, i) => {
  const point = read(sample)
  if (point) {
   heights[i] = point.height
   grades[i] = point.grade
  }
 })
 // Score shortcuts inside the downloaded DEM at half-pixel spacing. Take
 // the smallest local spacing so this remains conservative at high latitude.
 const pixelSpacing = samples.reduce((min, sample) => sample ? Math.min(min, sample.metersPerPixel) : min, Infinity)
 const field = {heights, grades, traceSpacing: Math.min(spacing, pixelSpacing) / 2, sample: point => read(locate(point))}
 if (smooth) Object.assign(field, pixelSampler(tiles, size))
 return field
}

// For scoring segments (refine-leg.js): `toPixel(point)` gives a point's
// position in this zoom's pixels, and `samplePixel(x, y)` the height and
// grade there, read as `sample` does (bilinear, pixel centres at .5) but
// without projecting each sample or allocating per pixel. Segments are then
// sampled along a straight line in Web Mercator, within a metre of the
// geodesic over a few kilometres.
function pixelSampler(tiles, size) {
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
   if(!Number.isFinite(height)||!Number.isFinite(grade))return null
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
   if (!Number.isFinite(height) || !Number.isFinite(grade)) return null
   sample.height = height
   sample.grade = 100 * grade
   return sample
  },
 }
}

async function solveTerrainLeg(a, b, weights, cancelled, loadTile, smoothed, pause, fineFieldLoader, showDraft, prefetch) {
 fineFieldLoader?.clearRows?.()
 let next = makeCorridor(a, b)
 let corridor, field, path
 const search = (grid, sampled, frontier) =>
  findLegInWorker(grid, sampled, weights, makeEdgeScorer(grid, sampled, weights), frontier, pause, cancelled)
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
  next = pass + 1 < MAX_COARSE_PASSES ? expandCorridor(next, frontier) : null
 }
 if (!path) return null
 showDraft?.(path)

 const latitude = (a[1] + b[1]) / 2 * Math.PI / 180
 const minimumSpacing = Math.max(8, METERS_PER_PIXEL * Math.cos(latitude) / 2 ** MAX_TERRAIN_ZOOM)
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
  const finerField = await terrain(finer, cancelled, loadTile, true, smoothed, MAX_TERRAIN_ZOOM, loadFineField, prefetchFinal)
  if (cancelled()) return null
  const loaded = performance.now()
  const finerPath = await search(finer, finerField)
  console.log('Router pass time','fine',pass,Math.round(loaded-before),Math.round(performance.now()-loaded))
  if (cancelled()) return null
  if (!finerPath) break
  corridor = finer
  field = finerField
  path = finerPath
 }
 const before = performance.now()
 const refined = await refineLegInWorker(path, field, corridor, weights, pause, cancelled)
 if (cancelled()) return null
 console.log('Router pass time','finish',0,Math.round(performance.now()-before),0)
 // Heights along the drawn path, for the elevation profile.
 return {points: refined, heights: refined.map(point => {
  const height = field.sample(point)?.height
  return Number.isFinite(height) ? Math.round(height * 10) / 10 : null
 })}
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
export const protocol=8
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
  ? async (input, z, y, blocks, packed) => {
   try {
    return await ctx.request('route-smoothing', {input, z, y, blocks, packed})
   } catch {
    ctx.signal.throwIfAborted()
    return null
   }
  } : null
 let options = {ctx: terrainCtx, elevation: routingElevation, owner: 'routing',
  computeCPU, warmRaw:routingElevation.warmRaw, ...terrain}
 const smoothed = async (z, x, y) => {
  try {
   return await smoothedField(z, x, y, options)
  } catch (error) {
   if (!isTerrainUnavailable(error)) throw error
   options = {...options, device: 'cpu', context: 'worker'}
   return smoothedField(z, x, y, options)
  }
 }
 const loadTile = (z, x, y) => elevation(z, x, y, ctx, 'routing')
 let previousPass
 const fineFieldLoader = pass => {
  if (options.device !== 'cpu') return null
  if (!pass) previousPass = globalThis.WeakRef ? new WeakMap() : null
  const loadField = (z, x, y, blocks) => {
   // The final pass normally reads the finest zoom. Lower-zoom fields from
   // the first pass cannot help and do not need to be retained.
   if (!pass && z < MAX_TERRAIN_ZOOM) previousPass = null
   return routingField(z, x, y, blocks, routingElevation, ctx.yield, computeCPU,
    z === MAX_TERRAIN_ZOOM ? previousPass : null, !pass, true)
  }
  loadField.planRows=routingElevation.planRows
  if (canPoolTerrain) loadField.admit = (z, requests) => fineFieldAdmission(z, requests, routingElevation.needsSource)
  return loadField
 }
 fineFieldLoader.clearRows=routingElevation.clearRows
 fineFieldLoader.planRows=routingElevation.planRows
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
