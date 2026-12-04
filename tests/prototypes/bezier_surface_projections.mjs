// PROTOTYPE stress test: BezierSurface on projection distortion fields,
// against the ContourAtlas built on the same field. Per pair: the atlas
// (time, evaluations, paths, field error along paths), the surface (time,
// evaluations by kind, noise, cuts, patches, passes, unresolved), the
// surface's error against the field at 20,000 random points (with lost =
// surface null where the field is defined, spurious = the reverse, and where
// they are), and the contours recovered from the surface alone, compared
// with the atlas level by level (the surface is itself a field). Run with --experimental-loader
// ./tests/node-real-ol-loader.mjs; env: PAIRS (comma-separated
// 'TARGET>SOURCE[@coordinate]', SOURCE may be 'ground'), TOL (tolerance),
// RES (resolution, display pixels), SKIP_ATLAS, SKIP_RECOVER, POINTS.
import {get, PROJECTION_STRINGS} from '../../src/map/projections/worker-index.js'
import {getTransform} from 'ol/proj.js'
import {ContourAtlas} from '../../geo/contour_atlas.js'
import {DistortionField} from '../../geo/distortion_field.js'
import {BezierSurface} from '../../core/bezier_surface.js'
import {ContourVisibility} from '../../geo/contour_visibility.js'
import {BezierPath} from '../../core/bezier_path.js'

const DEFAULT_PAIRS = [
  'EPSG:3035>EPSG:3857', 'EPSG:3031>ground', 'EPSG:3857>EPSG:3035@source', 'EPSG:3031>EPSG:3857@source',
  'EPSG:3857>ground', 'EPSG:3035>EPSG:3857@source',
  // Extra: Peirce quincuncial (four cone points, folded edges), lon/lat plane.
  'EPSG:PEIRCE>ground', 'EPSG:PEIRCE>EPSG:3857', 'EPSG:3857>EPSG:PEIRCE@source', 'EPSG:3031>EPSG:4326@source',
]
const pairs = process.env.PAIRS ? process.env.PAIRS.split(',') : DEFAULT_PAIRS
const options = {...(process.env.TOL ? {tolerance: +process.env.TOL} : {}), ...(process.env.RES ? {resolution: +process.env.RES} : {})}
const POINTS = +(process.env.POINTS ?? 20000)
const fmt = (x, d = 4) => Number.isFinite(x) ? x.toFixed(d) : String(x)
const exp = x => Number.isFinite(x) ? x.toExponential(1) : String(x)

