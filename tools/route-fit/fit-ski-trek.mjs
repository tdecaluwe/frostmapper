// Fits planner routes to the Tafjord ski trek tracks
// (data/ski-trek/exposure-routes.geojson): first one set of cost weights for
// all tracks, then per track the fewest waypoints for which the planned route
// stays near the track. Writes data/ski-trek/planner-routes.json, the routes
// the planner starts with.
//
//   node tools/route-fit/fit-ski-trek.mjs [tile-cache-dir] [--weights-only] [--weights=elevation,grade,angle]
//
// Elevation: the planner's own Terrarium tiles and solver (route-job.js), so
// the fit describes what the app computes. Tracks: Kartverket 1 m terrain.
import fs from 'node:fs'
import {planRoute} from '../../src/map/planner/route-job.js'
import {trackSensitivity, terrainSensitivity} from '../../src/map/planner/cost.js'
import {nodeTileLoader} from './terrain-node.mjs'

const root = new URL('../../', import.meta.url)
const args = process.argv.slice(2)
const cacheDir = args.find(a => !a.startsWith('--')) ?? '/tmp/frostmapper-terrarium'
const loadTile = nodeTileLoader(cacheDir)
const data = JSON.parse(fs.readFileSync(new URL('data/ski-trek/exposure-routes.geojson', root)))
const TOLERANCE = 60, SAMPLE = 20

const routes = new Map()
for (const list of ['features', 'day1_options', 'additional_routes']) for (const f of data[list] || []) routes.set(f.properties.id, f)

// Local metric coordinates around the study area.
const LAT0 = 62.2 * Math.PI / 180, M = 6371008.8 * Math.PI / 180
const xy = ([lon, lat]) => [lon * M * Math.cos(LAT0), lat * M]
function resample(points, step = SAMPLE) {
 const out = [], index = []
 let carry = 0
 for (let i = 1; i < points.length; i++) {
  const a = xy(points[i - 1]), b = xy(points[i]), length = Math.hypot(b[0] - a[0], b[1] - a[1])
  for (let d = carry; d < length; d += step) { out.push([a[0] + (b[0] - a[0]) * d / length, a[1] + (b[1] - a[1]) * d / length]); index.push(i - 1) }
  carry = (carry - length) % step; if (carry < 0) carry += step
 }
 out.push(xy(points.at(-1))); index.push(points.length - 1)
 return {points: out, index}
}
// Distances from samples to a polyline, with a coarse bucket grid.
function distances(samples, line) {
 const cell = 200, grid = new Map(), key = (x, y) => `${Math.floor(x / cell)},${Math.floor(y / cell)}`
 for (let i = 1; i < line.length; i++) {
  const [a, b] = [line[i - 1], line[i]]
  const x0 = Math.min(a[0], b[0]), x1 = Math.max(a[0], b[0]), y0 = Math.min(a[1], b[1]), y1 = Math.max(a[1], b[1])
  for (let x = Math.floor(x0 / cell); x <= Math.floor(x1 / cell); x++) for (let y = Math.floor(y0 / cell); y <= Math.floor(y1 / cell); y++) {
   const k = `${x},${y}`; if (!grid.has(k)) grid.set(k, []); grid.get(k).push(i)
  }
 }
 const segment = (p, i) => {
  const a = line[i - 1], b = line[i], dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy
  const t = l ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l)) : 0
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy)
 }
 return samples.map(p => {
  for (let r = 1; r < 50; r++) {
   let best = Infinity
   const cx = Math.floor(p[0] / cell), cy = Math.floor(p[1] / cell)
   for (let x = cx - r; x <= cx + r; x++) for (let y = cy - r; y <= cy + r; y++) for (const i of grid.get(`${x},${y}`) || []) best = Math.min(best, segment(p, i))
   if (best <= (r - 0.5) * cell) return best
  }
  return Math.min(...line.slice(1).map((_, i) => segment(p, i + 1)))
 })
}
const stats = values => {
 const sorted = values.slice().sort((a, b) => a - b)
 return {mean: values.reduce((a, b) => a + b, 0) / values.length, p95: sorted[Math.floor(0.95 * (sorted.length - 1))], max: sorted.at(-1)}
}
// Legs solved once per weight set (planRoute evicts beyond its size; this never does).
class Unbounded extends Map { get size() { return 0 } }
const legCaches = new Map()
async function evaluate(track, waypoints, weights) {
 const key = JSON.stringify(weights)
 if (!legCaches.has(key)) legCaches.set(key, new Unbounded())
 const result = await planRoute(waypoints, weights, {loadTile, cache: legCaches.get(key)})
 const planned = result.paths.flatMap((p, i) => i ? p.slice(1) : p)
 const line = planned.map(xy)
 const toPath = distances(track.points, line)
 const toTrack = distances(resample(planned).points, track.points)
 return {result, toPath, score: (stats(toPath).mean + stats(toTrack).mean) / 2, stats: stats(toPath.concat(toTrack))}
}
const coordinates = id => routes.get(id).geometry.coordinates.map(([lon, lat]) => [lon, lat])
const tracks = new Map([...routes.keys()].filter(id => id !== 'R').map(id => {
 const c = coordinates(id)
 return [id, {coords: c, ...resample(c)}]
}))
const evenly = (track, spacing) => {
 const n = Math.max(1, Math.round(track.points.length * SAMPLE / spacing))
 return Array.from({length: n + 1}, (_, i) => track.coords[track.index[Math.round(i * (track.points.length - 1) / n)]])
}
const weightsOf = ({elevation, grade, angle}) => ({elevation, track: grade ? trackSensitivity(grade) : 0, terrain: angle ? terrainSensitivity(angle) : 0, traverse: false})

