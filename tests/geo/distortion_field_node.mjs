// Run with --experimental-loader ./tests/node-real-ol-loader.mjs.
// DistortionField against plain central differences of the transforms
// (wherever those are stable), ground against the target-plane stencil, the
// equal-area LAEA at ground scale 0, and its data: AbstractField.revive
// rebuilds the same field, and AbstractField itself cannot be constructed;
// unknown coordinate names are refused.
import assert from 'node:assert/strict'
import {PROJECTION_STRINGS} from '../../src/map/projections/index.js'
import {get, getTransform} from 'ol/proj.js'
import {AbstractField} from '../../core/abstract_field.js'
import {DistortionField} from '../../geo/distortion_field.js'
import {DistortionSmoothness} from '../../geo/distortion_smoothness.js'
import {DualPlaneContours} from '../../geo/dual_plane_contours.js'
import {SplitAddressContourBuilder} from '../../geo/split_address_contours.js'
import {Wgs84} from '../../geo/wgs84.js'
import {get as projection} from '../../src/map/projections/worker-index.js'

const views = ['EPSG:3857', 'EPSG:3031', 'EPSG:3035', 'FROST:TRIPTYCHIAL'], sources = ['EPSG:3857', 'EPSG:3031', 'EPSG:3035']
let seed = 1
const random = () => (seed = seed * 16807 % 2147483647) / 2147483647
const point = e => [e[0] + random() * (e[2] - e[0]), e[1] + random() * (e[3] - e[1])]
const box = e => Math.max(e[2] - e[0], e[3] - e[1])
const worldWidth = p => { const e = p.getExtent(); return p.canWrapX() ? e[2] - e[0] : 0 }
// ½·log2 |det| of `map` at p by central differences of step h (x unwrapped).
const central = (map, p, h, width) => {
  const c = map(p), d = [[h, 0], [-h, 0], [0, h], [0, -h]].map(([dx, dy]) => map([p[0] + dx, p[1] + dy]))
  if (![c, ...d].every(q => q?.every(Number.isFinite))) return null
  if (width) for (const q of d) q[0] -= Math.round((q[0] - c[0]) / width) * width
  const det = Math.abs((d[0][0] - d[1][0]) * (d[2][1] - d[3][1]) - (d[0][1] - d[1][1]) * (d[2][0] - d[3][0])) / (4 * h * h)
  return det > 0 && Number.isFinite(det) ? Math.log2(det) / 2 : null
}

const report = []
let compared = 0
for (const t of views) for (const s of sources) {
  if (t === s) continue
  const T = get(t), S = get(s)
  for (const coordinate of ['source', 'target']) {
    const field = new DistortionField(T, S, {coordinate, transforms: getTransform}), plane = coordinate === 'source' ? S : T, e = plane.getExtent()
    const to = getTransform(plane, coordinate === 'source' ? T : S), other = coordinate === 'source' ? T : S, sign = coordinate === 'source' ? -1 : 1
    let both = 0, agree = 0, max = 0
    for (let i = 0; i < 1500; i++) {
      const p = point(e), a = field.at(p), b = central(q => to(q, undefined, 2), p, 1e-5 * box(e), worldWidth(other))
      if (a === null || b === null) continue
      both++
      const difference = Math.abs(a - sign * b)
      if (difference < 1e-3) agree++
      else max = Math.max(max, difference)
    }
    // Plain differences straddle folds, cuts and singular points; elsewhere
    // the two agree. (Some pairs barely overlap: Europe is not in the
    // Antarctic view.)
    assert.ok(agree >= .97 * both, `${t}←${s} ${coordinate}: ${agree} of ${both} agree`)
    compared += both
    report.push(`${t}←${s} ${coordinate}: ${agree}/${both} agree`)
  }
}
assert.ok(compared > 10000, `${compared} points compared`)
for (const t of views) {
  const T = get(t), e = T.getExtent(), ground = new DistortionField(T, DistortionField.GROUND, {transforms: getTransform}), lonLat = getTransform(T, 'EPSG:4326')
  let n = 0, max = 0
  for (let i = 0; i < 1500; i++) {
    const p = point(e), v = ground.at(p)
    if (v === null) continue
    const plane = DistortionField.areaScale(p, {map: q => { const g = lonLat(q, undefined, 2); return g.every(Number.isFinite) && Math.abs(g[1]) <= 90 ? Wgs84.ecef(g) : null }, step: 2.5e-6 * box(e)})
    if (plane === null) continue
    n++; max = Math.max(max, Math.abs(v - plane))
    if (t === 'EPSG:3035') assert.ok(Math.abs(v) < 1e-6, 'LAEA is equal-area: ground scale 0')
  }
  assert.ok(n > 500 && max < 1e-3, `${t} ground: ${n} points, max difference ${max}`)
  report.push(`${t}←ground ${n} ${max.toExponential(1)}`)
}

