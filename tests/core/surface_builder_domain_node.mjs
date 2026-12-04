// The domain hook: a field defined beyond a known clip (a disc and a half
// plane, smooth constraints) and with a real failure inside it (a slit, where
// the field itself is undefined). Built with domainParts() and unclipped(),
// the surface is null exactly where a constraint is above 0, within the
// tolerance elsewhere but near the slit (which is cut as before), spends no
// evaluations deep outside, and costs less than the same field built from
// at() alone. Its data with the domain passed again reads the same; without
// it, the crossed leaves are not clipped. A field with domainParts() but no
// unclipped() is refused.
import assert from 'node:assert/strict'
import {BezierSurface} from '../../core/bezier_surface.js'

const tolerance = .003
const smooth = ([x, y]) => Math.sin(3 * x) * Math.cos(2 * y) + x * y
const slit = ([x, y]) => Math.abs(y - .5) < .01 && x > .45 && x < .6
const parts = ([x, y]) => [(x - .5) ** 2 + (y - .5) ** 2 - .35 ** 2, x - .75]
const inside = p => parts(p).every(g => g <= 0)
let outsideCalls = 0
const unclipped = p => {
  if (Math.max(...parts(p)) > .05) outsideCalls++
  return slit(p) ? null : smooth(p)
}
const at = p => inside(p) ? unclipped(p) : null
const plain = {extent: [0, 0, 1, 1], periodicX: false, at}
const hooked = {...plain, domainParts: parts, unclipped}

let seed = 11
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
const nearSlit = ([x, y]) => Math.abs(y - .5) < .03 && x > .42 && x < .63

const surface = BezierSurface.fromField(hooked, {tolerance}), s = surface.stats
assert.ok(s.outsideLeaves > 0 && s.crossedLeaves > 0, `outside ${s.outsideLeaves}, crossed ${s.crossedLeaves}`)
assert.ok(s.domainEvaluations > 0)
// Deep outside, little is sampled (the start grid's data, the leaves the
// boundary crosses).
assert.ok(outsideCalls < s.evaluations / 4, `evaluations deep outside the domain: ${outsideCalls}`)
let max = 0, lost = 0
for (let i = 0; i < 20000; i++) {
  const p = [random(), random()], v = surface.at(p)
  if (!inside(p) || slit(p)) { assert.equal(v, null, `null outside the domain and on the slit: ${p}`); continue }
  if (v === null) { assert.ok(nearSlit(p), `defined inside the domain away from the slit: ${p}`); lost++; continue }
  max = Math.max(max, Math.abs(v - smooth(p)))
}
assert.ok(max <= tolerance, `error ${max}`)
assert.ok(lost < 100, `lost near the slit: ${lost}`)

// The same field from at() alone: its boundary is cut, at a higher cost.
const cut = BezierSurface.fromField(plain, {tolerance})
assert.ok(cut.crossed === undefined && cut.stats.domainEvaluations === undefined)
assert.ok(10 * s.evaluations < cut.stats.evaluations, `evaluations ${s.evaluations} with the domain, ${cut.stats.evaluations} without`)

// The data, with the domain passed again: the same values; without it, the
// crossed leaves are not clipped (defined just beyond the boundary).
const data = structuredClone(surface.serialize())
assert.ok(data.crossed instanceof Uint8Array)
const again = BezierSurface.deserialize(structuredClone(data), {domain: hooked}), bare = BezierSurface.deserialize(data)
for (let i = 0; i < 5000; i++) {
  const p = [random(), random()]
  assert.equal(again.at(p), surface.at(p))
}
const ring = []
for (let k = 0; k < 2000; k++) { const a = 2 * Math.PI * k / 2000; ring.push([.5 + .351 * Math.cos(a), .5 + .351 * Math.sin(a)]) }
assert.ok(ring.every(p => surface.at(p) === null))
assert.ok(ring.some(p => p[0] < .74 && bare.at(p) !== null), 'unclipped without the domain')

assert.throws(() => BezierSurface.fromField({...plain, domainParts: parts}, {tolerance}), /unclipped/)
console.log(`surface builder domain ok: ${s.evaluations} evaluations (+${s.domainEvaluations} domain) against ${cut.stats.evaluations} cut; max ${max.toExponential(1)}, lost ${lost}`)