for (const pair of pairs) {
  const [t, s, coordinate = 'target'] = pair.split(/[>@]/)
  const field = new DistortionField(get(t), s === 'ground' ? 'ground' : get(s), {coordinate, definitions: PROJECTION_STRINGS, transforms: getTransform})
  const ext = field.extent, plane = coordinate === 'source' && s !== 'ground' ? s : t
  const toLonLat = getTransform(get(plane), get('EPSG:4326'))
  const where = p => {
    let g = null
    try { g = toLonLat(p, undefined, 2) } catch {}
    const n = [(p[0] - ext[0]) / (ext[2] - ext[0]), (p[1] - ext[1]) / (ext[3] - ext[1])]
    return `uv(${n.map(z => z.toFixed(4))}) lonlat(${g && g.every(Number.isFinite) ? g.map(z => z.toFixed(2)) : '-'})`
  }
  const atPlane = (u, v) => [ext[0] + u * (ext[2] - ext[0]), ext[1] + v * (ext[3] - ext[1])]
  console.log(`\n=== ${pair} (plane ${plane}, extent ${ext.map(z => z.toPrecision(6))}, periodicX ${field.periodicX}) ${JSON.stringify(options)}`)

  const pathErrors = atlas => {
    const e = atlas.data.extent; let max = 0, over01 = 0, over005 = 0, worst = null
    for (const p of atlas.data.paths) {
      const level = p.step / atlas.data.steps; let pm = 0, pw = null
      for (const [x, y] of new BezierPath(p.points).samples(8)) {
        const q = [e[0] + (field.periodicX ? x - Math.floor(x) : x) * (e[2] - e[0]), e[1] + y * (e[3] - e[1])]
        const v = field.at(q)
        if (v !== null && Math.abs(v - level) > pm) { pm = Math.abs(v - level); pw = q }
      }
      if (pm > max) { max = pm; worst = `level ${level} at ${where(pw)}` }
      if (pm > .01) over01++; if (pm > .005) over005++
    }
    return {max, over005, over01, worst}
  }
  const perLevel = atlas => { const m = new Map(); for (const p of atlas.data.paths) m.set(p.step, (m.get(p.step) || 0) + 1); return m }

  let direct = null
  if (!process.env.SKIP_ATLAS) {
    const t0 = performance.now()
    for await (direct of ContourAtlas.fromField(field, {steps: 4}));
    const ms = performance.now() - t0, pe = pathErrors(direct)
    console.log(`atlas: ${ms.toFixed(0)} ms, ${direct.stats.samples} evaluations, ${direct.data.paths.length} paths; field error max ${fmt(pe.max)} (${pe.worst}), over .005: ${pe.over005}, over .01: ${pe.over01}`)
  }

  const t0 = performance.now()
  const surface = BezierSurface.fromField(field, {...options, metric: ContourVisibility.metric(field)})
  const ms = performance.now() - t0, st = surface.stats
  console.log(`surface: ${ms.toFixed(0)} ms, ${st.evaluations} evaluations ${JSON.stringify(st.byKind)}, noise ${exp(st.noise)}, stepRatio ${exp(st.stepRatio)}${st.noiseLimited ? ' NOISE LIMITED' : ''}, unresolved ${st.unresolved} (noise-limited ${st.noisy}, area ${exp(st.noisyArea)} of ${exp(st.unresolvedArea)} units²)${st.noisyRing ? `, ring re-decisions ${st.noisyRing}` : ""}, cuts ${st.cuts}, patches ${st.patches}, passes ${st.passes}, maxDepth ${st.maxDepth}, vertices ${st.vertices}, nodes ${st.nodes}, ${surface.dataByteLength} data bytes (${(surface.dataByteLength / st.patches).toFixed(1)} per patch; ${surface.byteLength} held)`)

  // Error at random points (fixed seed).
  let seed = 1
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  const errors = [], lost = [], spurious = [], bad = []
  for (let i = 0; i < POINTS; i++) {
    const u = random(), v = random(), p = atPlane(u, v), truth = field.at(p), value = surface.atNormalized(u, v)
    if (truth === null) { if (value !== null) spurious.push([p, value]); continue }
    if (value === null) { lost.push([p, truth]); continue }
    const error = Math.abs(value - truth)
    errors.push(error)
    if (error > surface.tolerance) bad.push([error, p, truth])
  }
  errors.sort((a, b) => a - b)
  const q = f => exp(errors[Math.min(errors.length - 1, Math.floor(f * errors.length))])
  console.log(`points: ${errors.length} compared, max ${q(1)}, 99.9% ${q(.999)}, median ${q(.5)}; over ${surface.tolerance}: ${bad.length}; lost ${lost.length}; spurious ${spurious.length}`)
  bad.sort((a, b) => b[0] - a[0])
  for (const [error, p, truth] of bad.slice(0, 4)) console.log(`  over: ${exp(error)} (field ${fmt(truth, 3)}) at ${where(p)}`)
  const spread = list => list.filter((_, i) => i % Math.max(1, Math.floor(list.length / 4)) === 0).slice(0, 4)
  for (const [p, truth] of spread(lost)) console.log(`  lost: field ${fmt(truth, 3)} at ${where(p)}`)
  for (const [p, value] of spread(spurious)) console.log(`  spurious: surface ${fmt(value, 3)} at ${where(p)}`)

  if (!process.env.SKIP_RECOVER) {
    const t1 = performance.now()
    let recovered
    for await (recovered of ContourAtlas.fromField(surface, {steps: 4}));
    const pe = pathErrors(recovered)
    console.log(`recovered: ${(performance.now() - t1).toFixed(0)} ms (lookups ${recovered.stats.samples}), ${recovered.data.paths.length} paths; field error max ${fmt(pe.max)} (${pe.worst}), over .005: ${pe.over005}, over .01: ${pe.over01}`)
    if (direct) {
      const a = perLevel(direct), b = perLevel(recovered), diff = []
      for (const step of new Set([...a.keys(), ...b.keys()])) if ((a.get(step) || 0) !== (b.get(step) || 0)) diff.push([step / 4, `${step / 4}:${a.get(step) || 0}→${b.get(step) || 0}`])
      console.log('levels whose path counts differ (atlas → recovered):', diff.sort((x, y) => x[0] - y[0]).map(x => x[1]).join(' ') || 'none')
    }
  }
}
