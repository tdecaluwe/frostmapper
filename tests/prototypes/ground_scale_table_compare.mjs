// PROTOTYPE comparison: Triptychial <- Mercator atlases from exact pair
// fields against atlases from per-projection ground scale tables (build
// time, evaluations, field error along every path, band masks in source
// coordinates). Run with --experimental-loader ./tests/node-real-ol-loader.mjs;
// env: TOLERANCE, MAX_DEPTH, BOUNDARY_DEPTH (tables), SINGULAR=0 (no singular term),
// C (target | source | both), LEVELS=1 (paths per level that differ).
import {get, getTransform} from 'ol/proj.js'
import {PROJECTION_STRINGS} from '../../src/map/projections/worker-index.js'
import {ContourAtlas} from '../../geo/contour_atlas.js'
import {DistortionField} from '../../geo/distortion_field.js'
import {BezierPath} from '../../core/bezier_path.js'
import {GroundScaleTable, TablePairField} from './ground_scale_table.mjs'
import {bandCheck} from './band_check.mjs'

const T = get('FROST:TRIPTYCHIAL'), Src = get('EPSG:3857'), opts = {transforms: getTransform, definitions: PROJECTION_STRINGS}
const tolerance = +(process.env.TOLERANCE ?? 1e-3), boundaryDepth = +(process.env.BOUNDARY_DEPTH ?? 10), maxDepth = +(process.env.MAX_DEPTH ?? 14)
const ground = {T: new DistortionField(T, 'ground', opts), S: new DistortionField(Src, 'ground', opts)}
const tables = {}
// Triptychial (oblique Peirce quincuncial) is conformal except at four points, the images of
// (±90°, 0°), (-180°, 45°) and (0°, -45°): (±S, ±S) with S half the extent's height, where the
// ground scale goes as log2 of the distance (exponent 1). SINGULAR=0 leaves them out.
const S = T.getExtent()[3], singular = {T: process.env.SINGULAR === '0' ? [] : [[S, S, 1], [S, -S, 1], [-S, S, 1], [-S, -S, 1]], S: []}
const period = {T: T.getExtent()[2] - T.getExtent()[0], S: 0}
for (const [k, field] of Object.entries(ground)) {
  const t0 = performance.now(), table = new GroundScaleTable(field, {tolerance, boundaryDepth, maxDepth, singular: singular[k], period: period[k]})
  tables[k] = {table, field}
  console.log(`table ${k === 'T' ? 'Triptychial' : 'Mercator'}: ${(performance.now() - t0).toFixed(0)} ms, ${table.evaluations} evaluations, ${table.nodes} nodes, ${(table.byteLength / 1e6).toFixed(1)} MB`)
}
// Table accuracy at random points against the exact ground fields.
for (const [k, {table, field}] of Object.entries(tables)) {
  const e = field.extent; let random = 11, worst = 0, n = 0, fallback = 0
  for (let i = 0; i < 20000; i++) {
    random = random * 48271 % 2147483647; const x = random / 2147483647; random = random * 48271 % 2147483647; const y = random / 2147483647
    const p = [lerp(e[0], e[2], x), lerp(e[1], e[3], y)], v = field.at(p)
    if (v === null) continue
    const t = table.at(p)
    if (t === undefined) { fallback++; continue }
    n++; worst = Math.max(worst, Math.abs(t - v))
  }
  console.log(`table ${k}: largest error ${worst.toExponential(2)} at ${n} random points (${fallback} fell back to the field)`)
}
function lerp(a, b, t) { return a + (b - a) * t }

const errors = (atlas, exact) => {
  const e = atlas.data.extent; let max = 0, bad = 0
  for (const p of atlas.data.paths) {
    const level = p.step / atlas.data.steps; let pm = 0
    for (const [x, y] of new BezierPath(p.points).samples(8)) {
      const v = exact.at([e[0] + (x - Math.floor(x)) * (e[2] - e[0]), e[1] + y * (e[3] - e[1])])
      if (v !== null) pm = Math.max(pm, Math.abs(v - level))
    }
    max = Math.max(max, pm); if (pm > .05) bad++
  }
  return `largest error ${max.toFixed(4)}, ${bad} paths over 0.05`
}
const build = async field => {
  const t0 = performance.now(); let a
  for await (a of ContourAtlas.fromField(field, {steps: 4}));
  return {atlas: a, ms: performance.now() - t0}
}
const planes = process.env.C === 'both' || !process.env.C ? ['target', 'source'] : [process.env.C]
for (const coordinate of planes) {
  const pair = new DistortionField(T, Src, {coordinate, ...opts})
  const exact = await build(pair)
  const own = coordinate === 'target' ? tables.T : tables.S, other = coordinate === 'target' ? tables.S : tables.T
  const toOther = coordinate === 'target' ? getTransform(T, Src) : getTransform(Src, T)
  const combined = new TablePairField(pair, own, other, toOther, (coordinate === 'target' ? Src : T).getExtent(), coordinate === 'target' ? 1 : -1)
  const fromTables = await build(combined)
  const bands = atlas => coordinate === 'source' ? ' · bands ' + bandCheck(atlas).map(r => `${r.wrong}/${r.checked}`).join(' ') : ''
  console.log(`${coordinate} exact:  ${exact.ms.toFixed(0)} ms, ${exact.atlas.stats.samples} evaluations, ${exact.atlas.data.paths.length} paths, ${errors(exact.atlas, pair)}${bands(exact.atlas)}`)
  if (process.env.LEVELS) {
    const count = a => { const m = {}; for (const p of a.data.paths) m[p.step / 4] = (m[p.step / 4] ?? 0) + 1; return m }
    const x = count(exact.atlas), y = count(fromTables.atlas)
    console.log('  paths per level that differ (exact / tables):', Object.keys({...x, ...y}).sort((a, b) => a - b).filter(k => x[k] !== y[k]).map(k => `${k}: ${x[k] ?? 0}/${y[k] ?? 0}`).join(', '))
  }
  console.log(`${coordinate} tables: ${fromTables.ms.toFixed(0)} ms, ${fromTables.atlas.stats.samples} evaluations (${combined.pairFallbacks} from the pair field), ${fromTables.atlas.data.paths.length} paths, ${errors(fromTables.atlas, pair)}${bands(fromTables.atlas)}`)
}
