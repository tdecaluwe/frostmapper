// Run with --experimental-loader ./tests/node-real-ol-loader.mjs.
// TriangularSpline on DistortionFields through the adapter (geo/distortion_spline_field.js, docs/distortion-spline.md):
//   - the Triptychial tear (target coordinates, source EPSG:3857): its golden mesh, certificates and check(), within τ
//     of the field, and its domain (from the field's boundary curves) carried in the data;
//   - the Triptychial in source coordinates: clipped by the field's domain parts, a predicate fromData needs again;
//   - the app's other target planes: south polar stereographic (a domain with a hole about the pole and an outer
//     boundary far outside the extent) and LAEA Europe (its extent inside the Mercator domain: no boundary bound is
//     proved for that pair, none needed). Both have a proved K (the 2-D latitude planes, f = h(t(x, y))): every leaf
//     certified, none measured, their golden meshes, check() ok, and every random point within its leaf's bound.
import assert from 'node:assert/strict'
import {get, getTransform} from 'ol/proj.js'
import {PROJECTION_STRINGS} from '../../src/map/projections/worker-index.js'
import {DistortionField} from '../../geo/distortion_field.js'
import {distortionSplineField, DISTORTION_EVAL_ERROR} from '../../geo/distortion_spline_field.js'
import {TriangularSpline} from '../../spline/index.js'

let seed = 3
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
const field = (target, coordinate = 'target') => new DistortionField(get(target), get('EPSG:3857'), {coordinate, definitions: PROJECTION_STRINGS, transforms: getTransform})
const sub = (E, [a, b, c, d]) => [E[0] + a * (E[2] - E[0]), E[1] + b * (E[3] - E[1]), E[0] + c * (E[2] - E[0]), E[1] + d * (E[3] - E[1])]
const tripHash = tv => { let h = 0; for (let i = 0; i < tv.length; i += 2) h = (Math.imul(h, 31) + Math.round(tv[i] * 1e3) + Math.round(tv[i + 1] * 7e3)) | 0; return h }
// |s − f| ≤ τ at random points where both are defined; s null only where f is; a value where f is null only within
// the domain polyline's band (some value 2·allow away)
function audit(name, s, f, E, n = 5000) {
  const allow = Math.max(E[2] - E[0], E[3] - E[1]) / 4096 / 4
  let k = 0
  for (let i = 0; i < n; i++) {
    const p = [E[0] + random() * (E[2] - E[0]), E[1] + random() * (E[3] - E[1])], v = s.at(p), g = f(p)
    if (v === null) { assert.equal(g, null, `${name}: null at ${p} where f = ${g}`); continue }
    if (g === null) {
      assert.ok([0, 1, 2, 3, 4, 5, 6, 7].some(j => f([p[0] + 2 * allow * Math.cos(j * Math.PI / 4), p[1] + 2 * allow * Math.sin(j * Math.PI / 4)]) !== null), `${name}: a value at ${p}, far outside the domain`)
      continue }
    k++; assert.ok(Math.abs(v - g) <= s.tolerance, `${name}: |s − f| = ${Math.abs(v - g)} at ${p}`)
  }
  assert.ok(k > n / 5, `${name}: ${k} points compared`)
}