// Stage 1: one weight set for all tracks, waypoints every 4 km.
const FIT_IDS = ['1a', '2', '3', '4', '5', 'JM', 'VP']
async function totalScore(parameters) {
 let total = 0
 for (const id of FIT_IDS) total += (await evaluate(tracks.get(id), evenly(tracks.get(id), 4000), weightsOf(parameters))).score
 return total / FIT_IDS.length
}
const given = args.find(a => a.startsWith('--weights='))?.slice(10).split(',').map(Number)
let best = given ? {elevation: given[0], grade: given[1], angle: given[2]} : {elevation: 16, grade: 25, angle: 20}
let bestScore = given ? 0 : await totalScore(best)
if (!given) console.log('start', best, bestScore.toFixed(1))
const steps = {elevation: [0, 2, 4, 8, 12, 16, 24, 32, 48, 64], grade: [0, 10, 15, 20, 25, 35, 50], angle: [0, 8, 10, 12, 15, 18, 22, 27, 33, 40]}
for (let round = 0; round < (given ? 0 : 3); round++) {
 let improved = false
 for (const key of Object.keys(steps)) for (const value of steps[key]) {
  if (value === best[key]) continue
  const candidate = {...best, [key]: value}, score = await totalScore(candidate)
  console.log(' ', JSON.stringify(candidate), score.toFixed(1))
  if (score < bestScore - 0.05) { best = candidate; bestScore = score; improved = true; console.log('best', best, bestScore.toFixed(1)) }
 }
 if (!improved) break
}
const weights = weightsOf(best)
console.log('weights', best, weights)
if (args.includes('--weights-only')) process.exit(0)

// Stage 2: per track, add the worst-fitting track point as a waypoint until
// the route stays within TOLERANCE, then drop waypoints that are not needed.
async function fitWaypoints(id) {
 const track = tracks.get(id)
 let chosen = [0, track.points.length - 1]
 const points = () => chosen.map(i => track.coords[track.index[i]])
 let fit = await evaluate(track, points(), weights)
 const limit = 2 + Math.ceil(track.points.length * SAMPLE / 700)
 while (fit.stats.max > TOLERANCE && chosen.length < limit) {
  let worst = -1, worstDistance = 0
  fit.toPath.forEach((d, i) => { if (d > worstDistance && !chosen.includes(i)) { worst = i; worstDistance = d } })
  if (worst < 0) break
  chosen = [...chosen, worst].sort((a, b) => a - b)
  fit = await evaluate(track, points(), weights)
 }
 const goal = Math.max(TOLERANCE, fit.stats.max)
 for (let k = 1; k < chosen.length - 1;) {
  const trial = chosen.filter((_, i) => i !== k)
  const trialFit = await evaluate(track, trial.map(i => track.coords[track.index[i]]), weights)
  if (trialFit.stats.max <= goal && trialFit.score <= fit.score * 1.1) { chosen = trial; fit = trialFit } else k++
 }
 console.log(id, `${chosen.length} waypoints`, `mean ${fit.score.toFixed(1)} m, p95 ${fit.stats.p95.toFixed(0)} m, max ${fit.stats.max.toFixed(0)} m`)
 return {points: points(), fit}
}

const VARIANTS = {'1a': '#b02a37', '1b': '#8651b8', 2: '#165dce', 3: '#8a3daa', 4: '#b05b00', 5: '#087b53', R: '#087b53', D3B: '#b07330', D4B: '#357a60', VP: '#3571b3', VPB: '#1f8a9e', VJ: '#266a4d', JM: '#a16e18', JMB: '#ab286f'}
const name = p => p.day === 6 ? `Day 6 · ${p.start} → ${p.end}`
 : p.day ? `Day ${/^1[ab]$/.test(p.id) ? p.id : p.day}${/B$/.test(p.id) ? ' alt.' : ''} · ${p.start} → ${p.end}`
 : `${p.start} → ${p.end}${/B$/.test(p.id) ? ' (alt.)' : ''}`
const round = value => Math.round(value * 1e6) / 1e6
const output = []
const fitted = new Map()
for (const id of tracks.keys()) fitted.set(id, await fitWaypoints(id))
for (const [id, feature] of routes) {
 const p = feature.properties
 const source = id === 'R' ? fitted.get('5') : fitted.get(id)
 const reverse = id === 'R'
 const flip = list => reverse ? list.slice().reverse() : list
 const {paths, heights, failed} = source.fit.result
 output.push({
  id: `ski-trek-${id}`, name: name(p), group: 'Tafjord ski trek',
  points: flip(source.points).map(point => point.map(round)),
  weights, preset: 'skitour',
  style: {color: VARIANTS[id] ?? VARIANTS[p.day] ?? '#8050a0', width: 3, dash: /B$/.test(id) || id === '1b' ? 'dashed' : 'solid'},
  visible: true,
  paths: flip(paths).map(path => flip(path).map(point => point.map(round))),
  heights: flip(heights).map(flip),
  failed: flip(failed),
  fit: {source: id === 'R' ? '5 (reversed)' : id, mean_m: Math.round(source.fit.score), p95_m: Math.round(source.fit.stats.p95), max_m: Math.round(source.fit.stats.max)},
 })
}
const order = r => { const p = routes.get(r.id.slice(9)).properties; return [(p.day || 9), r.id] }
output.sort((a, b) => order(a)[0] - order(b)[0] || order(a)[1].localeCompare(order(b)[1]))
fs.writeFileSync(new URL('data/ski-trek/planner-routes.json', root), JSON.stringify({
 description: 'Planner routes fitted to the Tafjord ski trek tracks by tools/route-fit/fit-ski-trek.mjs',
 tolerance_m: TOLERANCE, parameters: best, routes: output,
}))
console.log('wrote', output.length, 'routes')
