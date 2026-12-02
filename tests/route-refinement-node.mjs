import assert from 'node:assert/strict'
import test from 'node:test'
import {PRESETS} from '../src/map/planner/cost.js'
import {makeEdgeScorer, refineLeg} from '../src/map/planner/refine-leg.js'
import {findLeg, makeCorridor, makeRefinementCorridor} from '../src/map/planner/routing.js'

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

test('refinement retains the detour around a steep band between grid samples', () => {
 const steep = field(([lon, lat]) => ({
  height: 0,
  grade: Math.abs(lon - .001) < .0002 && Math.abs(lat) < .0002 ? 100 : 0,
 }))
 assert.deepEqual(refineLeg(path, steep, corridor, PRESETS.crosscountry), path)
})

test('refinement rejects a shortcut across missing elevation data', () => {
 const missing = field(([lon, lat]) =>
  Math.abs(lon - .001) < .0002 && Math.abs(lat) < .0002 ? null : {height: 0, grade: 0})
 assert.deepEqual(refineLeg(path, missing, corridor, PRESETS.hiking), path)
})

test('a long route finds a narrow gentle passage between the original grid rows', () => {
 const base = makeCorridor([0, 0], [.18, 0])
 const rough = base.nodes.filter((_, i) => i % base.rows === base.start)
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
