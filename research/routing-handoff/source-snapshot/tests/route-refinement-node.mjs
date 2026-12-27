import assert from 'node:assert/strict'
import test from 'node:test'
import {PRESETS} from '../src/map/planner/cost.js'
import {makeEdgeScorer, makeSegmentScorer, refineLeg} from '../src/map/planner/refine-leg.js'
import {directLeg, findLeg, groundDistance, makeCorridor, makeRefinementCorridor} from '../src/map/planner/routing.js'

const start = [0, 0], corner = [.001, .0005], end = [.002, 0]
const path = [start, corner, end]
const corridor = {nodes: path, columns: 3, rows: 1, start: 0, end: 2}
const field = (sample, nodes = path) => {
 const samples = nodes.map(sample)
 return {
  heights: samples.map(point => point?.height ?? NaN),
  grades: samples.map(point => point?.grade ?? NaN),
  traceSpacing: 3,
  sample,
 }
}

test('refinement straightens a flat route without moving its waypoints', () => {
 const flat = field(() => ({height: 0, grade: 0}))
 assert.deepEqual(refineLeg(path, flat, corridor, PRESETS.hiking), [start, end])
 assert.deepEqual(refineLeg(path, flat, corridor, PRESETS.traverse), [start, end])
})

// Points every metre along a route.
const dense = route => route.flatMap((point, i) => i ? directLeg(route[i - 1], point, Math.max(1, Math.ceil(directLeg(route[i - 1], point, 1).length))).points.slice(1) : [point])
const routeCost = (route, terrain, weights) => route.slice(1).reduce((sum, point, i) => sum + makeSegmentScorer(corridor, terrain, weights)(route[i], point).cost, 0)

test('refinement keeps the detour around a steep band between grid samples, rounding it off', () => {
 const inBand = ([lon, lat]) => Math.abs(lon - .001) < .0002 && Math.abs(lat) < .0002
 const steep = field(point => ({height: 0, grade: inBand(point) ? 100 : 0}))
 const result = refineLeg(path, steep, corridor, PRESETS.crosscountry)
 assert.deepEqual([result[0], result.at(-1)], [start, end])
 assert.ok(!dense(result).some(inBand), 'the route stays out of the steep band')
 assert.ok(routeCost(result, steep, PRESETS.crosscountry) <= routeCost(path, steep, PRESETS.crosscountry) + 1e-6)
 assert.ok(result.length > 3, 'the corner is rounded into a curve')
})

test('refinement rejects a shortcut across missing elevation data', () => {
 const gap = ([lon, lat]) => Math.abs(lon - .001) < .0002 && Math.abs(lat) < .0002
 const missing = field(point => gap(point) ? null : {height: 0, grade: 0})
 const result = refineLeg(path, missing, corridor, PRESETS.hiking)
 assert.deepEqual([result[0], result.at(-1)], [start, end])
 assert.ok(!dense(result).some(gap), 'the route stays where there is elevation data')
})

test('a staircase across a flat lake becomes one straight line', () => {
 // 45° and straight grid steps, as an 8-connected grid draws a shallow diagonal.
 const stairs = [[0, 0]]
 for (let i = 1; i <= 40; i++) stairs.push([stairs.at(-1)[0] + .0001, stairs.at(-1)[1] + (i % 3 ? 0 : .0001)])
 const lake = field(() => ({height: 812, grade: 0}), stairs)
 const lakeCorridor = {nodes: stairs, columns: stairs.length, rows: 1, start: 0, end: stairs.length - 1, spacing: 8}
 assert.deepEqual(refineLeg(stairs, lake, lakeCorridor, PRESETS.hiking), [stairs[0], stairs.at(-1)])
})

test('a long route finds a narrow gentle passage between the original grid rows', () => {
 const base = makeCorridor([0, 0], [.18, 0])
 const rough = base.nodes.filter((_, i) => i >= base.start && i <= base.end && (i - base.start) % base.rows === 0)
 assert.ok(base.spacing > 200)
 const first = makeRefinementCorridor(base, rough, 8)
 const middle = first.nodes.filter((_, i) => first.gridIndices[i] % first.rows === first.gridIndices[first.start] % first.rows)
 const fine = makeRefinementCorridor(first, middle, 8)
 assert.ok(fine.spacing < 14)
 assert.ok(fine.nodes.length < 18_000)
 const terrain = field(([lon, lat]) => ({
  height: 0,
  grade: Math.abs(lon - .09) < .0004 && Math.abs(lat + .00045) > .00017 ? 85 : 0,
 }), fine.nodes)
 const result = findLeg(fine, terrain.heights, terrain.grades, PRESETS.crosscountry,
  makeEdgeScorer(fine, terrain, PRESETS.crosscountry))
 assert.equal(result[0], rough[0])
 assert.equal(result.at(-1), rough.at(-1))
 const crossing = result.filter(([lon]) => Math.abs(lon - .09) < .0004)
 assert.ok(crossing.length > 0)
 assert.ok(crossing.every(([, lat]) => Math.abs(lat + .00045) <= .00017))
})

