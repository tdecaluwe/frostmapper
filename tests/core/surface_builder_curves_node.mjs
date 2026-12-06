// Boundary curves the field supplies (field.boundary(), docs/bezier-surface.md
// §1, §3.14): a field defined on a disc, its circle supplied with a bend
// bound. The curve is certified (every chord within its bound of the circle,
// the bound within the allowance), the surface is null outside the disc and
// defined inside it but within the certified band, within the tolerance, and
// cheaper than the same field cut by the mesh. Without the bound the curve
// is used but uncertified; a curve whose given side the field contradicts is
// dropped; the side is found by probing when not given. The data is v4 and
// round-trips; v2 and v3 data still read.
import assert from 'node:assert/strict'
import {BezierSurface} from '../../core/bezier_surface.js'

const tolerance = .003, c = [.5, .47], r0 = .3
const smooth = ([x, y]) => Math.sin(3 * x) * Math.cos(2 * y) + x * y
const radius = ([x, y]) => Math.hypot(x - c[0], y - c[1])
const at = p => radius(p) <= r0 ? smooth(p) : null
const circle = t => [c[0] + r0 * Math.cos(2 * Math.PI * t), c[1] + r0 * Math.sin(2 * Math.PI * t)]
// |p''| = r0·(2π)² everywhere on the circle.
const bend = () => r0 * (2 * Math.PI) ** 2
const field = (curve = {}) => ({extent: [0, 0, 1, 1], periodicX: false, at, boundary: () => [{at: circle, t0: 0, t1: 1, closed: true, inside: 1, bend, ...curve}]})

let seed = 7
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647

const check = (surface, band) => {
  const N = surface.N
  let max = 0, lost = 0
  for (let i = 0; i < 20000; i++) {
    const p = [random(), random()], v = surface.at(p), d = (radius(p) - r0) * N
    if (d > band) assert.equal(v, null, `null outside the disc: ${p}`)
    if (v === null) { assert.ok(d >= -band - 1, `defined inside the disc beyond the band: ${p} (${d} grid units)`); lost++; continue }
    if (d <= 0) max = Math.max(max, Math.abs(v - smooth(p)))
  }
  assert.ok(max <= tolerance, `error ${max}`)
  return lost
}

// Certified: every vertex on the circle, every chord's sagitta within the
// band (the largest certified bound, itself within the allowance: a quarter
// of the plain metric's unit).
const surface = BezierSurface.fromField(field(), {tolerance}), s = surface.stats, C = surface.curves, N = surface.N
assert.equal(s.curves.certified, 1)
assert.equal(s.curves.uncertified, 0)
assert.ok(s.curves.band > 0 && s.curves.band <= surface.N / 4 / 1024, `band ${s.curves.band}`)
assert.ok(s.curveLeaves > 0 && s.curveLeavesUncertified === 0)
assert.ok(s.curveCuts > 0)
for (let i = 0; i + 1 < C.length / 2; i++) {
  const ax = C[2 * i], ay = C[2 * i + 1], bx = C[2 * i + 2], by = C[2 * i + 3]
  if (!Number.isFinite(ax) || !Number.isFinite(bx)) continue
  // Each vertex on the circle; the arc's sagitta over the chord within the band.
  assert.ok(Math.abs(Math.hypot(ax / N - c[0], ay / N - c[1]) - r0) * N < 1e-3)
  const half = Math.hypot(bx - ax, by - ay) / 2, R = r0 * N
  assert.ok(R - Math.sqrt(R * R - half * half) <= s.curves.band * (1 + 1e-9), `chord ${i}`)
}
check(surface, s.curves.band)
// The same field with its boundary cut by the mesh costs more.
const cut = BezierSurface.fromField({extent: [0, 0, 1, 1], at}, {tolerance})
assert.ok(s.evaluations < cut.stats.evaluations, `evaluations ${s.evaluations} with the curve, ${cut.stats.evaluations} without`)

