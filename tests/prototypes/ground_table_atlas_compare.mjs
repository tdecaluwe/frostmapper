// PROTOTYPE comparison: the Triptychial ground atlas (Triptychial <- ground)
// from the exact field against one from a GroundScaleTable (the exact field
// where the table cannot say), interleaved. The table's time is counted.
// Run with --experimental-loader ./tests/node-real-ol-loader.mjs; env:
// SINGULAR=1 (subtract the four known singular points), ROUNDS.
import {get, getTransform} from 'ol/proj.js'
import {PROJECTION_STRINGS} from '../../src/map/projections/worker-index.js'
import {ContourAtlas} from '../../geo/contour_atlas.js'
import {DistortionField} from '../../geo/distortion_field.js'
import {BezierPath} from '../../core/bezier_path.js'
import {GroundScaleTable} from './ground_scale_table.mjs'

const T = get('FROST:TRIPTYCHIAL'), exact = new DistortionField(T, 'ground', {transforms: getTransform, definitions: PROJECTION_STRINGS})
const S = T.getExtent()[3], W = T.getExtent()[2] - T.getExtent()[0]
const singular = process.env.SINGULAR === '1' ? [[S, S, 1], [S, -S, 1], [-S, S, 1], [-S, -S, 1]] : []
const build = async field => { const t0 = performance.now(); let a; for await (a of ContourAtlas.fromField(field, {steps: 4})); return {a, ms: performance.now() - t0} }
const error = atlas => {
  const e = atlas.data.extent; let max = 0
  for (const p of atlas.data.paths) for (const [x, y] of new BezierPath(p.points).samples(8)) {
    const v = exact.at([e[0] + (x - Math.floor(x)) * (e[2] - e[0]), e[1] + y * (e[3] - e[1])]); if (v !== null) max = Math.max(max, Math.abs(v - p.step / 4))
  }
  return max.toFixed(4)
}
for (let round = 0; round < (+process.env.ROUNDS || 2); round++) {
  const x = await build(exact)
  const t0 = performance.now(), table = new GroundScaleTable(exact, {tolerance: 1e-3, maxDepth: 14, boundaryDepth: 10, singular, period: W}), tableMs = performance.now() - t0
  let fallbacks = 0
  const field = {extent: exact.extent, periodicX: exact.periodicX, visibility: exact.visibility, at: p => { const v = table.at(p); if (v !== undefined) return v; fallbacks++; return exact.at(p) }}
  const y = await build(field)
  console.log(`exact ${x.ms.toFixed(0)} ms (${x.a.stats.samples} evaluations, ${x.a.data.paths.length} paths, error ${error(x.a)}) | table ${tableMs.toFixed(0)} + ${y.ms.toFixed(0)} = ${(tableMs + y.ms).toFixed(0)} ms (${table.evaluations} + ${y.a.stats.samples} evaluations, ${fallbacks} exact, ${y.a.data.paths.length} paths, error ${error(y.a)})`)
}
