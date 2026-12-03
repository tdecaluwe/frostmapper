/**
 * A cubic Bézier triangle from Hermite data: over a triangle P (three points
 * [x, y]) with, at each vertex, the value and gradient D = [f, ∂f/∂x, ∂f/∂y]
 * (per unit of P's coordinates).
 *
 * The edges are the cubic Hermite curves between their two vertices, so two
 * triangles sharing an edge (and its vertices' data) meet exactly. The centre
 * control point is free: controls() sets the one that reproduces every
 * quadratic (Farin's choice; error O(size³) for a smooth field), centre()
 * the one through a known value at the centroid, which reproduces every
 * cubic (error O(size⁴)).
 *
 * Control points (10, in this order): b300 b030 b003 b210 b201 b120 b021
 * b102 b012 b111, i.e. the vertex values, the edge points next to vertex 0,
 * 1, 2 (towards the next and the other vertex), the centre.
 *
 * Fitting and certifying (fit): to leading order, what a field f differs
 * from the patch is a combination of six functions, the same for every
 * triangle in barycentric coordinates (the construction is affine
 * invariant): the centre's bump 6·l0·l1·l2, and the interpolation errors of
 * the five quartic monomials (three of them nonzero on the edges, two only
 * inside). The field's values at the six CHECKS (the edge midpoints and the
 * points halfway from each vertex to the opposite midpoint) determine the
 * combination: fit() moves the centre by the bump's share, which makes the
 * patch exact for cubics, and returns the largest remaining error over the
 * triangle. That is the error itself to leading order; fewer checks cannot
 * see every error (with the edge midpoints alone, l0·l1·l2·(l0 − l1) is
 * invisible).
 */
export class BezierTriangle {
  /** The control points over P from vertex data D (into `out`, a 10-array). */
  static controls(P, D, out = new Float64Array(10)) {
    const along = (i, j) => (D[i][1] * (P[j][0] - P[i][0]) + D[i][2] * (P[j][1] - P[i][1])) / 3
    const f0 = D[0][0], f1 = D[1][0], f2 = D[2][0]
    const b210 = f0 + along(0, 1), b201 = f0 + along(0, 2), b120 = f1 + along(1, 0)
    const b021 = f1 + along(1, 2), b102 = f2 + along(2, 0), b012 = f2 + along(2, 1)
    const E = (b210 + b201 + b120 + b021 + b102 + b012) / 6
    out[0] = f0; out[1] = f1; out[2] = f2
    out[3] = b210; out[4] = b201; out[5] = b120; out[6] = b021; out[7] = b102; out[8] = b012
    out[9] = E + (E - (f0 + f1 + f2) / 3) / 2
    return out
  }

  /** The barycentric points whose field values fit() takes, in its order. */
  static CHECKS = [[0, .5, .5], [.5, 0, .5], [.5, .5, 0], [.5, .25, .25], [.25, .5, .25], [.25, .25, .5]]

  /**
   * Fits control points c (from controls()) to the field's residuals at the
   * CHECKS (field value − patch value): moves the centre, returns the
   * largest error left over the triangle (to leading order).
   */
  static fit(c, residuals) {
    const r = residuals, a = SOLVE
    c[9] += a[0] * r[0] + a[1] * r[1] + a[2] * r[2] + a[3] * r[3] + a[4] * r[4] + a[5] * r[5]
    const a1 = dot(a, 6, r), a2 = dot(a, 12, r), a3 = dot(a, 18, r), a4 = dot(a, 24, r), a5 = dot(a, 30, r)
    let worst = 0
    for (let i = 0; i < MODES.length; i += 5) {
      const e = Math.abs(a1 * MODES[i] + a2 * MODES[i + 1] + a3 * MODES[i + 2] + a4 * MODES[i + 3] + a5 * MODES[i + 4])
      if (e > worst) worst = e
    }
    return worst * GRID_MARGIN
  }

  /**
   * How much fit()'s estimate can move per unit of independent error in the
   * residuals (noise in the field's values): the certificate cannot be
   * finer than this times the field's noise.
   */
  static get NOISE_GAIN() {
    return NOISE_GAIN
  }

  /** Sets the centre control point so that the patch takes `value` at the centroid. */
  static centre(c, value) {
    c[9] = (27 * value - c[0] - c[1] - c[2] - 3 * (c[3] + c[4] + c[5] + c[6] + c[7] + c[8])) / 6
    return c
  }

