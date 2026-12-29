import assert from 'node:assert/strict'
import test from 'node:test'
import {PRESETS} from '../src/map/planner/cost.js'
import {makeEdgeScorer, makeSegmentScorer, refineLeg} from '../src/map/planner/refine-leg.js'
import {directLeg, findLeg, groundDistance, makeCorridor, makeRefinementCorridor} from '../src/map/planner/routing.js'
import {createRoutingElevation} from '../src/map/planner/routing-terrain.js'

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

test('a same-zoom fine pass warms raw terrain only if a quadrant is missing or needs more rows', async () => {
 for (const [x, block, expectedRows] of [[100, 1, [41]], [101, 1, [41, 41]], [100, 33, [41, 169]]]) {
  const requests = []
  const request = async (topic, {z, x, y, rows}) => {
   if (topic !== 'route-source-decode') return
   const key = [z - 1, x >> 1, y >> 1].join('/')
   if (key === '14/50/0') requests.push(rows)
   const heights = new Float32Array(512 ** 2).fill(NaN)
   heights.fill(700, 0, (rows ?? 512) * 512)
   return {pixels: {size: 512, heights, validRows: rows}, resolved: key}
  }
  const load = createRoutingElevation({request, send: request, wait: promise => promise,
   signal: new AbortController().signal}, {pooled: true})
  const plan = Array.from({length: 25}, (_, i) => ({tx: 100 + i * 2, ty: 0, blocks: new Set([1])}))
  load.planRows(15, plan)
  // Fill the quadrant cache past the capacity of the decoded source cache.
  for (const {tx, ty} of plan) await load(15, tx, ty)
  load.planRows(15, [{tx: x, ty: 0, blocks: new Set([block])}])
  load.warmRaw(15, [[x, 0]])
  const heights = await load(15, x, 0)
  assert.ok(heights)
  assert.deepEqual(requests, expectedRows)
 }
})

test('bounded Float32 heights give the same edge and segment costs', () => {
 const terrain = field(([lon]) => ({
  height: Math.fround((lon - .001) * 2 ** 110),
  grade: 21,
 }))
 const bounded = {...terrain, boundedHeights: true}
 const weights = PRESETS.skitour
 assert.deepEqual(makeEdgeScorer(corridor, bounded, weights)(0, 1),
  makeEdgeScorer(corridor, terrain, weights)(0, 1))
 const baseline = makeSegmentScorer(corridor, terrain, weights)
 const candidate = makeSegmentScorer(corridor, bounded, weights)
 assert.deepEqual(candidate(start, end), baseline(start, end))
 assert.equal(candidate.samples(), baseline.samples())
})

test('a custom terrain sampler still rejects a non-finite track grade', () => {
 const terrain = field(([lon]) => ({height: lon < .001 ? 0 : 1e307, grade: 0}))
 const weights = {elevation: 0, track: 0, terrain: 0, traverse: false}
 assert.equal(makeEdgeScorer(corridor, terrain, weights)(0, 2), null)
 assert.equal(makeSegmentScorer(corridor, terrain, weights)(start, end), null)
})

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
 const rough = base.nodes.slice(base.start, base.end + 1).filter((_, i) => i % base.rows === 0)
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

