// Spot checks against the true field: |s − f| ≤ τ wherever both are defined (random points, leaf corners, edge points
// and centroids), s null only where expected (a jump's band, outside the domain), and s continuous across every leaf
// edge (C⁰, to rounding) where it is defined.
import assert from 'node:assert/strict'
import {TriangularSpline} from '../../spline/index.js'
import {steep, noise, jump, discCurves, discPolygon, discInside} from './fields.mjs'

let seed = 5
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
// points: random, and per leaf its corners, 3 points on each edge and the centroid
function points(s, n) {
  const E = s.extent, P = [], tv = s.tv
  for (let i = 0; i < n; i++) P.push([E[0] + random() * (E[2] - E[0]), E[1] + random() * (E[3] - E[1])])
  for (let o = 0; o < tv.length; o += 6) {
    for (let e = 0; e < 3; e++) { const a = 2 * e, b = 2 * ((e + 1) % 3); for (const t of [0, .25, .5, .75]) P.push([tv[o + a] + t * (tv[o + b] - tv[o + a]), tv[o + a + 1] + t * (tv[o + b + 1] - tv[o + a + 1])]) }
    P.push([(tv[o] + tv[o + 2] + tv[o + 4]) / 3, (tv[o + 1] + tv[o + 3] + tv[o + 5]) / 3])
  }
  return P.filter(([x, y]) => x >= E[0] && x <= E[2] && y >= E[1] && y <= E[3])
}
// the patch of leaf lt at p (the leaf's own triangle, or its piece holding p)
function patch(s, lt, [x, y]) {
  const i0 = s.leaf[lt]; if (i0 < 0) return null
  let best = null, bm = -Infinity
  for (let i = i0; i < i0 + Math.max(1, s.npc[lt]); i++) {
    const A = s.aff, o = 6 * i, l1 = A[o] + A[o + 1] * x + A[o + 2] * y, l2 = A[o + 3] + A[o + 4] * x + A[o + 5] * y, l0 = 1 - l1 - l2, m = Math.min(l0, l1, l2)
    if (m > bm) { bm = m; const c = s.ct.subarray(10 * i, 10 * i + 10)
      best = l0 ** 3 * c[0] + 3 * l0 * l0 * (l1 * c[1] + l2 * c[2]) + 3 * l0 * (l1 * l1 * c[3] + 2 * l1 * l2 * c[4] + l2 * l2 * c[5]) + l1 ** 3 * c[6] + 3 * l1 * l1 * l2 * c[7] + 3 * l1 * l2 * l2 * c[8] + l2 ** 3 * c[9] }
  }
  return best
}
function audit(name, s, truth, {nullOk}) {
  const tau = s.tolerance
  let n = 0, max = 0
  for (const p of points(s, 20000)) {
    const v = s.at(p), f = truth(p)
    if (v === null) { if (f !== null) assert.ok(nullOk(p), `${name}: null at ${p} where f = ${f}`); continue }
    if (f === null) continue // the domain's band (its polyline within allow of the boundary): s extrapolates
    n++; max = Math.max(max, Math.abs(v - f))
  }
  assert.ok(n > 1000 && max <= tau, `${name}: max |s − f| = ${max} over ${n} points`)
  // C⁰: both leaves of every interior edge, at 5 points of it, where s is defined
  const tv = s.tv, scale = s.ct.reduce((m, v) => Math.max(m, Math.abs(v)), 1)
  let c0 = 0
  for (let k = 0; k < s.id.length; k++) for (let e = 0; e < 3; e++) {
    const m = s.nb[3 * k + e]; if (m < k) continue
    const a = 2 * e, b = 2 * ((e + 1) % 3)
    for (const t of [0, .25, .5, .75, 1]) {
      const p = [tv[6 * k + a] + t * (tv[6 * k + b] - tv[6 * k + a]), tv[6 * k + a + 1] + t * (tv[6 * k + b + 1] - tv[6 * k + a + 1])]
      if (s.at(p) === null || !s.certified(p)) continue
      const u = patch(s, s.id[k], p), w = patch(s, s.id[m], p)
      if (u !== null && w !== null) c0 = Math.max(c0, Math.abs(u - w))
    }
  }
  assert.ok(c0 <= 1e-12 * scale, `${name}: C⁰ gap ${c0}`)
}

for (const [name, field] of [['steep', steep], ['noise', noise]]) audit(name, TriangularSpline.build(field), field.at, {nullOk: () => false})
{ // the jump: null only near the curve
  const s = TriangularSpline.build(jump)
  audit('jump', s, jump.at, {nullOk: ([x, y]) => Math.abs(y - jump.g(x)) < .02})
}
// the disc domains: null outside (a curve's polyline band aside), values within τ inside
for (const [name, field, inside] of [['disc curves', discCurves, discCurves.inDisc], ['disc polygon', discPolygon, discPolygon.inPoly], ['disc inside', discInside, discInside.inDisc]]) {
  const s = TriangularSpline.build(field)
  assert.equal(s.stats.unresolved, 0, name)
  audit(name, s, p => inside(p) ? field.at(p) : null, {nullOk: () => false})
  const band = 4 * Math.max(...s.extent) / 4096 / 4
  for (let i = 0; i < 20000; i++) { const p = [random(), random()]; if (s.at(p) !== null && !inside(p)) assert.ok(Math.abs(Math.hypot(p[0] - .5, p[1] - .5) - .4) < band, `${name}: a value at ${p}, outside the domain`) }
}
console.log('spline soundness: ok')
