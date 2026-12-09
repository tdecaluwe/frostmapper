// The smoothness option (core/smoothness.js, docs/bezier-surface.md §5.9):
// a bound K on the field's 5th partials, a number or box → K | null.
// - The K budget: on fields whose K is known from their formulas, built
//   with it, the error is within the tolerance at 20,000 random points and
//   on a grid, also on a narrow bump the start grid misses without it.
// - The start depth follows K: shallow for a small K, the default for a
//   large one or one unknown on the extent.
// - Fit acceptance: leaves accepted on the bound their known values give.
// - Null K: unknown everywhere builds what no option builds (the same
//   evaluations, the same values); unknown on a box (a jump there) leaves
//   it to the uncertified tests, certified elsewhere.
// - The option overrides field.smoothness; with a single K, splits are in
//   both axes even where the field opts into one-axis splits (per partial:
//   surface_builder_partials_node.mjs).
import assert from 'node:assert/strict'
import {BezierSurface} from '../../core/bezier_surface.js'
import {Smoothness} from '../../core/smoothness.js'

let seed = 7
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
// The largest error at random points and on a 129² grid (null on both sides
// counted as agreement), and the count over the tolerance.
const errors = (surface, f, tolerance, skip = () => false) => {
  let max = 0, over = 0
  const at = p => {
    if (skip(p)) return
    const v = surface.at(p), t = f(p)
    if (v === null || t === null || !Number.isFinite(t)) return
    const d = Math.abs(v - t)
    if (d > max) max = d
    if (d > tolerance) over++
  }
  for (let i = 0; i < 20000; i++) at([random(), random()])
  for (let j = 0; j <= 128; j++) for (let i = 0; i <= 128; i++) at([i / 128, j / 128])
  return {max, over}
}
const dist = ([x0, y0, x1, y1], px, py) => Math.hypot(Math.max(x0 - px, 0, px - x1), Math.max(y0 - py, 0, py - y1))

// Fields with K from their formulas.
// A sum of plane waves a·sin(k·p + φ): |∂^(i,5−i)| ≤ Σ a·|k_x|^i·|k_y|^(5−i).
const waves = [[1, 7, 3, .2], [.5, -4, 9, 1.1], [.3, 11, 2, .4]]
const wave = ([x, y]) => waves.reduce((s, [a, kx, ky, ph]) => s + a * Math.sin(kx * x + ky * y + ph), 0)
let waveK = 0
for (let i = 0; i <= 5; i++) waveK = Math.max(waveK, waves.reduce((s, [a, kx, ky]) => s + a * Math.abs(kx) ** i * Math.abs(ky) ** (5 - i), 0))
// A narrow Gaussian h·exp(−|p − c|²/ρ²) on a ramp: Cramér's bound on
// Hermite functions gives |∂^(a,b)| ≤ 1.0865²·2^(5/2)·√120·h/ρ⁵·e^(−d²/2ρ²),
// d the box's distance from c.
const [gx, gy, rho] = [.61, .37, .004]
const tiny = ([x, y]) => x + Math.exp(-((x - gx) ** 2 + (y - gy) ** 2) / rho ** 2)
const tinyK = box => 1.0865 ** 2 * 2 ** 2.5 * Math.sqrt(120) * Math.exp(-((dist(box, gx, gy) / rho) ** 2) / 2) / rho ** 5

const plane = f => ({extent: [0, 0, 1, 1], periodicX: false, at: f})
for (const tolerance of [.01, .001]) {
  for (const [name, f, K] of [['waves', wave, waveK], ['tiny', tiny, tinyK]]) {
    const surface = BezierSurface.fromField(plane(f), {tolerance, smoothness: K})
    const {max, over} = errors(surface, f, tolerance)
    assert.equal(over, 0, `${name} at ${tolerance}: ${over} points over, max ${max}`)
  }
}
// The bump the default start grid misses is found with its K.
{
  const tolerance = .003, without = BezierSurface.fromField(plane(tiny), {tolerance})
  const at = BezierSurface.fromField(plane(tiny), {tolerance, smoothness: tinyK})
  assert.ok(Math.abs(without.at([gx, gy]) - tiny([gx, gy])) > tolerance, 'the default grid misses the bump (as documented)')
  assert.ok(Math.abs(at.at([gx, gy]) - tiny([gx, gy])) <= tolerance)
}

