// The smoothness per partial (core/smoothness.js, docs/bezier-surface.md
// §3.13): [K50, K41, K32, K23, K14, K05], a number, or box → either | null.
// - Reading: six finite K_ab ≥ 0, else unknown; bound() their largest;
//   six alike a single K. A leaf mapped to the unit square (unit()): its
//   remainder max K_ab·W^a·H^b and those weights.
// - A front varying in x only, K given per partial (as six, or per box):
//   split in one axis into stretched leaves, every one certified, the error
//   within the tolerance, far fewer evaluations than under its single K;
//   the two forms build the same surface; stretched leaves accepted on
//   their fit bound (no run-time certificate); six alike build as the
//   number.
// - A hidden bump: a narrow Gaussian on that front, which the stretched
//   leaves' samples miss. With its K_ab in the bound, every leaf is still
//   certified and the bump is resolved; a bound leaving it out (all its y
//   partials 0, a false claim) misses it, so the certificate, not the
//   samples, found it.
import assert from 'node:assert/strict'
import {BezierSurface} from '../../core/bezier_surface.js'
import {Smoothness} from '../../core/smoothness.js'

// Reading.
{
  const e = [0, 0, 1, 1], N = 1 << 10
  const six = new Smoothness([1, 2, 3, 4, 5, 6], e, N, false)
  assert.equal(six.bound(0, 0, N, N), 6)
  // (Weights K_ab/K, rounded up to 30 significant bits: here by at most
  // 2⁻³⁰.)
  const {K, kappa} = six.partials(0, 0, N, N)
  assert.equal(K, 6)
  kappa.forEach((k, i) => assert.ok(k >= (i + 1) / 6 && k <= (i + 1) / 6 + 2 ** -30, `${kappa}`))
  for (const bad of [[1, 2, 3, 4, 5], [1, 2, 3, 4, 5, -1], [1, 2, 3, 4, 5, NaN], [1, 2, 3, 4, 5, Infinity], [1, 2, 3, null, 5, 6]]) {
    assert.equal(new Smoothness(bad, e, N, false).bound(0, 0, N, N), null, `${bad}`)
    assert.equal(new Smoothness(() => bad, e, N, false).partials(0, 0, N, N), null, `${bad}`)
  }
  assert.deepEqual(new Smoothness(7, e, N, false).partials(0, 0, N, N), {K: 7, kappa: null})
  // Six alike: a single K.
  assert.deepEqual(new Smoothness([7, 7, 7, 7, 7, 7], e, N, false).partials(0, 0, N, N), {K: 7, kappa: null})
  // A 4 × 1 leaf (grid units N, extent 1): r_ab = K_ab·W^a·H^b.
  {
    const W = 4 / N, H = 1 / N, u = six.unit(N / 2, N / 2, 4, 1)
    const r = [1, 2, 3, 4, 5, 6].map((k, n) => k * W ** (5 - n) * H ** n), top = Math.max(...r)
    // (Above, by the weights' rounding up.)
    assert.ok(u.r >= top && u.r <= top * (1 + 1e-6), `${u.r} ${top}`)
    u.kappa.forEach((k, n) => assert.ok(k >= r[n] / top - 1e-15 && k <= r[n] / top + 1e-6, `${u.kappa}`))
    assert.equal(six.remainderParts(N / 2, N / 2, 4, 1), u.r)
  }
  // A function may give either form, box by box.
  const mixed = new Smoothness(box => box[0] < .5 ? [0, 0, 0, 0, 0, 3] : 3, e, N, false)
  assert.deepEqual(mixed.partials(0, 0, N / 4, N / 4), {K: 3, kappa: [0, 0, 0, 0, 0, 1]})
  assert.deepEqual(mixed.partials(N / 2 + 1, 0, N, N), {K: 3, kappa: null})
}

