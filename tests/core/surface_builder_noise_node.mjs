// The noise-limited verdict: a smooth field with uniform noise in a disc,
// σ well above tolerance / 33.8 (where no leaf of the smallest Λ can be
// accepted, see SurfaceBuilder's NOISE_LIMIT), is unresolved there and
// reported (stats.noisy, noisyArea), not refined to the floor; outside the
// disc and its ring of neighbours it is within the tolerance. The same
// field with noise far below that bound is not noise-limited anywhere.
import assert from 'node:assert/strict'
import {BezierSurface} from '../../core/bezier_surface.js'

const tolerance = .003
const smooth = ([x, y]) => Math.sin(3 * x) * Math.cos(2 * y) + x * y
// Deterministic noise in [-1, 1] (the same value whenever a point is read again).
const hash = (x, y) => {
  const s = Math.sin(x * 12.9898e3 + y * 78.233e3) * 43758.5453
  return 2 * (s - Math.floor(s)) - 1
}
// The disc avoids the 16 points of the global noise measure (at odd eighths).
const inDisc = ([x, y]) => Math.hypot(x - .5, y - .5) < .1
const field = amplitude => ({extent: [0, 0, 1, 1], periodicX: false, at: p => smooth(p) + (inDisc(p) ? amplitude * hash(...p) : 0)})

let seed = 7
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647

// σ = 1e-3/√3 ≈ 5.8e-4: over six times the noise-limited bound 8.9e-5, and
// enough for the noise alone to fail the leaves' acceptance (noise below the
// tolerance that no test fails is not looked for).
{
  const surface = BezierSurface.fromField(field(1e-3), {tolerance}), s = surface.stats
  assert.ok(s.noisy > 0, `noise-limited leaves: ${s.noisy}`)
  assert.ok(s.noisyArea > 0 && s.noisyArea <= s.unresolvedArea)
  assert.ok(s.noisy <= s.unresolved)
  assert.equal(s.noiseLimited, false, 'the field as a whole is not noise-limited')
  // Not refined to the floor: noise is scale-free, splitting does not help.
  assert.ok(s.maxDepth < 12, `depth ${s.maxDepth}`)
  assert.ok(s.evaluations < 100000, `evaluations ${s.evaluations}`)
  assert.equal(surface.at([.5, .5]), null, 'the disc\'s centre is unresolved')
  let far = 0, nulls = 0
  for (let i = 0; i < 4000; i++) {
    const p = [random(), random()], v = surface.at(p), r = Math.hypot(p[0] - .5, p[1] - .5)
    if (r < .07) { if (v === null) nulls++; continue }
    if (r < .3) continue
    assert.notEqual(v, null, `defined away from the disc: ${p}`)
    far = Math.max(far, Math.abs(v - smooth(p)))
  }
  assert.ok(far <= tolerance, `error away from the disc ${far}`)
  assert.ok(nulls > 0)
}

// σ = 1e-6/√3: far below the bound, nothing noise-limited, all defined.
{
  const surface = BezierSurface.fromField(field(1e-6), {tolerance}), s = surface.stats
  assert.equal(s.noisy, 0)
  assert.equal(s.noisyArea, 0)
  for (let i = 0; i < 2000; i++) {
    const p = [random(), random()], v = surface.at(p)
    assert.notEqual(v, null)
    assert.ok(Math.abs(v - smooth(p)) <= tolerance)
  }
}
console.log('surface builder noise ok')