// No bound: sampled by its midpoints, uncertified (and so are its leaves).
const loose = BezierSurface.fromField(field({bend: undefined}), {tolerance})
assert.equal(loose.stats.curves.uncertified, 1)
assert.ok(loose.stats.curveLeavesUncertified > 0 && loose.stats.curveLeavesUncertified === loose.stats.curveLeaves)
check(loose, 2 * s.curves.band)

// Side probes: a side the field contradicts drops the curve; none given, found.
const wrong = BezierSurface.fromField(field({inside: -1}), {tolerance})
assert.equal(wrong.stats.curves.rejected, 1)
assert.equal(wrong.curves, undefined)
const probed = BezierSurface.fromField(field({inside: undefined}), {tolerance})
assert.equal(probed.stats.curves.certified, 1)
for (let i = 0; i < 2000; i++) { const p = [random(), random()]; assert.equal(probed.at(p), surface.at(p)) }

// v4: the curves and the leaves they clip round-trip.
const data = surface.toData()
assert.equal(data.version, 4)
assert.ok(data.curves instanceof Float64Array && data.curveLeaves instanceof Uint8Array)
const copy = BezierSurface.fromData(structuredClone(data))
for (let i = 0; i < 5000; i++) { const p = [random(), random()]; assert.equal(copy.at(p), surface.at(p)) }
// A field without curves writes none; its data reads as v2 and v3 too.
const plain = cut.toData()
assert.equal(plain.curves, undefined)
for (const version of [2, 3, 4]) {
  const old = BezierSurface.fromData({...structuredClone(plain), version})
  for (let i = 0; i < 2000; i++) { const p = [random(), random()]; assert.equal(old.at(p), cut.at(p)) }
}
// Corners: a certified march ends a chord at each break, so a bend bound
// that holds on each side only (here 0 on each edge of a square, none across
// a corner) certifies the curve, with the corners as vertices. (Before, the
// march stepped across a corner and, refused there, gave up.)
{
  const q = [.2, .8], square = t => { const k = Math.min(3, Math.floor(t)), u = t - k; return k === 0 ? [q[0] + u * .6, q[0]] : k === 1 ? [q[1], q[0] + u * .6] : k === 2 ? [q[1] - u * .6, q[1]] : [q[0], q[1] - u * .6] }
  const inSquare = ([x, y]) => x >= q[0] && x <= q[1] && y >= q[0] && y <= q[1]
  const polygon = BezierSurface.fromField({extent: [0, 0, 1, 1], periodicX: false, at: p => inSquare(p) ? smooth(p) : null,
    boundary: () => [{at: square, t0: 0, t1: 4, closed: true, inside: 1, breaks: [1, 2, 3], bend: (ta, tb) => Math.floor(ta) === Math.ceil(tb) - 1 ? 0 : Infinity}]}, {tolerance})
  assert.equal(polygon.stats.curves.certified, 1)
  assert.equal(polygon.stats.curves.uncertified, 0)
  const V = []
  for (let i = 0; i < polygon.curves.length; i += 2) if (Number.isFinite(polygon.curves[i])) V.push([polygon.curves[i] / polygon.N, polygon.curves[i + 1] / polygon.N])
  for (const corner of [[.2, .2], [.8, .2], [.8, .8], [.2, .8]]) assert.ok(V.some(v => Math.hypot(v[0] - corner[0], v[1] - corner[1]) < 1e-12), `corner ${corner} is a vertex`)
  for (let i = 0; i < 5000; i++) {
    const p = [random(), random()], v = polygon.at(p), d = Math.max(Math.abs(p[0] - .5), Math.abs(p[1] - .5)) - .3
    if (Math.abs(d) * polygon.N > 1) assert.equal(v === null, d > 0, `side at ${p}`)
    if (v !== null && d <= 0) assert.ok(Math.abs(v - smooth(p)) <= tolerance)
  }
}
console.log(`Supplied curves: ${s.evaluations} evaluations and ${s.curves.curveEvaluations} curve points (cut by the mesh: ${cut.stats.evaluations}); band ${s.curves.band.toFixed(3)} grid units; ${s.curveLeaves} curve leaves`)