// Its data rebuilds the same field from a context's projections.
const context = {projection: get, transforms: getTransform, definitions: PROJECTION_STRINGS}
for (const [t, s, coordinate] of [['FROST:TRIPTYCHIAL', 'EPSG:3857', 'target'], ['EPSG:3857', 'EPSG:3035', 'source'], ['EPSG:3031', DistortionField.GROUND, 'source']]) {
  const field = new DistortionField(get(t), s === DistortionField.GROUND ? s : get(s), {coordinate, transforms: getTransform, definitions: PROJECTION_STRINGS})
  const data = field.toData(), copy = await AbstractField.revive(structuredClone(data), context)
  assert.ok(copy instanceof DistortionField)
  assert.deepEqual(copy.toData(), data)
  assert.deepEqual([copy.extent, copy.periodicX, copy.plane], [field.extent, field.periodicX, field.plane])
  for (let i = 0; i < 200; i++) { const p = point(field.extent); assert.equal(copy.at(p), field.at(p)) }
}
// Ground fields are always in target coordinates.
assert.equal(new DistortionField(get('EPSG:3031'), DistortionField.GROUND, {coordinate: 'source', transforms: getTransform}).coordinate, 'target')
// Changed definitions are refused; so are projections without one.
const data = new DistortionField(get('EPSG:3035'), get('EPSG:3857'), {transforms: getTransform, definitions: PROJECTION_STRINGS}).toData()
assert.throws(() => DistortionField.fromData(data, {...context, definitions: {...PROJECTION_STRINGS, 'EPSG:3035': '+proj=other'}}), /definition changed/)
assert.throws(() => new DistortionField(get('EPSG:3035'), get('EPSG:3857'), {transforms: getTransform}).toData(), /Unsupported/)
assert.throws(() => new AbstractField(), /abstract/)
// Unknown coordinate names are refused (a name not 'source' would read as
// target), by the field, its smoothness, its data and the contour builders.
for (const coordinate of ['tear', 'Target', '', null, 1]) {
  const unknown = /Unknown coordinate/
  assert.throws(() => new DistortionField(get('FROST:TRIPTYCHIAL'), get('EPSG:3857'), {coordinate, transforms: getTransform, definitions: PROJECTION_STRINGS}), unknown)
  assert.throws(() => new DistortionField(get('EPSG:3031'), DistortionField.GROUND, {coordinate, transforms: getTransform}), unknown)
  assert.throws(() => DistortionField.fromData({...data, coordinate}, context), unknown)
  assert.throws(() => DistortionSmoothness.of({target: 'FROST:TRIPTYCHIAL', source: 'EPSG:3857', coordinate, definition: c => PROJECTION_STRINGS[c], extent: [0, 0, 1, 1], periodicX: false, stencil: null}), unknown)
  await assert.rejects(DualPlaneContours.build(get('FROST:TRIPTYCHIAL'), get('EPSG:3857'), {coordinate, transforms: getTransform, definitions: PROJECTION_STRINGS}), unknown)
  assert.throws(() => new SplitAddressContourBuilder(get('FROST:TRIPTYCHIAL'), get('EPSG:3857'), {coordinate, transforms: getTransform, definitions: PROJECTION_STRINGS}), unknown)
}
assert.deepEqual(DistortionField.COORDINATES, ['target', 'source'])
// Edge continuity: on its source plane's extent edge the field is the
// interior's limit (PEIRCE's folded edge, where the one-sided stencil was off
// by up to 0.17), away from its corners and cone points (edge midpoints) where
// it is noisy just inside too; a singular edge (the poles of a lon/lat plane)
// is left as it was: undefined on the line, a log singularity inside.
{
  const field = new DistortionField(projection('EPSG:3857'), projection('EPSG:PEIRCE'), {coordinate: 'source', transforms: getTransform}), e = field.extent
  const at = (u, v) => field.at([e[0] + u * (e[2] - e[0]), e[1] + v * (e[3] - e[1])])
  let n = 0, max = 0
  for (const P of [(w, d) => [d, w], (w, d) => [1 - d, w], (w, d) => [w, d], (w, d) => [w, 1 - d]]) for (let k = 0; k < 400; k++) {
    const w = .05 + .9 * (k + .5) / 400
    if (Math.abs(w - .5) < .02) continue
    const a = at(...P(w, 0)), b = at(...P(w, 2e-7)), c = at(...P(w, 1e-3))
    if (a === null || b === null || c === null) continue
    n++; max = Math.max(max, Math.abs(a - b))
  }
  assert.ok(n > 1400 && max < 1e-4, `PEIRCE edge continuity: ${n} points, max ${max}`)
  const polar = new DistortionField(get('EPSG:3031'), get('EPSG:4326'), {coordinate: 'source', transforms: getTransform})
  assert.equal(polar.at([10, -90]), null)
  const near = [-89.9999, -89.99999].map(lat => polar.at([10, lat]))
  assert.ok(near.every(Number.isFinite) && near[1] - near[0] > .5, `the pole's singularity kept: ${near}`)
}
// Source coordinates: the view's padded extent is the domain's known part
// (domainParts, unclipped; see SurfaceBuilder): at() is unclipped() where
// every constraint is ≤ 0, else null. Target coordinates have none.
for (const [t, s] of [['EPSG:3035', 'EPSG:3857'], ['EPSG:3031', 'EPSG:3857'], ['EPSG:3031', 'EPSG:3035']]) {
  const field = new DistortionField(get(t), get(s), {coordinate: 'source', transforms: getTransform})
  assert.equal(typeof field.domainParts, 'function')
  let outside = 0
  for (let i = 0; i < 3000; i++) {
    const p = point(field.extent), g = field.domainParts(p), u = field.unclipped(p)
    if (g === null) { assert.equal(field.at(p), null); continue }
    const clipped = g.some(x => x > 0)
    if (clipped) outside++
    assert.equal(field.at(p), clipped ? null : u, `${t}>${s}@source at ${p}`)
  }
  assert.ok(outside > 0, `${t}>${s}@source: some points beyond the view`)
  assert.equal(new DistortionField(get(t), get(s), {transforms: getTransform}).domainParts, undefined)
}
// Peirce's singular points: the inverse keeps its precision there (its
// latitude from sin φ = cos m·cos n), so locate() finds every point near
// them on its own sheet. At the parent commit the round trip was off by up
// to 4 K (the other sheet), and a quarter to a third of the points below
// read null (round trips 120 to 550 m off, or on the other sheet).
{
  const {horizontalForward, horizontalInverse, HORIZONTAL_HALF_HEIGHT: K} = await import('../../src/map/projections/peirce-horizontal.js')
  let worst = 0
  for (const [cx, cy] of [[-2, -1], [-2, 1], [0, -1], [0, 1], [2, -1], [2, 1]]) for (let k = 0; k < 500; k++) {
    const d = 10 ** (-1 - 7 * random()), x = (cx + (cx > 0 ? -1 : cx < 0 ? 1 : random() < .5 ? -1 : 1) * random() * d) * K, y = (cy - cy * random() * d) * K
    const [X, Y] = horizontalForward(...horizontalInverse(x, y))
    worst = Math.max(worst, Math.hypot(X - x, Y - y) / K)
  }
  assert.ok(worst < 5e-8, `Peirce inverse round trip near its singular points: ${worst} K`)
  for (const [t, s] of [['EPSG:PEIRCE', 'EPSG:3857'], ['EPSG:PEIRCE', DistortionField.GROUND], ['FROST:TRIPTYCHIAL', 'EPSG:3857']]) {
    const T = projection(t), field = new DistortionField(T, s === DistortionField.GROUND ? s : projection(s), {transforms: getTransform, definitions: PROJECTION_STRINGS})
    const e = T.getExtent(), W = e[2] - e[0], H = (e[3] - e[1]) / 2
    const corners = t === 'FROST:TRIPTYCHIAL' ? [[-H, -H], [-H, H], [H, -H], [H, H]] : [[e[0], e[1]], [e[0], e[3]], [e[2], e[1]], [e[2], e[3]], [0, e[1]], [0, e[3]]]
    // Within 10 m of a singular point (2e-7 of the width) the source point
    // lies within about 1e-6 m of the fold, nearer than a one-sided stencil
    // resolves (#fold): null there, as below any build's resolution.
    let n = 0, nulls = 0
    for (const [cx, cy] of corners) for (let k = 0; k < 1000; k++) {
      const d = 10 ** (-2 - 5 * random()) * W, p = [cx + (random() * 2 - 1) * d, cy + (random() * 2 - 1) * d]
      if (p[0] < e[0] || p[0] > e[2] || p[1] < e[1] || p[1] > e[3] || Math.hypot(p[0] - cx, p[1] - cy) < 10) continue
      n++
      if (field.at(p) === null) nulls++
    }
    assert.ok(n > 1500 && nulls === 0, `${t}>${s}: ${nulls} of ${n} points near the singular points read null`)
    // No crease where the source point crosses the fold: across x = 0, 1,765 m
    // above PEIRCE's (0, −K), the field's second differences at 5 m stay at
    // the smooth field's (the stencils across the fold, before, made 4e-3).
    if (t === 'EPSG:PEIRCE') {
      let worstBend = 0
      for (let x = -300; x <= 300; x += 5) {
        const f = dx => field.at([x + dx, e[1] + 1765])
        worstBend = Math.max(worstBend, Math.abs(f(-5) - 2 * f(0) + f(5)))
      }
      assert.ok(worstBend < 3e-5, `${t}>${s}: the field creases across the fold (${worstBend})`)
    }
  }
}
// Bend bounds (docs/proofs/curves/; bends.mjs, koebe.mjs and tears.mjs
// check them in full): which pairs get one, and each against the curve's
// chords. Triptychial's tears reach 45° S, not 60° S: its scroll is not a cut.
{
  const pairs = {'EPSG:PEIRCE>EPSG:3857': 2, 'FROST:TRIPTYCHIAL>EPSG:3857': 2, 'EPSG:3031>EPSG:3857': 2, 'EPSG:3857>EPSG:3031': 1, 'EPSG:3857>EPSG:3035': 1, 'EPSG:3035>EPSG:3857': 0, 'EPSG:PEIRCE>EPSG:3031': 0, 'FROST:TRIPTYCHIAL>EPSG:3031': 0}
  for (const [pair, bounded] of Object.entries(pairs)) {
    const [t, s] = pair.split('>'), T = projection(t), W = T.canWrapX() ? T.getExtent()[2] - T.getExtent()[0] : 0
    const curves = new DistortionField(T, projection(s), {transforms: getTransform, definitions: PROJECTION_STRINGS}).boundary()
    assert.equal(curves.filter(c => c.bend).length, bounded, `${pair}: curves with a bend bound`)
    for (const c of curves) if (c.bend) for (let i = 0; i < 64; i++) {
      const span = c.t1 - c.t0, ta = c.t0 + span * i / 64, tb = ta + span / 256, pa = c.at(ta), pb = c.at(tb), M = c.bend(ta, tb, pa, pb), m = c.at((ta + tb) / 2)
      // (Across a wrapped target's seam: relative to pa.)
      const near = x => W ? x - W * Math.round((x - pa[0]) / W) : x
      const dx = (pa[0] + near(pb[0])) / 2 - near(m[0])
      assert.ok(Math.hypot(dx, (pa[1] + pb[1]) / 2 - m[1]) <= M * (tb - ta) ** 2 / 8, `${pair}: chord at ${ta} within its bound`)
    }
  }
  // Without the definitions, no bound.
  assert.ok(new DistortionField(projection('EPSG:3031'), projection('EPSG:3857'), {transforms: getTransform}).boundary().every(c => !c.bend))
  // The south edge's disk reaches 45° S: R = Y(−45°) − y_e.
  const trip = new DistortionField(get('FROST:TRIPTYCHIAL'), get('EPSG:3857'), {transforms: getTransform, definitions: PROJECTION_STRINGS}).boundary()[0]
  const a = 6378137, R = a * (Math.PI - Math.asinh(1)), L = 2 * Math.PI * a, h = 1e-4, pa = trip.at(0), pb = trip.at(h)
  const r = L * h / R, f0 = Math.hypot(pb[0] - pa[0], pb[1] - pa[1]) * (1 + r) ** 2 / (L * h)
  assert.ok(Math.abs(trip.bend(0, h, pa, pb) / (L * L * f0 * (1 + r) / (1 - r) ** 3 * (4 + 2 * r) / (R * (1 - r * r))) - 1) < 1e-12, 'Triptychial south edge: R from 45° S')
}
// An ill-conditioned area (areaScale's fourth-order refinement): the
// spherical LAEA about (0, 0) in lon/lat radians, near its antipode, where it
// compresses radially and stretches around (condition 6e3 at 1°). It is
// equal-area: ½·log2 cos φ exactly. Second-order differences alone were off
// by 1.5e-3 at 1°, 6e-6 at 4°. A centre image given is the one used, and a
// conformal map, whose two directions' errors cancel in the area, keeps its
// second-order area (z ↦ 1/z, near its pole: 1/|z|⁴).
{
  const laea = ([l, p]) => { const k = Math.sqrt(2 / (1 + Math.cos(p) * Math.cos(l))); return [k * Math.cos(p) * Math.sin(l), k * Math.sin(p)] }
  const inverse = ([x, y]) => { const r2 = x * x + y * y; return [x / r2, -y / r2] }
  for (const [deg, limit] of [[1, 2e-5], [2, 3e-6], [4, 5e-7], [8, 5e-8]]) {
    let max = 0
    for (let i = 0; i < 64; i++) {
      const a = 2 * Math.PI * (i + .5) / 64, d = deg * Math.PI / 180, p = [Math.PI - d * Math.cos(a), d * Math.sin(a)]
      max = Math.max(max, Math.abs(DistortionField.areaScale(p, {map: laea, step: 1e-5}) - Math.log2(Math.cos(p[1])) / 2))
    }
    assert.ok(max < limit, `LAEA at ${deg}° from its antipode: off by ${max}`)
  }
  const p = [3.1, .02], c = laea(p)
  assert.equal(DistortionField.areaScale(p, {map: laea, step: 1e-5, center: c}), DistortionField.areaScale(p, {map: laea, step: 1e-5}))
  assert.equal(DistortionField.areaScale(p, {map: q => q === p ? null : laea(q), step: 1e-5, center: c}), DistortionField.areaScale(p, {map: laea, step: 1e-5}))
  for (let i = 0; i < 200; i++) {
    const a = 2 * Math.PI * random(), r = 10 ** (2 * random() - 3), q = [r * Math.cos(a), r * Math.sin(a)]
    assert.ok(Math.abs(DistortionField.areaScale(q, {map: inverse, step: 1e-5}) + 2 * Math.log2(r)) < 1e-7, `1/z at ${q}`)
  }
}
console.log(report.join('\n'))
console.log('DistortionField agrees with plain differences and ground stencils; its data rebuilds the same field')
