// PROTOTYPE comparison: BezierSurface against the contour atlas (time,
// evaluations, size, error against the field, band pixels), and the
// contours recovered from the surface (built on the surface alone, then
// measured against the field). Run with --experimental-loader
// ./tests/node-real-ol-loader.mjs; env: C (source | target), TOL, DEPTH,
// PIXELS (minCellPixels), SKIP_ATLAS.
import {get, getTransform} from 'ol/proj.js'
import {PROJECTION_STRINGS} from '../../src/map/projections/worker-index.js'
import {ContourAtlas} from '../../geo/contour_atlas.js'
import {DistortionField} from '../../geo/distortion_field.js'
import {BezierSurface} from '../../geo/bezier_surface.js'
import {BezierPath} from '../../core/bezier_path.js'
import {bandCheck, surfaceBandCheck} from './band_check.mjs'
const coordinate = process.env.C ?? 'source'
const field = new DistortionField(get('FROST:TRIPTYCHIAL'), get('EPSG:3857'), {coordinate, transforms: getTransform, definitions: PROJECTION_STRINGS})
const summary = r => r.map(x => `z${x.sourceZoom}: ${x.wrong}/${x.checked}${x.undefinedPixels ? ` (${x.undefinedPixels} undefined)` : ''}`).join(', ')
// Field error along every path: largest |d - level|, paths over .01 and .005.
const pathErrors = atlas => {
  const e = atlas.data.extent; let max = 0, over01 = 0, over005 = 0
  for (const p of atlas.data.paths) {
    const level = p.step / atlas.data.steps; let pm = 0
    for (const [x, y] of new BezierPath(p.points).samples(8)) {
      const v = field.at([e[0] + (x - Math.floor(x)) * (e[2] - e[0]), e[1] + y * (e[3] - e[1])])
      if (v !== null) pm = Math.max(pm, Math.abs(v - level))
    }
    max = Math.max(max, pm); if (pm > .01) over01++; if (pm > .005) over005++
  }
  return `field error along paths: max ${max.toFixed(4)}, paths over .005: ${over005}, over .01: ${over01}`
}
const perLevel = atlas => { const m = new Map(); for (const p of atlas.data.paths) m.set(p.step, (m.get(p.step) || 0) + 1); return m }
let direct = null
if (!process.env.SKIP_ATLAS) {
  const t0 = performance.now()
  for await (direct of ContourAtlas.fromField(field, {steps: 4}));
  console.log(`contour atlas: ${(performance.now() - t0).toFixed(0)} ms, ${direct.stats.samples} evaluations, ${direct.data.paths.length} paths, ${JSON.stringify(direct.data).length} bytes as JSON;`, pathErrors(direct), coordinate === 'source' ? '; bands ' + summary(bandCheck(direct)) : '')
}
const t0 = performance.now()
const surface = new BezierSurface(field, {...(process.env.TOL ? {tolerance: +process.env.TOL} : {}), ...(process.env.DEPTH ? {maxDepth: +process.env.DEPTH} : {}), ...(process.env.PIXELS ? {minCellPixels: +process.env.PIXELS} : {}), ...(process.env.KEEP ? {undefinedUnresolved: false} : {})})
const ms = performance.now() - t0, s = surface.stats
console.log(`surface: ${ms.toFixed(0)} ms, ${s.evaluations} evaluations, ${s.vertices} vertices, ${s.nodes} nodes, ${s.byteLength} bytes (float32), max depth ${s.maxDepth}, ${s.passes} passes, leaves stopped by depth ${s.depthLimited}, by pixel size ${s.pixelLimited}`)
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
// Contours recovered from the surface: the contour builder on the surface
// alone (no field evaluations), then measured against the field.
{
  const t0 = performance.now(), ext = field.extent
  const onSurface = {extent: ext, periodicX: field.periodicX, visibility: field.visibility, at: p => surface.at((p[0] - ext[0]) / (ext[2] - ext[0]), (p[1] - ext[1]) / (ext[3] - ext[1]))}
  let recovered
  for await (recovered of ContourAtlas.fromField(onSurface, {steps: 4}));
  console.log(`recovered contours: ${(performance.now() - t0).toFixed(0)} ms (surface lookups ${recovered.stats.samples}), ${recovered.data.paths.length} paths;`, pathErrors(recovered), coordinate === 'source' ? '; bands ' + summary(bandCheck(recovered)) : '')
  if (direct) {
    const a = perLevel(direct), b = perLevel(recovered), diff = []
    for (const step of new Set([...a.keys(), ...b.keys()])) if ((a.get(step) || 0) !== (b.get(step) || 0)) diff.push(`${step / 4}:${a.get(step) || 0}→${b.get(step) || 0}`)
    console.log('levels whose path counts differ (atlas → recovered):', diff.sort((x, y) => parseFloat(x) - parseFloat(y)).join(' ') || 'none')
  }
}
