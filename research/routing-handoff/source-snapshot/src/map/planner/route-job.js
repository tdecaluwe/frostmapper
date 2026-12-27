// Pool job (src/workers/pool.js): terrain routes between waypoints. Legs are
// cached per worker; route jobs share the 'route' affinity key, so they
// usually land on the worker holding the cache. Elevation tiles come from the
// page's shared elevation level (elevation-level.js), and waiting for them
// releases the worker; a newer request cancels this one (ctx.signal).
import {elevation} from '../terrain/elevation.js?v=dedup-tags-v1'
import {directLeg, makeCorridor, expandCorridor, makeRefinementCorridor, findLeg} from './routing.js?v=routing-bounds-v1'
import {isDirect} from './cost.js?v=presets-v2'
import {makeEdgeScorer, refineLeg} from './refine-leg.js?v=routing-bounds-v1'
import {padHeights, slopeField} from '../terrain/slope.js?v=feature-smoothing-v1'
import {ROUTING_BLOCK, summarizeRoutingTile} from '../terrain/routing-summary.js?v=routing-bounds-v1'
import {smoothedField} from '../terrain/terrain-field.js?v=routing-bounds-v1'

const legs = new Map()
const MAX_TERRAIN_ZOOM = 15
const MAX_CORRIDOR_TILES = 64
const MAX_COARSE_PASSES = 4
const METERS_PER_PIXEL = 156543.03392804097
const NEIGHBOURS = [-1, 0, 1].flatMap(dy => [-1, 0, 1].map(dx => [dx, dy]))
const SMOOTHED_TILES = 32
const routingSummaries = new WeakMap()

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
export async function terrain(corridor, cancelled, loadTile, smooth = true, smoothed, zoom) {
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
  return {pixels, fx: x - left, fy: y - top, metersPerPixel: METERS_PER_PIXEL * Math.cos(lat * Math.PI / 180) / 2 ** z}
 }
 let samples = nodes.map(node => locate(node, true))
 while (tiles.size > MAX_CORRIDOR_TILES && z > 0) {
  z--
  size /= 2
  tiles.clear()
  samples = nodes.map(node => locate(node, true))
 }
 const requests = [...tiles.values()]
 let cursor = 0
 await Promise.all(Array.from({length: Math.min(4, requests.length)}, async () => {
  while (!cancelled() && cursor < requests.length) {
   const tile = requests[cursor++]
   try {
    tile.data = !smooth ? {heights: await loadTile(z, tile.tx, tile.ty)}
     : typeof smoothed === 'function' ? await smoothed(z, tile.tx, tile.ty)
     : await smoothedTile(loadTile, z, tile.tx, tile.ty, smoothed)
   } catch (error) { if (error?.name === 'AbortError') throw error }
  }
 }))
 const heights = new Float64Array(samples.length).fill(NaN)
 const grades = new Float64Array(samples.length).fill(NaN)
 const read = sample => {
  if (!sample) return null
  const {fx, fy, metersPerPixel} = sample
  const [a, b, c, d] = sample.pixels.map(([tile, index]) => tile?.data?.heights[index])
  const height = bilinear(a, b, c, d, fx, fy)
  if (!Number.isFinite(height)) return null
  if (sample.pixels.every(([tile]) => tile?.data?.grades)) {
   const [ga, gb, gc, gd] = sample.pixels.map(([tile, index]) => tile.data.grades[index])
   return {height, grade: 100 * bilinear(ga, gb, gc, gd, fx, fy)}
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
function bilinear(a, b, c, d, x, y) {
 if (a === b && a === c && a === d) return a
 return (a * (1 - x) + b * x) * (1 - y) + (c * (1 - x) + d * x) * y
}

function pixelSampler(tiles, size) {
 const byKey = new Map(), summaries = new Map()
 const mask = size - 1, blocks = 256 / ROUTING_BLOCK
 const clampY = y => Math.max(0, Math.min(mask, y))
 const keyOf = (x, y) => (y >> 8) * 65536 + ((x & mask) >> 8)
 for (const {tx, ty, data} of tiles.values()) {
  if (!data?.grades) continue
  const key = ty * 65536 + tx
  byKey.set(key, data)
  let summary = data.routingBounds ?? routingSummaries.get(data)
  if (!summary) {
   summary = summarizeRoutingTile(data)
   routingSummaries.set(data, summary)
  }
  summaries.set(key, summary)
 }
 const interpolate = (a, b, c, d, ix, iy, nextX, nextY, fx, fy) => bilinear(
  a[ix + iy], b[nextX + iy], c[ix + nextY], d[nextX + nextY], fx, fy,
 )
 return {
  pixelWidth: size,
  toPixel: ([lon, lat]) => [((lon + 180) / 360) * size - 0.5, Math.max(0, Math.min(mask, (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) * size / 2 - 0.5))],
  samplePixel(x, y) {
   const left = Math.floor(x), top = Math.floor(y), bottom = clampY(top + 1)
   const key = keyOf(left, top)
   const a = byKey.get(key)
   if (!a) return null
   const ix = left & 255, iy = (top & 255) * 256, nextX = (left + 1) & 255, nextY = (bottom & 255) * 256
   const b = nextX ? a : byKey.get(keyOf(left + 1, top))
   const sameRowTile = bottom === top || nextY !== 0
   const c = sameRowTile ? a : byKey.get(keyOf(left, bottom))
   const d = sameRowTile ? b : nextX ? c : byKey.get(keyOf(left + 1, bottom))
   if (!b || !c || !d) return null
   const fx = x - left, fy = y - top
   const height = interpolate(a.heights, b.heights, c.heights, d.heights, ix, iy, nextX, nextY, fx, fy)
   const grade = interpolate(a.grades, b.grades, c.grades, d.grades, ix, iy, nextX, nextY, fx, fy)
   return Number.isFinite(height) && Number.isFinite(grade) ? {height, grade: 100 * grade} : null
  },
  segmentBounds(x, y, endX, endY) {
   // Enclose all four pixels used by every bilinear sample, including tile seams.
   const left = Math.floor(Math.min(x, endX) / ROUTING_BLOCK)
   const right = Math.floor((Math.floor(Math.max(x, endX)) + 1) / ROUTING_BLOCK)
   const top = Math.floor(Math.min(y, endY) / ROUTING_BLOCK)
   const bottom = Math.floor(clampY(Math.floor(Math.max(y, endY)) + 1) / ROUTING_BLOCK)
   if ((right - left + 1) * (bottom - top + 1) > 16) return null
   let minimum = Infinity, height, grade
   for (let row = top; row <= bottom; row++) for (let col = left; col <= right; col++) {
    const px = col * ROUTING_BLOCK, py = row * ROUTING_BLOCK
    const summary = summaries.get(keyOf(px, py))
    if (!summary) return null
    const i = ((py & 255) / ROUTING_BLOCK * blocks + (px & 255) / ROUTING_BLOCK) * 3
    minimum = Math.min(minimum, summary[i])
    if (height === undefined) {
     height = summary[i + 1]
     grade = summary[i + 2]
    } else if (height !== summary[i + 1] || grade !== summary[i + 2]) height = NaN
   }
   return {minimumGrade: 100 * minimum, uniformGrade: Number.isFinite(height) ? 100 * grade : NaN}
  },
 }
}

async function solveTerrainLeg(a, b, weights, cancelled, loadTile, smoothed) {
 let search = makeCorridor(a, b)
 let corridor, field, path
 for (let pass = 0; search && pass < MAX_COARSE_PASSES; pass++) {
  const sampled = await terrain(search, cancelled, loadTile, true, smoothed)
  if (cancelled()) return null
  const frontier = new Set()
  const candidate = findLeg(search, sampled.heights, sampled.grades, weights, makeEdgeScorer(search, sampled, weights), frontier)
  if (candidate) {
   corridor = search
   field = sampled
   path = candidate
  }
  if (pass + 1 < MAX_COARSE_PASSES) search = expandCorridor(search, frontier)
 }
 if (!path) return null

 const latitude = (a[1] + b[1]) / 2 * Math.PI / 180
 const minimumSpacing = Math.max(8, METERS_PER_PIXEL * Math.cos(latitude) / 2 ** MAX_TERRAIN_ZOOM)
 for (let pass = 0; pass < 2; pass++) {
  const finer = makeRefinementCorridor(corridor, path, minimumSpacing)
  if (!finer) break
  // The steepness layer's own zoom (z15, 2.2 m pixels). At the zoom matching
  // the node spacing (z14 for 8 m) smoothing spans twice the ground, and a
  // steep patch a few metres across, which the map shows at 30°+, reads as
  // 20–25° (Danskehytta, 62.100° N 7.532° E: 32° on the map, 25° at z14).
  const finerField = await terrain(finer, cancelled, loadTile, true, smoothed, MAX_TERRAIN_ZOOM)
  if (cancelled()) return null
  const finerPath = findLeg(finer, finerField.heights, finerField.grades, weights, makeEdgeScorer(finer, finerField, weights))
  if (!finerPath) break
  corridor = finer
  field = finerField
  path = finerPath
 }
 const refined = refineLeg(path, field, corridor, weights)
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
export async function planRoute(points, weights, {loadTile, cancelled = () => false, cache = legs, smoothed} = {}) {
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
     result = await solveTerrainLeg(a, b, weights, cancelled, loadTile, smoothed)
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

export async function run({points, weights, terrain = {}}, ctx) {
 const result = await planRoute(points, weights, {
  cancelled: () => ctx.signal.aborted,
  smoothed: (z, x, y) => smoothedField(z, x, y, {ctx, owner: 'routing', ...terrain, routing: true}),
  loadTile: (z, x, y) => elevation(z, x, y, ctx, 'routing'),
 })
 return {result}
}
