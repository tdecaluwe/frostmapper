// Golden meshes: the default build's leaves (their corners' hash), evaluations and leaf count, bit for bit, on a steep
// front, a noisy field, a jump, and a disc-shaped domain given as curves, as a polygon and as a predicate.
import assert from 'node:assert/strict'
import {TriangularSpline} from '../../spline/index.js'
import {steep, noise, jump, discCurves, discPolygon, discInside, unitHash} from './fields.mjs'

const rows = [
  ['steep', steep, 465469238, 1568, 237],
  ['noise', noise, 568080446, 2507, 387],
  ['jump', jump, 744326090, 10211, 333],
  ['disc curves', discCurves, 718612344, 805, 44],
  ['disc polygon', discPolygon, 744417250, 825, 44],
  ['disc inside', discInside, 71540683, 479, 72],
]
for (const [name, field, hash, evaluations, leaves] of rows) {
  const s = TriangularSpline.build(field, {tolerance: .003})
  assert.deepEqual({hash: unitHash(s.tv), evaluations: s.stats.evaluations, leaves: s.stats.leaves}, {hash, evaluations, leaves}, name)
}
console.log('spline golden: ok')