  /** The value at barycentric coordinates (l0, l1, l2) of control points c (from `offset`). */
  static evaluate(c, l0, l1, l2, offset = 0) {
    const o = offset
    return c[o] * l0 * l0 * l0 + c[o + 1] * l1 * l1 * l1 + c[o + 2] * l2 * l2 * l2
      + 3 * (c[o + 3] * l0 * l0 * l1 + c[o + 4] * l0 * l0 * l2 + c[o + 5] * l1 * l1 * l0 + c[o + 6] * l1 * l1 * l2 + c[o + 7] * l2 * l2 * l0 + c[o + 8] * l2 * l2 * l1)
      + 6 * c[o + 9] * l0 * l1 * l2
  }

  /**
   * The barycentric coordinates of (x, y) in the triangle with corners
   * (x0, y0), (x1, y1), (x2, y2), into `out` [l0, l1, l2].
   */
  static barycentric(x0, y0, x1, y1, x2, y2, x, y, out = [0, 0, 0]) {
    const det = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0)
    const l1 = ((x - x0) * (y2 - y0) - (x2 - x0) * (y - y0)) / det
    const l2 = ((x1 - x0) * (y - y0) - (x - x0) * (y1 - y0)) / det
    out[0] = 1 - l1 - l2; out[1] = l1; out[2] = l2
    return out
  }
}

const dot = (a, offset, r) => a[offset] * r[0] + a[offset + 1] * r[1] + a[offset + 2] * r[2] + a[offset + 3] * r[3] + a[offset + 4] * r[4] + a[offset + 5] * r[5]

// The six residual functions on the reference triangle (0,0), (1,0), (0,1):
// the centre's bump, then the interpolation errors of x⁴, x³y, x²y², xy³, y⁴.
const REFERENCE = [[0, 0], [1, 0], [0, 1]]
const RESIDUALS = [l => 6 * l[0] * l[1] * l[2], ...[[4, 0], [3, 1], [2, 2], [1, 3], [0, 4]].map(([a, b]) => {
  const f = (x, y) => x ** a * y ** b
  const c = BezierTriangle.controls(REFERENCE, REFERENCE.map(([x, y]) => [f(x, y), a ? a * x ** (a - 1) * y ** b : 0, b ? b * x ** a * y ** (b - 1) : 0]))
  return l => f(l[1], l[2]) - BezierTriangle.evaluate(c, ...l)
})]
// SOLVE (6×6, row-major): residuals at the CHECKS → the six coefficients.
const SOLVE = (() => {
  const n = 6, m = BezierTriangle.CHECKS.map((l, i) => [...RESIDUALS.map(e => e(l)), ...Array.from({length: n}, (_, j) => +(i === j))])
  for (let i = 0; i < n; i++) {
    let p = i
    for (let k = i + 1; k < n; k++) if (Math.abs(m[k][i]) > Math.abs(m[p][i])) p = k
    ;[m[i], m[p]] = [m[p], m[i]]
    const d = m[i][i]
    for (let j = 0; j < 2 * n; j++) m[i][j] /= d
    for (let k = 0; k < n; k++) if (k !== i) { const f = m[k][i]; for (let j = 0; j < 2 * n; j++) m[k][j] -= f * m[i][j] }
  }
  return Float64Array.from(m.flatMap(row => row.slice(n)))
})()
// The five quartic error modes on a grid of the triangle (step 1/GRID), for
// the maximum; GRID_MARGIN covers the maximum falling between grid points
// (measured: the finest-grid maximum is within 2% of this grid's).
const GRID = 16, GRID_MARGIN = 1.02
const MODES = (() => {
  const out = []
  for (let i = 0; i <= GRID; i++) for (let j = 0; i + j <= GRID; j++) {
    const l = [1 - (i + j) / GRID, i / GRID, j / GRID]
    for (let k = 1; k < 6; k++) out.push(RESIDUALS[k](l))
  }
  return Float64Array.from(out)
})()
// max over the triangle of Σ_j |Σ_k mode_k · SOLVE[k][j]|.
const NOISE_GAIN = (() => {
  let gain = 0
  for (let i = 0; i < MODES.length; i += 5) {
    let sum = 0
    for (let j = 0; j < 6; j++) {
      let v = 0
      for (let k = 1; k < 6; k++) v += MODES[i + k - 1] * SOLVE[6 * k + j]
      sum += Math.abs(v)
    }
    gain = Math.max(gain, sum)
  }
  return gain * GRID_MARGIN
})()
