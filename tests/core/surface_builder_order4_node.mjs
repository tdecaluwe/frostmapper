// Order-4 acceptance (core/surface_builder.js, docs/bezier-surface.md §3.16):
// smoothness as {4: K4, 5: K5}, a leaf accepted on C·K4·L⁴ + B(σ) ≤ τ.
// - Soundness: on fields whose 4th and 5th partials are known from their
//   formulas, leaves are accepted on order 4 and the error is within the
//   tolerance at 20,000 random points and on a 257² grid.
// - The K4 function is asked with the leaf grown by one side, a positive
//   need and the leaf's sides; a larger K4 accepts fewer leaves on it.
// - Without a K4 (the single-function form, or {5: K5}) nothing is
//   accepted on order 4 and the build is the one the plain K5 gives.
import assert from 'node:assert/strict'
import {BezierSurface} from '../../core/bezier_surface.js'

let seed = 11
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
const errors = (surface, f, tolerance) => {
  let max = 0, over = 0
  const at = p => {
    const v = surface.at(p), t = f(p)
    if (v === null || t === null || !Number.isFinite(t)) return
    const d = Math.abs(v - t)
    if (d > max) max = d
    if (d > tolerance) over++
  }
  for (let i = 0; i < 20000; i++) at([random(), random()])
  for (let j = 0; j <= 256; j++) for (let i = 0; i <= 256; i++) at([i / 256, j / 256])
  return {max, over}
}
const dist = ([x0, y0, x1, y1], px, py) => Math.hypot(Math.max(x0 - px, 0, px - x1), Math.max(y0 - py, 0, py - y1))
const plane = f => ({extent: [0, 0, 1, 1], periodicX: false, at: f})

// Plane waves a·sin(k·p + φ): |∂^(i,n−i)| ≤ Σ a·|k_x|^i·|k_y|^(n−i).
const waves = [[1, 7, 3, .2], [.5, -4, 9, 1.1], [.3, 11, 2, .4]]
const wave = ([x, y]) => waves.reduce((s, [a, kx, ky, ph]) => s + a * Math.sin(kx * x + ky * y + ph), 0)
const waveK = n => {
  let K = 0
  for (let i = 0; i <= n; i++) K = Math.max(K, waves.reduce((s, [a, kx, ky]) => s + a * Math.abs(kx) ** i * Math.abs(ky) ** (n - i), 0))
  return K
}
// A narrow Gaussian on a ramp (Cramér's bound on Hermite functions):
// |∂^(a,b)| ≤ 1.0865²·2^(n/2)·√n!·h/ρⁿ·e^(−d²/2ρ²), n = a + b.
const [gx, gy, rho] = [.61, .37, .02]
const bump = ([x, y]) => x + Math.exp(-((x - gx) ** 2 + (y - gy) ** 2) / rho ** 2)
const bumpK = (n, fact) => box => 1.0865 ** 2 * 2 ** (n / 2) * Math.sqrt(fact) * Math.exp(-((dist(box, gx, gy) / rho) ** 2) / 2) / rho ** n

for (const tolerance of [.003, .0003]) {
  for (const [name, f, K4, K5] of [['waves', wave, waveK(4), waveK(5)], ['bump', bump, bumpK(4, 24), bumpK(5, 120)]]) {
    const asked = []
    const k4 = typeof K4 === 'function' ? (box, need, cell) => (asked.push([box, need, cell]), K4(box)) : K4
    const surface = BezierSurface.fromField(plane(f), {tolerance, smoothness: {4: k4, 5: K5}})
    const {max, over} = errors(surface, f, tolerance)
    assert.equal(over, 0, `${name} at ${tolerance}: ${over} points over, max ${max}`)
    assert.ok(surface.stats.order4 > 0, `${name} at ${tolerance}: no order-4 acceptance`)
    for (const [[x0, y0, x1, y1], need, [cw, ch]] of asked) {
      assert.ok(x0 < x1 && y0 < y1 && need > 0 && cw > 0 && ch > 0)
      // the leaf grown by one side each way (clamped to the extent)
      assert.ok(x1 - x0 <= 3 * cw * (1 + 1e-9) && y1 - y0 <= 3 * ch * (1 + 1e-9))
      assert.ok(x1 - x0 >= Math.min(2 * cw, 1) * (1 - 1e-9) && y1 - y0 >= Math.min(2 * ch, 1) * (1 - 1e-9))
    }
  }
}
// A larger K4 accepts fewer leaves on order 4 (and is still sound).
{
  const tolerance = .001
  const a = BezierSurface.fromField(plane(wave), {tolerance, smoothness: {4: waveK(4), 5: waveK(5)}})
  const b = BezierSurface.fromField(plane(wave), {tolerance, smoothness: {4: 64 * waveK(4), 5: waveK(5)}})
  assert.ok(b.stats.order4 < a.stats.order4, `order4 ${b.stats.order4} vs ${a.stats.order4}`)
  assert.equal(errors(b, wave, tolerance).over, 0)
}
// Without a K4: no order-4 acceptance; {5: K5} builds what K5 alone builds.
{
  const tolerance = .001, K5 = waveK(5)
  const a = BezierSurface.fromField(plane(wave), {tolerance, smoothness: K5})
  const b = BezierSurface.fromField(plane(wave), {tolerance, smoothness: {5: K5}})
  const c = BezierSurface.fromField(plane(wave), {tolerance, smoothness: {4: () => null, 5: K5}})
  assert.equal(a.stats.order4 ?? 0, 0)
  assert.equal(b.stats.evaluations, a.stats.evaluations)
  assert.equal(c.stats.order4, 0)
  assert.equal(c.stats.evaluations, a.stats.evaluations)
  for (let i = 0; i < 2000; i++) { const p = [random(), random()]; assert.equal(b.at(p), a.at(p)); assert.equal(c.at(p), a.at(p)) }
}
console.log('surface_builder_order4: ok')