test('a 15 km terrain leg detours outside its initial corridor and yields to the worker pool', async () => {
 const {planRoute} = await import('../src/map/planner/route-job.js')
 const a = [0, 0], b = [.135, 0]
 const initial = makeCorridor(a, b)
 const wallEnd = .043
 assert.ok(initial.nodes.every(([, lat]) => Math.abs(lat) < wallEnd))
 const heights = new Float32Array(256 * 256).fill(300)
 const flat = {heights, grades: new Float32Array(heights.length)}
 const smoothed = async (z, x, y) => {
  const size = 256 * 2 ** z
  const lon = col => (x * 256 + col + .5) / size * 360 - 180
  if (lon(255) < .063 || lon(0) > .072) return flat
  const grades = new Float32Array(heights.length)
  for (let row = 0; row < 256; row++) {
   const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (y * 256 + row + .5) / size))) * 180 / Math.PI
   if (Math.abs(lat) >= wallEnd) continue
   for (let col = 0; col < 256; col++) if (lon(col) >= .063 && lon(col) <= .072) grades[row * 256 + col] = .95
  }
  return {heights, grades}
 }
 let yields = 0
 const cache = new Map()
 const options = {smoothed, cache, pause: async () => { yields++ }}
 const result = await planRoute([a, b], PRESETS.skitour, options)
 assert.deepEqual(result.failed, [false])
 const route = result.paths[0]
 assert.deepEqual([route[0], route.at(-1)], [a, b])
 assert.ok(dense(route).every(([lon, lat]) => lon <= .064 || lon >= .071 || Math.abs(lat) >= wallEnd))
 const length = route.slice(1).reduce((sum, p, i) => sum + groundDistance(route[i], p), 0)
 assert.ok(length > 18_000 && length < 27_000, `detour length ${length}`)
 assert.ok(yields > 0)
 const reversed = await planRoute([b, a], PRESETS.skitour, options)
 assert.deepEqual(reversed.paths[0], route.slice().reverse())
})

test('edge scoring detects a steep strip with flat endpoint samples', () => {
 const terrain = field(([lon, lat]) => ({height: 0, grade: Math.abs(lon - .001) < .00005 && lat < .0002 ? 85 : 0}))
 const score = makeEdgeScorer(corridor, terrain, PRESETS.crosscountry)
 assert.ok(score(0, 2).cost > score(0, 1).cost + score(1, 2).cost)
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

test('packed CPU terrain matches whole-tile smoothing at seams and keeps gaps masked', async () => {
 const {routingField, ROUTING_BLOCK} = await import('../src/map/planner/routing-terrain.js')
 const {padHeights, slopeField} = await import('../src/map/terrain/slope.js')
 const tiles = [-1, 0, 1].flatMap(y => [-1, 0, 1].map(x =>
  Float32Array.from({length: 256 * 256}, (_, i) =>
   700 + 8 * Math.sin((256 * x + i % 256) / 13) + 4 * Math.cos((256 * y + (i >> 8)) / 9))))
 const side = 256 / ROUTING_BLOCK
 const blocks = new Set([0, 1, 2, side, side + 2, side - 1, (side >> 1) * side + (side >> 1), side * side - 1])
 const z = 14, x = 8410, y = 4570
 const full = slopeField(padHeights(tiles), z, y)
 const partial = await routingField(z, x, y, blocks, async (_, tx, ty) => tiles[(ty - y + 1) * 3 + tx - x + 1])
 for (const block of blocks) {
  const ox = block % side * ROUTING_BLOCK, oy = Math.floor(block / side) * ROUTING_BLOCK
  for (let row = 0; row < ROUTING_BLOCK; row++) for (let col = 0; col < ROUTING_BLOCK; col++) {
   const i = (oy + row) * 256 + ox + col
   assert.equal(partial.heights[i], full.heights[i])
   assert.equal(partial.grades[i], full.grades[i])
  }
 }
 const hole = ROUTING_BLOCK * 256 + ROUTING_BLOCK
 assert.ok(Number.isNaN(partial.heights[hole]))
 assert.ok(Number.isNaN(partial.grades[hole]))
})

test('fine passes reuse only requested blocks with the same terrain inputs', async () => {
 const {computeRoutingField, routingField} = await import('../src/map/planner/routing-terrain.js')
 const tiles = Array.from({length: 9}, (_, tile) => Float32Array.from({length: 65536}, (_, i) =>
  i % 6001 === 0 ? NaN : 700 + 4 * Math.sin((i % 256) / 14 + tile) + 2 * Math.cos((i >> 8) / 6 - tile)))
 const z = 15, x = 16600, y = 8100
 const load = async (_, tx, ty) => tiles[3 * (ty - y + 1) + tx - x + 1]
 const cache = new WeakMap()
 const first = new Set([0, 1, 7, 8, 9, 19, 20, 21, 34, 35, 56])
 const next = new Set([1, 7, 8, 9, 20, 21, 35, 36, 63])
 const scheduled = []
 const schedule = (input, z, y, selected) => {
  scheduled.push([...selected])
  return computeRoutingField(input, z, y, selected)
 }
 await routingField(z, x, y, first, load, undefined, schedule, cache, true)
 // Only the top-right block must be redone due to its changed corner halo.
 tiles[2] = Float32Array.from(tiles[2], height => height + 1)
 const reused = await routingField(z, x, y, next, load, undefined, schedule, cache)
 assert.deepEqual(scheduled, [[...first], [7, 36, 63]])
 assert.deepEqual(reused, await routingField(z, x, y, next, load))
})
test('packed terrain samples match dense samples between blocks and tiles', async () => {
 const {terrain} = await import('../src/map/planner/route-job.js')
 const {routingField} = await import('../src/map/planner/routing-terrain.js')
 const z = 15, size = 256 * 2 ** z
 const x = 17000 * 256, y = 9000 * 256
 const at = (dx, dy) => [
  (x + dx + .5) * 360 / size - 180,
  Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + dy + .5) / size))) * 180 / Math.PI,
 ]
 const nodes = [at(31.25, 31.5), at(255.5, 255.5), at(256.5, 256.5)]
 const corridor = {nodes, spacing: 8, start: 0, end: 2}
 const load = async (_, tx, ty) => Float32Array.from({length: 65536}, (_, i) =>
  600 + 4 * Math.sin((tx * 256 + i % 256) / 25) + 6 * Math.cos((ty * 256 + (i >> 8)) / 20))
 const read = packed => terrain(corridor, () => false, load, true, null, z, (z, x, y, blocks) =>
  routingField(z, x, y, blocks, load, null, null, null, false, packed))
 const dense = await read(false), packed = await read(true)
 assert.deepEqual(packed.heights, dense.heights)
 assert.deepEqual(packed.grades, dense.grades)
 for (const [dx, dy] of [[30.5, 30.5], [31.5, 31.5], [32.5, 32.5], [255.5, 255.5], [250, 249], [256.5, 256.5], [180, 180]]) {
  assert.deepEqual(packed.samplePixel(x + dx, y + dy), dense.samplePixel(x + dx, y + dy))
 }
})

