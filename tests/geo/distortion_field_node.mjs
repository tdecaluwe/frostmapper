// Run with --experimental-loader ./tests/node-real-ol-loader.mjs.
// DistortionField against plain central differences of the transforms
// (wherever those are stable), ground against the target-plane stencil, the
// equal-area LAEA at ground scale 0, and its data: AbstractField.revive
// rebuilds the same field, and AbstractField itself cannot be constructed.
import assert from 'node:assert/strict'
import {PROJECTION_STRINGS} from '../../src/map/projections/index.js'
import {get, getTransform} from 'ol/proj.js'
import {AbstractField} from '../../core/abstract_field.js'
import {DistortionField} from '../../geo/distortion_field.js'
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
console.log(report.join('\n'))
console.log('DistortionField agrees with plain differences and ground stencils; its data rebuilds the same field')