// The start depth.
{
  const N = 2 ** 26
  assert.equal(new Smoothness(1e-6, [0, 0, 1, 1], N, false).startDepth(.003, 4), 2)
  assert.equal(new Smoothness(1e9, [0, 0, 1, 1], N, false).startDepth(.003, 4), 4)
  assert.equal(new Smoothness(() => null, [0, 0, 1, 1], N, false).startDepth(.003, 4), 4)
  // Between: the shallowest depth whose start cell keeps half the tolerance.
  const s = new Smoothness(2000, [0, 0, 1, 1], N, false), d = s.startDepth(.003, 4)
  assert.ok(s.tolerance(.003, 1, 2000 * 2 ** (-5 * d)).tolerance >= .0015)
  assert.ok(d === 2 || s.tolerance(.003, 1, 2000 * 2 ** (-5 * (d - 1))).tolerance < .0015, `depth ${d}`)
  const smooth = ([x, y]) => Math.sin(3 * x) * Math.cos(2 * y) + x * y
  const a = BezierSurface.fromField(plane(smooth), {tolerance: .01, smoothness: 243})
  assert.ok(a.stats.startDepth < 4, `depth ${a.stats.startDepth}`)
  assert.ok(a.stats.evaluations < BezierSurface.fromField(plane(smooth), {tolerance: .01}).stats.evaluations)
  assert.equal(errors(a, smooth, .01).over, 0)
}

// Fit acceptance: on a smooth field most leaves are accepted on it.
{
  const surface = BezierSurface.fromField(plane(wave), {tolerance: .001, smoothness: waveK})
  assert.ok(surface.stats.fitted > surface.stats.leaves / 2, `fitted ${surface.stats.fitted} of ${surface.stats.leaves}`)
}

// Null K.
{
  const field = plane(wave), tolerance = .003
  const a = BezierSurface.fromField(field, {tolerance}), b = BezierSurface.fromField(field, {tolerance, smoothness: () => null})
  assert.equal(b.stats.evaluations, a.stats.evaluations)
  assert.equal(b.stats.fitted, 0)
  for (let i = 0; i < 2000; i++) { const p = [random(), random()]; assert.equal(b.at(p), a.at(p)) }
  // A jump across x = .5 for y > .6: K unknown on the boxes that touch it
  // (a function that throws reads as unknown too).
  const jump = ([x, y]) => wave([x, y]) + (x > .5 && y > .6 ? 1 : 0)
  const K = ([x0, y0, x1, y1]) => { if (x0 <= .5 && x1 >= .5 && y1 >= .6) throw Error('unknown'); return waveK }
  const c = BezierSurface.fromField(plane(jump), {tolerance, smoothness: K})
  assert.ok(c.stats.fitted > 0)
  const {over} = errors(c, jump, tolerance, ([x, y]) => Math.abs(x - .5) < .02 && y > .58)
  assert.equal(over, 0)
}

// The option overrides the field's own; one-axis splits are off with a single K.
{
  const smooth = ([x, y]) => Math.sin(3 * x) * Math.cos(2 * y) + x * y
  const field = {...plane(smooth), smoothness: 1e12}
  const own = BezierSurface.fromField(field, {tolerance: .01})
  const option = BezierSurface.fromField(field, {tolerance: .01, smoothness: 243})
  assert.equal(own.stats.startDepth, 4)
  assert.ok(option.stats.startDepth < 4)
  const steep = ([x, y]) => Math.tanh((x - .5) * 40) + .1 * y
  const s = BezierSurface.fromField({...plane(steep), anisotropic: true}, {tolerance: .003, smoothness: 40 ** 5 * 16.1})
  assert.equal(s.stats.splits[1] + s.stats.splits[2], 0)
  assert.equal(errors(s, steep, .003).over, 0)
}
console.log('surface_builder_smooth: ok')