{ // Triptychial tear, target coordinates
  const F = field('FROST:TRIPTYCHIAL'), tear = sub(F.extent, [.52, .53, .64, .77]), f = distortionSplineField(F)
  assert.ok(f.domain.curves && f.K4Box, 'curves and a K model')
  const s = TriangularSpline.build(f, {tolerance: .003, extent: tear, certificates: true})
  assert.deepEqual({hash: tripHash(s.tv), evaluations: s.stats.evaluations, leaves: s.stats.leaves}, {hash: 986645007, evaluations: 3795, leaves: 352}, 'trip tear golden')
  assert.equal(s.stats.unresolved, 0)
  const r = s.check()
  assert.ok(r.ok && r.failures.length === 0, JSON.stringify(r.failures.slice(0, 2)))
  audit('trip tear', s, p => F.at(p), tear)
  const data = s.toData()
  assert.equal(data.clip.kind, 'domain')
  const copy = TriangularSpline.fromData(structuredClone(data))
  for (let i = 0; i < 5000; i++) { const p = [tear[0] + random() * (tear[2] - tear[0]), tear[1] + random() * (tear[3] - tear[1])]; assert.equal(copy.at(p), s.at(p)) }
}
{ // source coordinates: the domain as a predicate, so fromData needs it again
  const F = field('FROST:TRIPTYCHIAL', 'source'), E = sub(F.extent, [.3, .3, .5, .5]), f = distortionSplineField(F)
  assert.equal(typeof f.domain.inside, 'function')
  const s = TriangularSpline.build(f, {extent: E}), data = s.toData()
  assert.equal(data.clip.kind, 'inside')
  assert.throws(() => TriangularSpline.fromData(structuredClone(data)), /pass \{inside\}/)
  const copy = TriangularSpline.fromData(structuredClone(data), {inside: distortionSplineField(F).domain.inside})
  for (let i = 0; i < 5000; i++) { const p = [E[0] + random() * (E[2] - E[0]), E[1] + random() * (E[3] - E[1])]; assert.equal(copy.at(p), s.at(p)) }
  audit('trip source', s, p => F.at(p), E)
}
for (const [code, clip, golden] of [['EPSG:3031', 'domain', {hash: 893630779, evaluations: 18719, leaves: 3692}], ['EPSG:3035', null, {hash: -1302744127, evaluations: 2288, leaves: 461}]]) {
  const F = field(code), f = distortionSplineField(F)
  assert.equal(typeof f.K4Box, 'function', `${code}: a K model`)
  const s = TriangularSpline.build(f, {tolerance: .003, certificates: true})
  assert.deepEqual({hash: tripHash(s.tv), evaluations: s.stats.evaluations, leaves: s.stats.leaves}, golden, `${code} golden`)
  assert.equal(s.stats.unresolved, 0, code)
  assert.equal(s.stats.measuredLeaves, 0, `${code}: every leaf certified`)
  const r = s.check()
  assert.ok(r.ok && r.failures.length === 0, `${code}: ${JSON.stringify(r.failures.slice(0, 2))}`)
  assert.equal(s.toData().clip?.kind ?? null, clip, `${code}: clip`)
  audit(code, s, p => F.at(p), s.extent)
  // each certified leaf's own bound: |s − f| ≤ bound + δ at random points (δ: the error of f's samples)
  const bound = new Map(s.certificates.flatMap(e => e.pieces ? e.pieces.map(q => [q.P, q.bound, q.kind]) : [[e.P, e.bound, e.kind]]).filter(([, , k]) => k === 'splitCert' || k === 'delta').map(([P, b]) => [P, b]))
  const inside = (P, [x, y]) => { const o = (a, b) => (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]), d = [o(P[0], P[1]), o(P[1], P[2]), o(P[2], P[0])]; return d.every(v => v >= 0) || d.every(v => v <= 0) }
  const cells = [...bound], E = s.extent
  let n = 0
  for (let i = 0; i < 2000; i++) {
    const p = [E[0] + random() * (E[2] - E[0]), E[1] + random() * (E[3] - E[1])], v = s.at(p), g = F.at(p)
    if (v === null || g === null) continue
    const c = cells.find(([P]) => inside(P, p)); if (!c) continue
    n++; assert.ok(Math.abs(v - g) <= c[1] + DISTORTION_EVAL_ERROR, `${code}: |s − f| = ${Math.abs(v - g)} over the leaf's bound ${c[1]} at ${p}`)
  }
  assert.ok(n > 1000, `${code}: ${n} points in certified leaves`)
  if (code === 'EPSG:3031') assert.equal(s.at([0, 0]), null, 'the pole is outside the domain (|lat| > 85.05°)')
}
console.log('distortion spline field: ok')