test('a route decodes one source image for concurrent terrain quadrants and preserves parent resampling', async t => {
 const {createRoutingElevation} = await import('../src/map/planner/routing-terrain.js')
 const {elevationFromSource} = await import('../src/map/terrain/elevation.js')
 const size = 4
 const values = Float32Array.from({length: size * size}, (_, i) => i)
 const rgba = new Uint8ClampedArray(size * size * 4)
 values.forEach((value, i) => rgba.set([128, value, 0, 255], i * 4))
 let requests = 0, decodes = 0
 for (const name of ['createImageBitmap', 'OffscreenCanvas']) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name)
  t.after(() => {
   if (original) Object.defineProperty(globalThis, name, original)
   else delete globalThis[name]
  })
 }
 globalThis.createImageBitmap = async () => {
  decodes++
  return {width: size, height: size, close() {}}
 }
 globalThis.OffscreenCanvas = class {
  getContext() { return {drawImage() {}, getImageData() { return {data: rgba} }} }
 }
 const ctx = {
  request: async (topic, {owner}) => {
   assert.equal(topic, 'elevation-tile')
   assert.equal(owner, 'routing')
   requests++
   return {png: new ArrayBuffer(0), key: '0/0/0'}
  },
  wait: promise => promise,
 }
 const load = createRoutingElevation(ctx)
 const [a, b] = await Promise.all([load(2, 2, 2), load(2, 3, 2)])
 assert.equal(requests, 1)
 assert.equal(decodes, 1)
 assert.deepEqual(a, elevationFromSource({heights: values, size}, '0/0/0', 2, 2, 2))
 assert.deepEqual(b, elevationFromSource({heights: values, size}, '0/0/0', 2, 3, 2))
 assert.equal(await load(2, -2, 2), a)

 const queued = []
 const pooled = createRoutingElevation({request: async (topic, tile) => {
  queued.push({topic, tile})
  return {pixels: {heights: values, size}, resolved: '0/0/0'}
 }}, {pooled: true})
 const [c, d] = await Promise.all([pooled(2, 2, 2), pooled(2, 3, 2)])
 assert.deepEqual(queued, [{topic: 'route-source-decode', tile: {z: 2, x: 2, y: 2}}])
 assert.deepEqual([c, d], [a, b])
 assert.equal(decodes, 1)

 const retry = []
 const fallback = createRoutingElevation({
  ...ctx,
  signal: new AbortController().signal,
  request: (topic, tile) => {
   retry.push(topic)
   if (topic === 'route-source-decode') return Promise.reject(new Error('Decoder unavailable'))
   return ctx.request(topic, tile)
  },
 }, {pooled: true})
 assert.deepEqual(await fallback(2, 2, 2), a)
 assert.deepEqual(retry, ['route-source-decode', 'elevation-tile'])
})


