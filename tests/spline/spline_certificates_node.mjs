// certificates: true keeps the builder: per leaf its certificate (kind, bound ≤ τ) and check(), which re-derives every
// bound from the build's own data and finds none over τ or different from the stored one. The mesh is the same as
// without the option.
import assert from 'node:assert/strict'
import {TriangularSpline} from '../../spline/index.js'
import {steep, jump, discCurves, discInside} from './fields.mjs'

const cases = [['steep', steep, null], ['jump', jump, null], ['disc curves', discCurves, null], ['disc inside', discInside, [.1, .1, .6, .6]]]
for (const [name, field, extent] of cases) {
  const plain = TriangularSpline.build(field, {extent}), s = TriangularSpline.build(field, {extent, certificates: true})
  assert.deepEqual(s.tv, plain.tv, `${name}: the same mesh`)
  assert.equal(s.certificates.length, s.stats.leaves)
  for (const c of s.certificates) {
    assert.equal(c.P.length, 3)
    if (c.kind === 'unresolved' || c.kind === 'out') continue
    assert.ok(c.bound <= s.tolerance, `${name}: leaf ${c.id} bound ${c.bound}`)
  }
  const r = s.check()
  assert.ok(r.ok, `${name}: ${JSON.stringify(r.failures.slice(0, 2))}`)
  assert.equal(r.failures.length, 0)
  assert.ok(r.checked > 0)
}
console.log('spline certificates: ok')