let seed = 11
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
// The largest error at 20,000 random points, on a 129² grid and on a fine
// grid about (cx, cy), and the count over the tolerance.
const errors = (surface, f, tolerance, cx = .5, cy = .5) => {
  let max = 0, over = 0
  const at = p => {
    const d = Math.abs(surface.at(p) - f(p))
    if (d > max) max = d
    if (d > tolerance) over++
  }
  for (let i = 0; i < 20000; i++) at([random(), random()])
  for (let j = 0; j <= 128; j++) for (let i = 0; i <= 128; i++) at([i / 128, j / 128])
  for (let j = 0; j <= 100; j++) for (let i = 0; i <= 100; i++) at([cx - .02 + i / 2500, cy - .02 + j / 2500])
  return {max, over}
}
const plane = f => ({extent: [0, 0, 1, 1], periodicX: false, at: f})
const dist = ([x0, y0, x1, y1], px, py) => Math.hypot(Math.max(x0 - px, 0, px - x1), Math.max(y0 - py, 0, py - y1))

// A front in x: sin 30x + .2y has ∂x⁵ = 30⁵·cos 30x, every other 5th
// partial 0.
const wave = ([x, y]) => Math.sin(30 * x) + .2 * y
const tolerance = .003
{
  const six = BezierSurface.fromField(plane(wave), {tolerance, smoothness: [30 ** 5, 0, 0, 0, 0, 0]})
  const boxed = BezierSurface.fromField(plane(wave), {tolerance, smoothness: () => [30 ** 5, 0, 0, 0, 0, 0]})
  const single = BezierSurface.fromField(plane(wave), {tolerance, smoothness: 30 ** 5})
  const s = six.stats
  assert.ok(s.splits[1] > 0 && s.splits[2] === 0, `one-axis splits in x: ${s.splits}`)
  assert.equal(s.certified, s.accepted, 'every leaf certified')
  assert.equal(errors(six, wave, tolerance).over, 0)
  assert.ok(s.evaluations * 4 < single.stats.evaluations, `${s.evaluations} against ${single.stats.evaluations} under a single K`)
  assert.equal(single.stats.splits[1] + single.stats.splits[2], 0)
  assert.equal(boxed.stats.evaluations, s.evaluations)
  for (let i = 0; i < 200; i++) { const p = [random(), random()]; assert.equal(boxed.at(p), six.at(p)) }
  // (Stretched leaves are accepted on their fit bound first.)
  assert.ok(s.fitted > 0 && s.clipCertified < s.certified, `fitted ${s.fitted}, run time ${s.clipCertified}`)
  const alike = BezierSurface.fromField(plane(wave), {tolerance, smoothness: [30 ** 5, 30 ** 5, 30 ** 5, 30 ** 5, 30 ** 5, 30 ** 5]})
  assert.equal(alike.stats.evaluations, single.stats.evaluations)
  for (let i = 0; i < 200; i++) { const p = [random(), random()]; assert.equal(alike.at(p), single.at(p)) }
}

// The hidden bump: h·e^(−|p − c|²/ρ²) added. Its 5th partials, by Cramér's
// bound on Hermite functions: |∂x^a∂y^b| ≤ 1.0865²·2^(5/2)·√(a!·b!)·h/ρ⁵·
// e^(−d²/2ρ²), d the box's distance from c.
{
  const [h, rho, gx, gy] = [.02, .004, .31, .61]
  const f = p => wave(p) + h * Math.exp(-((p[0] - gx) ** 2 + (p[1] - gy) ** 2) / rho ** 2)
  const FACT = [1, 1, 2, 6, 24, 120]
  const bump = (box, a) => h * 1.0865 ** 2 * 2 ** 2.5 * Math.sqrt(FACT[a] * FACT[5 - a]) * Math.exp(-((dist(box, gx, gy) / rho) ** 2) / 2) / rho ** 5
  const honest = box => [5, 4, 3, 2, 1, 0].map(a => (a === 5 ? 30 ** 5 : 0) + bump(box, a))
  const surface = BezierSurface.fromField(plane(f), {tolerance, smoothness: honest})
  const s = surface.stats
  assert.ok(s.splits[1] > 0, `stretched leaves: ${s.splits}`)
  assert.equal(s.certified, s.accepted, 'every leaf certified')
  const {max, over} = errors(surface, f, tolerance, gx, gy)
  assert.equal(over, 0, `${over} points over, max ${max}`)
  // (The bump is hidden: a bound without it misses it by its height.)
  const blind = BezierSurface.fromField(plane(f), {tolerance, smoothness: [30 ** 5, 0, 0, 0, 0, 0]})
  assert.ok(errors(blind, f, tolerance, gx, gy).max > h / 2)
}
console.log('surface_builder_partials: ok')