test('a prefetched source is shared by both quadrants and a failed prefetch can retry', async () => {
 const {createRoutingElevation} = await import('../src/map/planner/routing-terrain.js')
 const {elevationFromSource} = await import('../src/map/terrain/elevation.js')
 const pixels = {heights: Float32Array.from({length: 16}, (_, i) => i), size: 4}
 const response = {pixels, resolved: '0/0/0'}
 let retries = 0
 const prefetched = []
 const ctx = {
  signal: new AbortController().signal,
  send: (topic, tile) => {
   assert.equal(topic, 'route-source-decode')
   prefetched.push(tile)
   return tile.x === 0 ? Promise.reject(new Error('prefetch failed')) : Promise.resolve(response)
  },
  request: async topic => {
   assert.equal(topic, 'route-source-decode')
   retries++
   return response
  },
  wait: promise => promise,
 }
 const load = createRoutingElevation(ctx, {pooled: true})
 load.prefetch([[0, 0], [1, -1], [-179, 0]], 2)
 assert.deepEqual(prefetched, [{z: 2, x: 2, y: 2}, {z: 2, x: 0, y: 2}])
 const [a, b, c] = await Promise.all([load(2, 2, 2), load(2, 3, 2), load(2, 0, 2)])
 assert.equal(retries, 1)
 assert.deepEqual(a, elevationFromSource(pixels, response.resolved, 2, 2, 2))
 assert.deepEqual(b, elevationFromSource(pixels, response.resolved, 2, 3, 2))
 assert.deepEqual(c, elevationFromSource(pixels, response.resolved, 2, 0, 2))
})