test('edge scoring detects a steep strip with flat endpoint samples', () => {
 const terrain = field(([lon, lat]) => ({height: 0, grade: Math.abs(lon - .001) < .00005 && lat < .0002 ? 85 : 0}))
 const score = makeEdgeScorer(corridor, terrain, PRESETS.crosscountry)
 assert.ok(score(0, 2).cost > score(0, 1).cost + score(1, 2).cost)
})

test('a flat leg reaches the goal without exploring the search boundary', () => {
 const grid = makeCorridor([0, 0], [.135, 0])
 const flat = new Float64Array(grid.nodes.length)
 for (const weights of [PRESETS.skitour, PRESETS.traverse]) {
  const frontier = new Set()
  assert.ok(findLeg(grid, flat, flat, weights, undefined, frontier))
  assert.equal(frontier.size, 0)
 }
})

test('a 15 km hut-to-hut leg discovers a 25 km detour beyond the initial grid', async () => {
 const {planRoute} = await import('../src/map/planner/route-job.js')
 const points = [[0, 0], [.135, 0]]
 const west = .066, east = .069, south = -.115, north = .092
 const heights = new Float32Array(65536).fill(800)
 const smoothed = async (z, x, y) => {
  const size = 256 * 2 ** z
  const grades = new Float32Array(65536)
  for (let row = 0; row < 256; row++) {
   const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (256 * y + row + .5) / size))) * 180 / Math.PI
   if (lat <= south || lat >= north) continue
   for (let col = 0; col < 256; col++) {
    const lon = 360 * (256 * x + col + .5) / size - 180
    if (lon > west && lon < east) grades[row * 256 + col] = .55
   }
  }
  return {heights, grades}
 }
 const initial = makeCorridor(...points)
 assert.ok(initial.nodes.every(([, lat]) => lat < north && lat > south))
 const {paths: [track], failed} = await planRoute(points, PRESETS.skitour, {
  loadTile: async () => heights, smoothed, cache: new Map(),
 })
 assert.deepEqual(failed, [false])
 assert.deepEqual([track[0], track.at(-1)], points)
 // Allow for the bilinear DEM transition at the edge of the steep band.
 assert.ok(dense(track).every(([lon, lat]) => lon <= west || lon >= east || lat >= north - .00005))
 const length = track.slice(1).reduce((sum, point, i) => sum + groundDistance(track[i], point), 0)
 assert.ok(length >= 25_000 && length < 28_000, `detour length: ${length} m`)
})

test('cached bounds preserve exact edge scores across tile seams', async () => {
 const {terrain} = await import('../src/map/planner/route-job.js')
 const points = [[-.004, .004], [-.002, .002], [.002, -.002], [.004, -.004], [.006, -.006]]
 const grid = {nodes: [...points, [.002, .002], [-.002, -.002]], start: 0, end: 4, spacing: 220}
 const uniform = {heights: new Float32Array(65536).fill(700), grades: new Float32Array(65536).fill(.15)}
 const rough = {heights: uniform.heights.slice(), grades: uniform.grades.slice()}
 for (let i = 0; i < rough.heights.length; i++) {
  rough.heights[i] += i % 5
  rough.grades[i] += (i % 7) / 100
 }
 const sampled = await terrain(grid, () => false, null, true, async (z, x, y) =>
  x === 2 ** z / 2 && y === 2 ** z / 2 ? rough : uniform, 14)
 const exact = makeEdgeScorer(grid, {...sampled, segmentBounds: undefined}, PRESETS.skitour)
 const cached = makeEdgeScorer(grid, sampled, PRESETS.skitour)
 for (let i = 0; i < points.length - 1; i++) {
  const expected = exact(i, i + 1)
  assert.ok(expected)
  assert.ok(Math.abs(expected.cost - cached(i, i + 1).cost) < 1e-8 * expected.cost)
  assert.equal(cached(i, i + 1, undefined, 1), null)
  assert.ok(cached(i, i + 1, undefined, expected.cost))
 }
})

