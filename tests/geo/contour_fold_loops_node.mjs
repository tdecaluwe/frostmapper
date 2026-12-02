// Around a fold of the Mercator → Grieger field the contours are five small
// closed loops. With the analytical field and with a finite-difference one,
// ContourAtlas recovers each as one closed path that stays on its level.
import assert from 'node:assert/strict'
import {ContourAtlas} from '../../geo/contour_atlas.js'
import {BezierPath} from '../../core/bezier_path.js'
import {griegerField as numerical} from '../grieger-adaptive-field.mjs'
import {griegerField as reference} from '../grieger-field.mjs'

const extent = [.24998, .49998, .25002, .50002]
for (const sample of [reference, numerical]) {
  let atlas
  for await (atlas of ContourAtlas.fromField(sample, {extent, steps: 4, minZoom: -8, maxZoom: -7, tolerance: .0025, passes: [{stage: 'fine', minimumDepth: 3, maxDepth: 8, boundaryDepth: 4, tolerance: .05}]}));
  assert.equal(atlas.data.orientation, 'high-left')
  for (let step = -32; step <= -28; step++) {
    const paths = atlas.data.paths.filter(p => p.step === step)
    assert.equal(paths.length, 1, `missing loop ${step / 4}`)
    const path = new BezierPath(paths[0].points)
    assert.ok(paths[0].closed && path.closed)
    for (const p of path.samples(8)) {
      const q = [extent[0] + p[0] * (extent[2] - extent[0]), extent[1] + p[1] * (extent[3] - extent[1])]
      assert.ok(Math.abs(reference(q) - step / 4) < .01)
    }
  }
}
console.log('Both fields recover all five closed, oriented fold loops within sampled 0.01 log2 error')
