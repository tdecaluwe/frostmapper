// Run with --experimental-loader ./tests/node-real-ol-loader.mjs.
// The K model's 2-D latitude planes (geo/distortion_bounds.js, docs/distortion-spline.md "4th-derivative bounds"):
// EPSG:3031 (f = h(x² + y²)) and EPSG:3035 (f = h(Q(x, y)), Q the authalic q_p·sin β of the inverse LAEA), target
// coordinates against EPSG:3857.
//   - Enclosure: at fixed points, every 4th partial ∂⁴f/∂xᵃ∂yᵇ of the exact field (an independent reference: mpmath at
//     34 digits, φ(x, y) by root finding on the forward projections, the 3031 area element ρ·dρ/dφ by numerical
//     differentiation, the partials by mp.diff) lies within [0, hi] of the cell of every box holding the point, and the
//     cell's lower end lo is at most the largest of them. On 1 m boxes hi is within 0.1 % of the largest.
//   - Singular points throw (UNBOUNDED): 3031's south pole (the plane's origin) and, numerically, its north pole
//     (s = sin φ rounding to 1, |x| ~ 1e15 m); 3035's antipode (ρ = 2·R_q in the plane's normalised radius) and
//     beyond; non-finite boxes.
import assert from 'node:assert/strict'
import {PROJECTION_STRINGS} from '../../src/map/projections/worker-index.js'
import {kModel} from '../../geo/distortion_bounds.js'

const model = code => kModel({target: code, source: 'EPSG:3857', coordinate: 'target', definition: c => PROJECTION_STRINGS[c],
  stencil: {step: 25, curvature: .02, k4: 256, accuracy: 1e-6}}).model
// [x, y, [f40, f31, f22, f13, f04]] (∂x^a ∂y^b f, a = 4 − b, per m⁴; f in log2 units), 7 digits
const REFERENCE = {
  'EPSG:3031': [
    [1000000, 2000000, [-9.697894e-26, -3.323933e-25, 9.694088e-26, 3.324003e-25, -9.696837e-26]],
    [-3000000, 4000000, [-1.168143e-26, 7.435771e-27, 1.167718e-26, -7.453955e-27, -1.167082e-26]],
    [600000, 100000, [4.992801e-23, 3.879700e-23, -4.992806e-23, -3.879700e-23, 4.992801e-23]],
    [-2500000, -2500000, [-5.540966e-26, 7.976463e-30, 5.539530e-26, 7.976463e-30, -5.540966e-26]],
    [4500000, -1000000, [1.230686e-26, -1.471235e-26, -1.229201e-26, 1.470439e-26, 1.227281e-26]],
    [-200000, -560000, [1.366588e-23, -6.786891e-23, -1.366593e-23, 6.786891e-23, 1.366588e-23]],
  ],
  'EPSG:3035': [
    [4321000, 3210000, [1.807821e-26, 0, -2.282105e-26, 0, 2.932056e-26]],
    [1950000, 950000, [1.165216e-27, -2.678772e-27, -8.028133e-28, 3.655498e-27, 2.093305e-27]],
    [6850000, 5450000, [-6.701268e-26, -2.482853e-26, 8.552005e-26, 3.214388e-26, -1.066152e-25]],
    [3000000, 5000000, [-2.915281e-26, -1.202940e-25, 3.770933e-26, 1.520548e-25, -4.815864e-26]],
    [6000000, 1500000, [2.475241e-27, 3.711725e-27, -2.634890e-27, -4.881360e-27, 4.171918e-27]],
    [2500000, 4800000, [-3.948144e-26, -5.591234e-26, 5.087889e-26, 7.048712e-26, -6.431800e-26]],
  ],
}
const SLACK = 1e-6 // the reference's 7 digits
for (const [code, rows] of Object.entries(REFERENCE)) {
  const m = model(code)
  for (const [x, y, d] of rows) {
    const top = Math.max(...d.map(Math.abs))
    for (const w of [1, 1e3, 2e4, 3e5]) for (const [u, v] of [[.5, .5], [0, 0], [1, .25]]) {
      const box = [x - u * w, y - v * w, x - u * w + w, y - v * w + w], [lo, hi] = m.cell(box, 'both')
      assert.ok(hi >= top * (1 - SLACK), `${code} (${x}, ${y}) box ${w} m: hi ${hi} < ${top}`)
      assert.ok(lo >= 0 && lo <= top * (1 + SLACK), `${code} (${x}, ${y}) box ${w} m: lo ${lo} > ${top}`)
      if (w === 1) assert.ok(hi <= top * 1.001, `${code} (${x}, ${y}): hi ${hi} on a 1 m box, ${hi / top} × the partials`)
    }
  }
}
const unbounded = (m, box, what) => assert.throws(() => m.cell(box, 'both'), /unbounded/, what)
{
  const m = model('EPSG:3031')
  unbounded(m, [-1, -1, 1, 1], 'the south pole')
  unbounded(m, [0, 0, 10, 10], 'a box at the south pole')
  unbounded(m, [-4.9e6, -4.9e6, 4.9e6, 4.9e6], 'the extent (holds the pole)')
  unbounded(m, [1e15, 0, 1.1e15, 1e8], 'the north pole, numerically')
  unbounded(m, [0, 0, Infinity, 1], 'an infinite box')
  assert.ok(m.cell([-1e3, 5e5, 1e3, 5.1e5], 'both')[1] < 1e-21, 'inside the 85.05° hole: the analytic extension, bounded')
}
{
  const m = model('EPSG:3035'), x = 4321000, y = 3210000
  unbounded(m, [x + 1.28e7, y - 1e3, x + 1.2801e7, y + 1e3], 'beyond the antipode circle')
  unbounded(m, [x + 1.27e7, y - 1e3, x + 1.28e7, y + 1e3], 'across the antipode circle')
  unbounded(m, [NaN, 0, 1, 1], 'a NaN box')
  const near = m.cell([x + 1.274e7, y - 1e3, x + 1.274e7 + 1e3, y + 1e3], 'both')[1], far = m.cell([x + 1e7, y - 1e3, x + 1e7 + 1e3, y + 1e3], 'both')[1]
  assert.ok(near > 1e5 * far, 'K grows toward the antipode')
}
console.log('distortion bounds: ok')