test('routing summaries upgrade legacy terrain tiles in the shared tile store', async () => {
 const {smoothedField, encodeField, TERRAIN_VERSION} = await import('../src/map/terrain/terrain-field.js')
 const {MemoryStore} = await import('../src/tiles/stores.js')
 const store = new MemoryStore()
 const key = '15/100/100', bytes = 4 * 65536
 const terrain = {heights: new Float32Array(65536).fill(600), grades: new Float32Array(65536)}
 await store.put(key, {version: TERRAIN_VERSION, value: encodeField(terrain), bytes}, {owner: 'steepness'})
 const elevation = async () => assert.fail('the existing tile should be reused')
 const first = await smoothedField(15, 100, 100, {routing: true, owner: 'routing', store, elevation})
 const record = await store.get(key)
 assert.equal(first.routingBounds.length, 16 * 16 * 3)
 assert.equal(record.bytes, bytes + first.routingBounds.byteLength)
 assert.deepEqual(Object.keys(record.owners).sort(), ['routing', 'steepness'])
 const {smoothedField: coldRead} = await import('../src/map/terrain/terrain-field.js?test-cold-cache')
 const second = await coldRead(15, 100, 100, {routing: true, store, elevation})
 assert.deepEqual(second.routingBounds, first.routingBounds)
})

test('a route plans each leg with its own weights; crow-fly legs are straight with heights', async () => {
 const {planRoute} = await import('../src/map/planner/route-job.js')
 // A ridge across the middle leg's way, flat elsewhere at 100 m.
 const heights = new Float32Array(256 * 256).fill(100)
 const loadTile = async () => heights
 const direct = {elevation: 0, track: 0, terrain: 0, traverse: false}
 const points = [[7, 62], [7.01, 62], [7.02, 62]]
 const result = await planRoute(points, [direct, PRESETS.hiking], {loadTile, cache: new Map()})
 assert.deepEqual(result.failed, [false, false])
 assert.ok(result.paths[0].length > 10, 'straight leg densified')
 assert.ok(result.paths[0].every(([, lat]) => Math.abs(lat - 62) < 1e-6))
 assert.ok(result.heights[0].every(h => h === 100))
 assert.ok(result.heights[1].every(h => h === 100))
 // Offline: a straight leg still succeeds, without heights.
 const offline = await planRoute(points, direct, {loadTile: async () => { throw Error('offline') }, cache: new Map()})
 assert.deepEqual(offline.failed, [false, false])
 assert.ok(offline.heights.flat().every(h => h === null))
})

test('the terrain surcharge applies to the climb as well as the distance', async () => {
 const {distanceCost} = await import('../src/map/planner/cost.js')
 const cost = distanceCost({elevation: 10, track: 0, terrain: 0.5, traverse: false})
 // 100 m with 5 m of height change: (100 + 10·5) on flat ground, all of it tripled by a surcharge of 2.
 assert.equal(cost(100, 5, 0), 150)
 assert.equal(cost(100, 5, 2), 450)
})

test('terrain legs read smoothed grades; crow-fly legs the raw DEM', async () => {
 const {terrain} = await import('../src/map/planner/route-job.js')
 // Flat ground at 500 m with Terrarium-sized (±0.25 m) noise.
 let seed = 1
 const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
 const tiles = new Map()
 const loadTile = async (z, x, y) => {
  const key = `${z}/${x}/${y}`
  if (!tiles.has(key)) tiles.set(key, Float32Array.from({length: 65536}, () => 500 + Math.round(random() * 2 - 1) * .25))
  return tiles.get(key)
 }
 const corridor = makeCorridor([7.4, 62.2], [7.43, 62.21])
 const mean = values => values.reduce((a, b) => a + b, 0) / values.length
 const smooth = await terrain(corridor, () => false, loadTile, true, new Map())
 const raw = await terrain(corridor, () => false, loadTile, false)
 const smoothGrade = mean([...smooth.grades].filter(Number.isFinite)), rawGrade = mean([...raw.grades].filter(Number.isFinite))
 assert.ok(rawGrade > .5, `noise gives the raw DEM a grade (${rawGrade.toFixed(2)}%)`)
 assert.ok(smoothGrade < rawGrade / 3, `smoothing removes most of it (${smoothGrade.toFixed(2)}%)`)
 assert.ok([...smooth.heights].every(h => Math.abs(h - 500) <= .5), 'heights move at most 0.5 m')
})

test('refinement reads the steepness layer\'s zoom (z15), not the one matching its 8 m grid', async () => {
 // At z14 the 7×7 smoothing spans twice the ground, and a steep patch a few
 // metres across (32° on the map near Danskehytta) reads as 25°.
 const {planRoute} = await import('../src/map/planner/route-job.js')
 const zooms = new Set(), flat = new Float32Array(65536).fill(900)
 const loadTile = async z => { zooms.add(z); return flat }
 await planRoute([[7.5, 62.1], [7.5, 62.115]], PRESETS.skitour, {loadTile, cache: new Map(), smoothed: new Map()})
 assert.ok(zooms.has(15), `zooms read: ${[...zooms].sort((a, b) => a - b)}`)
 assert.ok(!zooms.has(14), 'no pass at z14')
})
