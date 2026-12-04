// BezierTriangle: controls() reproduces quadratics, through() cubics; two
// triangles sharing an edge agree along it; barycentric() inverts the
// corners' combination.
import assert from 'node:assert/strict'
import {BezierTriangle} from '../../core/bezier_triangle.js'

const data = (f, g) => p => [f(p), ...g(p)]
const cubic = ([x, y]) => 1 - 2 * x + 3 * y + x * x - 2 * x * y + .5 * y * y + x ** 3 - 2 * x * x * y + .7 * y ** 3
const cubicGrad = ([x, y]) => [-2 + 2 * x - 2 * y + 3 * x * x - 4 * x * y, 3 - 2 * x + y - 2 * x * x + 2.1 * y * y]
const quad = ([x, y]) => 2 + x - y + 3 * x * x - x * y + 2 * y * y
const quadGrad = ([x, y]) => [1 + 6 * x - y, -1 - x + 4 * y]
const P = [[.2, .1], [1.3, .4], [.5, 1.2]]
const point = (l, P) => [l[0] * P[0][0] + l[1] * P[1][0] + l[2] * P[2][0], l[0] * P[0][1] + l[1] * P[1][1] + l[2] * P[2][1]]
const samples = [[1 / 3, 1 / 3, 1 / 3], [.7, .2, .1], [.05, .05, .9], [0, .4, .6], [.5, .5, 0], [1, 0, 0]]

{
  const c = BezierTriangle.controls(P, P.map(data(quad, quadGrad)))
  for (const l of samples) assert.ok(Math.abs(BezierTriangle.evaluate(c, ...l) - quad(point(l, P))) < 1e-12)
  // a cubic: the edges are exact (Hermite), the interior not, until through()
  const d = BezierTriangle.controls(P, P.map(data(cubic, cubicGrad)))
  assert.ok(Math.abs(BezierTriangle.evaluate(d, 1 / 3, 1 / 3, 1 / 3) - cubic(point([1 / 3, 1 / 3, 1 / 3], P))) > 1e-6)
  for (const l of samples.filter(l => l.includes(0))) assert.ok(Math.abs(BezierTriangle.evaluate(d, ...l) - cubic(point(l, P))) < 1e-12)
  const I = [.5, .25, .25]
  BezierTriangle.through(d, ...I, cubic(point(I, P)))
  for (const l of samples) assert.ok(Math.abs(BezierTriangle.evaluate(d, ...l) - cubic(point(l, P))) < 1e-12)
}

// Two triangles sharing edge P1–P2 (in opposite orders) agree along it for
// any data: the edge depends on its two vertices' data only.
{
  const f = ([x, y]) => Math.sin(3 * x) * Math.exp(y), g = ([x, y]) => [3 * Math.cos(3 * x) * Math.exp(y), Math.sin(3 * x) * Math.exp(y)]
  const Q = [[1.6, 1.5], P[2], P[1]]
  const a = BezierTriangle.controls(P, P.map(data(f, g))), b = BezierTriangle.controls(Q, Q.map(data(f, g)))
  BezierTriangle.through(a, .5, .25, .25, 3)
  BezierTriangle.through(b, .5, .25, .25, -1)
  for (const t of [0, .1, .37, .5, .9, 1]) assert.ok(Math.abs(BezierTriangle.evaluate(a, 0, 1 - t, t) - BezierTriangle.evaluate(b, 0, t, 1 - t)) < 1e-12)
}

// barycentric() of a combination returns its weights (into `out`).
{
  const out = [0, 0, 0]
  for (const l of samples) {
    const r = BezierTriangle.barycentric(P[0][0], P[0][1], P[1][0], P[1][1], P[2][0], P[2][1], ...point(l, P), out)
    assert.equal(r, out)
    for (let i = 0; i < 3; i++) assert.ok(Math.abs(r[i] - l[i]) < 1e-12)
  }
}
console.log('bezier triangle ok')
