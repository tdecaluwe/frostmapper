// PROTOTYPE comparison: BezierSurface against the contour atlas (time,
// evaluations, size, error against the field, band pixels). Run with
// --experimental-loader ./tests/node-real-ol-loader.mjs; env: C (source |
// target), TOL, DEPTH, SKIP_ATLAS.
import {get, getTransform} from 'ol/proj.js'
import {PROJECTION_STRINGS} from '../../src/map/projections/worker-index.js'
import {ContourAtlas} from '../../geo/contour_atlas.js'
import {DistortionField} from '../../geo/distortion_field.js'
import {BezierSurface} from '../../geo/bezier_surface.js'
import {bandCheck, surfaceBandCheck} from './band_check.mjs'
const coordinate = process.env.C ?? 'source'
const field = new DistortionField(get('FROST:TRIPTYCHIAL'), get('EPSG:3857'), {coordinate, transforms: getTransform, definitions: PROJECTION_STRINGS})
const summary = r => r.map(x => `z${x.sourceZoom}: ${x.wrong}/${x.checked}${x.undefinedPixels ? ` (${x.undefinedPixels} undefined)` : ''}`).join(', ')
if (!process.env.SKIP_ATLAS) {
  const t0 = performance.now()
  let atlas
  for await (atlas of ContourAtlas.fromField(field, {steps: 4}));
  console.log(`contour atlas: ${(performance.now() - t0).toFixed(0)} ms, ${atlas.stats.samples} evaluations, ${atlas.data.paths.length} paths, ${JSON.stringify(atlas.data).length} bytes as JSON`, coordinate === 'source' ? 'bands ' + summary(bandCheck(atlas)) : '')
}
const t0 = performance.now()
const surface = new BezierSurface(field, {...(process.env.TOL ? {tolerance: +process.env.TOL} : {}), ...(process.env.DEPTH ? {maxDepth: +process.env.DEPTH} : {})})
const ms = performance.now() - t0, s = surface.stats
console.log(`surface: ${ms.toFixed(0)} ms, ${s.evaluations} evaluations, ${s.vertices} vertices, ${s.nodes} nodes, ${s.byteLength} bytes (float32), max depth ${s.maxDepth}, depth-limited leaves ${s.depthLimited}`)
// Error against the field at random points (fixed seed).
let seed = 1
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
const e = field.extent, errors = []
let undefinedPoints = 0
const t1 = performance.now()
for (let i = 0; i < 20000; i++) {
  const u = random(), v = random(), truth = field.at([e[0] + u * (e[2] - e[0]), e[1] + v * (e[3] - e[1])])
  if (truth === null) continue
  const value = surface.at(u, v)
  if (value === null) { undefinedPoints++; continue }
  errors.push(Math.abs(value - truth))
}
errors.sort((a, b) => a - b)
const q = f => errors[Math.min(errors.length - 1, Math.floor(f * errors.length))].toExponential(1)
console.log(`error at ${errors.length} random points: median ${q(.5)}, 99% ${q(.99)}, 99.9% ${q(.999)}, max ${q(1)}; over ${surface.tolerance}: ${errors.filter(x => x > surface.tolerance).length}; undefined ${undefinedPoints}; ${((performance.now() - t1) / 20000 * 1000).toFixed(1)} µs per lookup with the field`)
if (coordinate === 'source') {
  const t2 = performance.now()
  const r = surfaceBandCheck(p => surface.at((p[0] - e[0]) / (e[2] - e[0]), (p[1] - e[1]) / (e[3] - e[1])), 4, [6, 8, 10, 12, 14, 16, 18])
  console.log('surface bands ' + summary(r), `(${(performance.now() - t2).toFixed(0)} ms)`)
}