test('the lossless WebP route decoder preserves Terrarium channels and falls back on partial alpha', async t => {
 const {run} = await import('../src/map/planner/routing-decode-job.js')
 for (const name of ['ImageDecoder', 'createImageBitmap', 'OffscreenCanvas']) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name)
  t.after(() => {
   if (original) Object.defineProperty(globalThis, name, original)
   else delete globalThis[name]
  })
 }
 const source = new ArrayBuffer(26), header = new DataView(source)
 header.setUint32(0, 0x52494646)
 header.setUint32(4, 18, true)
 header.setUint32(8, 0x57454250)
 header.setUint32(12, 0x5650384c)
 header.setUint32(16, 5, true)
 header.setUint8(20, 0x2f)
 const bytes = Uint8Array.of(14, 37, 128, 255, 0, 0, 0, 0, 8, 2, 127, 255, 5, 16, 129, 255)
 let frameCloses = 0, decoderCloses = 0, canvasDecodes = 0
 globalThis.ImageDecoder = class {
  close() { decoderCloses++ }
  async decode() {
   return {image: {
    format: 'BGRA', displayWidth: 2, displayHeight: 2,
    allocationSize: () => bytes.length,
    copyTo: async target => { target.set(bytes); return [{offset: 0, stride: 8}] },
    close() { frameCloses++ },
   }}
  }
 }
 globalThis.createImageBitmap = async () => {
  canvasDecodes++
  return {width: 2, height: 2, close() {}}
 }
 globalThis.OffscreenCanvas = class {
  getContext() { return {drawImage() {}, getImageData() {
   return {data: Uint8ClampedArray.of(128, 37, 14, 255, 0, 0, 0, 0, 127, 2, 8, 255, 129, 16, 5, 120)}
  }} }
 }
 const ctx = {
  request: async () => ({png: source, key: '0/0/0'}),
  wait: promise => promise,
  signal: new AbortController().signal,
 }
 const expected = Float32Array.of(37 + 14 / 256, NaN, -254 + 8 / 256, 272 + 5 / 256)
 assert.deepEqual((await run({z: 1, x: 0, y: 0}, ctx)).result.pixels.heights, expected)
 assert.equal(canvasDecodes, 0)
 bytes[15] = 120
 assert.deepEqual((await run({z: 1, x: 0, y: 0}, ctx)).result.pixels.heights, expected)
 assert.equal(canvasDecodes, 1)
 assert.equal(frameCloses, 2)
 assert.equal(decoderCloses, 2)
})

test('single-block segment samples match the ordinary pixel sampler at terrain boundaries', async () => {
 const zoom = 2, width = 2 ** zoom * 256
 const point = (x, y) => [(x + .5) * 360 / width - 180,
  Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + .5) / width))) * 180 / Math.PI]
 const nodes = [point(18, 17), point(36, 34), point(250, 246), point(258, 249),
  point(-.3, 17), point(1022, 17), point(18, 1022)]
 const grid = {nodes, start: 0, end: nodes.length - 1, spacing: 8}
 const dense = (z, x, y) => ({
  heights: Float32Array.from({length: 256 ** 2}, (_, i) => (i + x - y) / 17),
  grades: Float32Array.from({length: 256 ** 2}, (_, i) => (i + x + y) % 97 / 80),
 })
 const packed = (z, x, y, blocks) => {
  const source = dense(z, x, y)
  const blockOffsets = new Int32Array(64).fill(-1)
  const heights = new Float32Array(blocks.size * 32 ** 2)
  const grades = new Float32Array(heights.length)
  let out = 0
  for (const index of blocks) {
   blockOffsets[index] = out
   for (let row = 0; row < 32; row++) {
    const start = (Math.floor(index / 8) * 32 + row) * 256 + (index % 8) * 32
    heights.set(source.heights.subarray(start, start + 32), out)
    grades.set(source.grades.subarray(start, start + 32), out)
    out += 32
   }
  }
  return {blockOffsets, heights, grades}
 }
 const {terrain} = await import('../src/map/planner/route-job.js')
 for (const usePacked of [false, true]) {
  const field = await terrain(grid, () => false, undefined, true, dense, zoom, usePacked ? packed : undefined)
  const block = {}
  for (const [ax, ay, dx, dy] of [[18.5, 17.25, 10, 4], [35.5, 32.5, 8, 2], [250.75, 246.25, -8, 4]]) {
   assert.ok(field.prepareSegmentBlock(ax, ay, dx, dy, block))
   for (const t of [0, .125, .5, .875, 1]) {
    const x = ax + dx * t, y = ay + dy * t
    assert.deepEqual(field.sampleSegmentBlock(x, y, block, {}), field.samplePixel(x, y))
   }
  }
  assert.ok(!field.prepareSegmentBlock(253, 246, 4, 0, block), 'tile seam')
  assert.ok(!field.prepareSegmentBlock(-.3, 17, 1, 0, block), 'antimeridian seam')
  assert.ok(!field.prepareSegmentBlock(18, 1022, 0, 1, block), 'clamped pole')
  if (usePacked) assert.ok(!field.prepareSegmentBlock(29, 17, 4, 0, block), 'packed block seam')
 }
})
