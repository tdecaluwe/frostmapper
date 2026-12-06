// Splits in one axis, for a field that opts in (anisotropic: true): on
// fields that vary along one direction (a ridge across x, a wave along y),
// the builder splits in that axis alone, so its leaves are rectangles; it
// takes fewer evaluations than with splits in both axes only (the default;
// SurfaceBuilder.ANISOTROPIC forces either, tests only), and stays within
// the tolerance on a dense sample. A field with no preferred axis splits in
// both. The format: v3 data round-trips; v2 data (a quadtree) still reads.
import assert from 'node:assert/strict'
import {BezierSurface} from '../../core/bezier_surface.js'
import {SurfaceBuilder} from '../../core/surface_builder.js'

const tolerance = .001
const fields = {
  ridge: ([x, y]) => Math.exp(-(((x - .43) / .03) ** 2)) + .2 * y,
  wave: ([x, y]) => Math.sin(40 * y) / 4 + x,
}
const build = (at, anisotropic) => {
  const was = SurfaceBuilder.ANISOTROPIC
  SurfaceBuilder.ANISOTROPIC = anisotropic
  try { return BezierSurface.fromField({extent: [0, 0, 1, 1], at}, {tolerance}) } finally { SurfaceBuilder.ANISOTROPIC = was }
}
let seed = 11
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647

for (const [name, at] of Object.entries(fields)) {
  const surface = build(at, true), iso = build(at, false), s = surface.stats
  const axis = name === 'ridge' ? 1 : 2
  assert.ok(s.splits[axis] > 0 && s.splits[3 - axis] <= s.splits[axis] / 8, `${name}: splits ${s.splits}`)
  assert.ok(s.aspect >= 4, `${name}: aspect ${s.aspect}`)
  assert.ok(s.evaluations < .8 * iso.stats.evaluations, `${name}: ${s.evaluations} against ${iso.stats.evaluations}`)
  assert.deepEqual(iso.stats.splits.slice(0, 3), [0, 0, 0])
  let max = 0
  for (let i = 0; i < 20000; i++) { const p = [random(), random()]; max = Math.max(max, Math.abs(surface.at(p) - at(p))) }
  assert.ok(max <= tolerance, `${name}: error ${max}`)
  console.log(`${name}: ${s.evaluations} evaluations (both axes: ${iso.stats.evaluations}), splits x/y/xy ${s.splits.slice(1)}, aspect ${s.aspect}, max error ${max.toExponential(2)}`)

  // Data: the current version (v4) round-trips the rectangles; v1 is not read.
  const data = surface.toData(), copy = BezierSurface.fromData(structuredClone(data))
  assert.equal(data.version, 4)
  for (let i = 0; i < 2000; i++) { const p = [random(), random()]; assert.equal(copy.at(p), surface.at(p)) }
  assert.equal(BezierSurface.fromData({...data, version: 1}), null)
  // A quadtree's data reads the same as v2 (its format unchanged).
  const old = iso.toData(), v2 = BezierSurface.fromData({...structuredClone(old), version: 2})
  for (let i = 0; i < 2000; i++) { const p = [random(), random()]; assert.equal(v2.at(p), iso.at(p)) }
}

// Off by default: a field opts in with anisotropic: true.
{
  const at = fields.ridge, plain = BezierSurface.fromField({extent: [0, 0, 1, 1], at}, {tolerance})
  const hinted = BezierSurface.fromField({extent: [0, 0, 1, 1], at, anisotropic: true}, {tolerance})
  assert.equal(plain.stats.evaluations, build(at, false).stats.evaluations)
  assert.deepEqual(plain.stats.splits.slice(0, 3), [0, 0, 0])
  assert.equal(hinted.stats.evaluations, build(at, true).stats.evaluations)
}

// No preferred axis: splits in both.
{
  const at = ([x, y]) => Math.exp(-((x - .5) ** 2 + (y - .5) ** 2) / .002)
  const s = build(at, true).stats
  assert.ok(s.splits[3] > 4 * (s.splits[1] + s.splits[2]), `radial: splits ${s.splits}`)
}
console.log('surface builder aniso ok')
