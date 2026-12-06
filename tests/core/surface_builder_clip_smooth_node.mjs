// Clipped leaves under the smoothness given (docs/bezier-surface.md §3.13,
// §3.14, §5.9): a field on a disc, its circle supplied, with a narrow bump
// next to the circle (inside the disc, 2.7 tolerances high, 1/400 of the
// extent wide) and its K given honestly (the bump's 5th derivatives over each
// box). The curve leaves near it are clipped: without their certificate
// under K they are accepted on prediction and miss it; with it, every
// accepted leaf is certified and the bump is found. Without K nothing
// changes.
import assert from 'node:assert/strict'
import {BezierSurface} from '../../core/bezier_surface.js'
import {SurfaceBuilder} from '../../core/surface_builder.js'

const tolerance = .003, c = [.5, .47], r0 = .3
const A = .008, s = .0025, b = [.77, .5]
const smooth = ([x, y]) => Math.sin(3 * x) * Math.cos(2 * y) + x * y
const f = p => smooth(p) + A * Math.exp(-((p[0] - b[0]) ** 2 + (p[1] - b[1]) ** 2) / (2 * s * s))
const radius = ([x, y]) => Math.hypot(x - c[0], y - c[1])
const circle = t => [c[0] + r0 * Math.cos(2 * Math.PI * t), c[1] + r0 * Math.sin(2 * Math.PI * t)]
const field = {extent: [0, 0, 1, 1], periodicX: false, at: p => radius(p) <= r0 ? f(p) : null,
  boundary: () => [{at: circle, t0: 0, t1: 1, closed: true, inside: 1, bend: () => r0 * (2 * Math.PI) ** 2}]}
// K over a box: the smooth part's (3⁵) plus the bump's, A/s⁵ times the
// largest product of Hermite functions |He_i(t)·e^(−t²/2)| over the box's
// range in t = (x − b)/s per axis (i + j = 5; sampled finely, 5% added).
const He = [t => 1, t => t, t => t * t - 1, t => t ** 3 - 3 * t, t => t ** 4 - 6 * t * t + 3, t => t ** 5 - 10 * t ** 3 + 15 * t]
const sup = (n, lo, hi) => {
  let m = lo <= 0 && hi >= 0 ? Math.abs(He[n](0)) : 0
  for (let k = 0; k <= 400; k++) { const t = lo + (hi - lo) * k / 400; m = Math.max(m, Math.abs(He[n](t)) * Math.exp(-t * t / 2)) }
  return 1.05 * m
}
const smoothness = ([x0, y0, x1, y1]) => {
  let k = 0
  for (let i = 0; i <= 5; i++) k = Math.max(k, sup(i, (x0 - b[0]) / s, (x1 - b[0]) / s) * sup(5 - i, (y0 - b[1]) / s, (y1 - b[1]) / s))
  return 243 + A / s ** 5 * k
}

let seed = 11
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
// The largest error around the bump (within 4 widths) and anywhere.
const errors = surface => {
  let near = 0, all = 0
  for (let i = 0; i < 40000; i++) {
    const p = i % 2 ? [b[0] + (random() - .5) * 8 * s, b[1] + (random() - .5) * 8 * s] : [random(), random()]
    const v = surface.at(p)
    if (v === null || radius(p) > r0) continue
    const e = Math.abs(v - f(p))
    if (i % 2) near = Math.max(near, e)
    all = Math.max(all, e)
  }
  return {near, all}
}

const build = (clip, options) => {
  SurfaceBuilder.CLIP_SMOOTH = clip
  try { return BezierSurface.fromField(field, {tolerance, ...options}) } finally { SurfaceBuilder.CLIP_SMOOTH = true }
}

// Under K: every accepted leaf certified, the clipped ones on their
// remainder-carrying bound; the bump found.
const certified = build(true, {smoothness}), cs = certified.stats
assert.ok(cs.curveLeaves > 0 && cs.clipCertified > 0, `clipped leaves certified: ${cs.clipCertified}`)
assert.equal(cs.clipUncertified, 0)
assert.equal(cs.certified, cs.accepted, `${cs.certified} of ${cs.accepted} accepted leaves certified`)
const ce = errors(certified)
assert.ok(ce.all <= tolerance, `error ${ce.all} with the clipped leaves certified`)

// The same with clipped leaves decided as without K: they are not certified,
// and the bump next to the circle is missed.
const plain = build(false, {smoothness}), ps = plain.stats
assert.ok(ps.certified < ps.accepted)
const pe = errors(plain)
assert.ok(pe.near > tolerance, `the bump is missed without the clipped certificate (error ${pe.near})`)

// Without K the clipped path is as before: the same evaluations and values,
// and no certificate counted.
const a = build(true, {}), z = build(false, {})
assert.equal(a.stats.evaluations, z.stats.evaluations)
assert.equal(a.stats.certified, undefined)
for (let i = 0; i < 5000; i++) { const p = [random(), random()]; assert.equal(a.at(p), z.at(p)) }
assert.ok(errors(a).near > tolerance)

console.log(`surface_builder_clip_smooth: ok (${cs.evaluations} evaluations certified, ${ps.evaluations} without the clipped certificate, ${a.stats.evaluations} without K; ${cs.clipCertified} clipped leaves certified; error ${ce.all.toFixed(5)}, missed bump ${pe.near.toFixed(5)})`)
