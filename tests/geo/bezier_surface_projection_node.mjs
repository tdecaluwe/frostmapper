// Run with --experimental-loader ./tests/node-real-ol-loader.mjs.
// BezierSurface of a projection distortion field (EPSG:3857 target, the
// EPSG:3035 source plane), built with the view's resolution metric: its
// evaluations and at() digest as recorded from the reference builder, its
// error within the tolerance at seeded points, and the contours recovered
// from the surface alone level by level as many as the atlas's of the field.
// BEZIER_MODULE and METRIC_MODULE (exporting contourMetric(field)) run
// another implementation against it.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {getTransform} from 'ol/proj.js'
import {get, PROJECTION_STRINGS} from '../../src/map/projections/worker-index.js'
import {ContourAtlas} from '../../geo/contour_atlas.js'
import {ContourVisibility} from '../../geo/contour_visibility.js'
import {DistortionField} from '../../geo/distortion_field.js'

const {BezierSurface} = await import(process.env.BEZIER_MODULE ?? '../../core/bezier_surface.js')
const metricOf = process.env.METRIC_MODULE ? (await import(process.env.METRIC_MODULE)).contourMetric : field => ContourVisibility.metric(field)
// (at() digest since format v5: its data closer to what was certified.)
const RECORDED = {evaluations: 2337, at: 'ce77d7059c2de15e'}

const field = new DistortionField(get('EPSG:3857'), get('EPSG:3035'), {coordinate: 'source', definitions: PROJECTION_STRINGS, transforms: getTransform})
const surface = BezierSurface.fromField(field, {tolerance: .003, metric: metricOf(field)}), e = field.extent
let seed = 1
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
const NULL = new Float64Array(new BigInt64Array([0x7ff8dead0000beefn]).buffer)[0], values = new Float64Array(4000)
let max = 0, compared = 0, lost = 0
for (let i = 0; i < 4000; i++) {
  const p = [e[0] + random() * (e[2] - e[0]), e[1] + random() * (e[3] - e[1])], v = surface.at(p), f = field.at(p)
  values[i] = v === null ? NULL : v
  if (f === null) continue
  if (v === null) { lost++; continue }
  compared++
  max = Math.max(max, Math.abs(v - f))
}
const digest = createHash('sha256').update(new Uint8Array(values.buffer)).digest('hex').slice(0, 16)
if (process.env.UPDATE === '1') console.log({evaluations: surface.stats.evaluations, at: digest})
else assert.deepEqual({evaluations: surface.stats.evaluations, at: digest}, RECORDED)
assert.ok(compared > 100 && lost === 0 && max <= surface.tolerance, `max ${max}, lost ${lost}`)
const perLevel = atlas => { const m = {}; for (const p of atlas.data.paths) m[p.step] = (m[p.step] ?? 0) + 1; return m }
let direct, recovered
for await (direct of ContourAtlas.fromField(field, {steps: 4}));
for await (recovered of ContourAtlas.fromField(surface, {steps: 4}));
assert.deepEqual(perLevel(recovered), perLevel(direct))
console.log('bezier surface projection ok')
