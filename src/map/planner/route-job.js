// Pool job (src/workers/pool.js): terrain routes between waypoints. Legs are
// cached per worker; route jobs share the 'route' affinity key, so they
// usually land on the worker holding the cache. Elevation tiles come from the
// page's shared elevation level (elevation-level.js), and waiting for them
// releases the worker; a newer request cancels this one (ctx.signal).
import {elevation} from '../terrain/elevation.js?v=dedup-tags-v1'
import {directLeg, makeCorridor, makeRefinementCorridor, findLeg} from './routing.js?v=route-speed-v1'
import {isDirect} from './cost.js?v=presets-v2'
import {makeEdgeScorer, refineLeg} from './refine-leg.js?v=route-speed-v1'
import {padHeights, slopeField} from '../terrain/slope.js?v=feature-smoothing-v1'
import {smoothedField} from '../terrain/terrain-field.js?v=tile-meta-v1'

const legs = new Map()
const MAX_TERRAIN_ZOOM = 15
const MAX_CORRIDOR_TILES = 64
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
  const height = (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy
  if (!Number.isFinite(height)) return null
  if (sample.pixels.every(([tile]) => tile?.data?.grades)) {
   const [ga, gb, gc, gd] = sample.pixels.map(([tile, index]) => tile.data.grades[index])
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
 const byKey = new Map()
 for (const tile of tiles.values()) if (tile.data?.grades) byKey.set(tile.ty * 65536 + tile.tx, tile.data)
 let lastKey = -1, last = null
 const value = (px, py, grade) => {
  px = ((px % size) + size) % size
  py = py < 0 ? 0 : py >= size ? size - 1 : py
  const key = (py >> 8) * 65536 + (px >> 8)
  if (key !== lastKey) { lastKey = key; last = byKey.get(key) }
  if (!last) return NaN
  const index = (py & 255) * 256 + (px & 255)
  return grade ? last.grades[index] : last.heights[index]
 }
 const bilinear = (x, y, grade) => {
  const left = Math.floor(x), top = Math.floor(y), fx = x - left, fy = y - top
  return (value(left, top, grade) * (1 - fx) + value(left + 1, top, grade) * fx) * (1 - fy)
   + (value(left, top + 1, grade) * (1 - fx) + value(left + 1, top + 1, grade) * fx) * fy
 }
 return {
  toPixel: ([lon, lat]) => [((lon + 180) / 360) * size - 0.5, (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) * size / 2 - 0.5],
  samplePixel(x, y) {
   const height = bilinear(x, y, false)
   if (!Number.isFinite(height)) return null
   const grade = bilinear(x, y, true)
   return Number.isFinite(grade) ? {height, grade: 100 * grade} : null
  },
 }
}

async function solveTerrainLeg(a, b, weights, cancelled, loadTile, smoothed) {
 let corridor = makeCorridor(a, b)
 let field = await terrain(corridor, cancelled, loadTile, true, smoothed)
 if (cancelled()) return null
 let path = findLeg(corridor, field.heights, field.grades, weights, makeEdgeScorer(corridor, field, weights))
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

// Hot swap (src/workers/hot-swap.js): a newer version of this module replaces
// it in running workers only with the same protocol. Raise it whenever the
// payload, the result, the requests or notifications to the page, or a
// storage format the page also reads or writes changes.
export const protocol=1
export async function run({points, weights, terrain = {}}, ctx) {
 const result = await planRoute(points, weights, {
  cancelled: () => ctx.signal.aborted,
  smoothed: (z, x, y) => smoothedField(z, x, y, {ctx, owner: 'routing', ...terrain}),
  loadTile: (z, x, y) => elevation(z, x, y, ctx, 'routing'),
 })
 return {result}
}
