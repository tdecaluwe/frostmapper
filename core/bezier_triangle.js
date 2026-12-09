/**
 * A cubic Bézier triangle from Hermite data: over a triangle P (three points
 * [x, y]) with, at each vertex, the value and gradient D = [f, ∂f/∂x, ∂f/∂y]
 * (per unit of P's coordinates).
 *
 * The edges are the cubic Hermite curves between their two vertices, so two
 * triangles sharing an edge (and its vertices' data) meet exactly. The centre
 * control point is free: controls() sets the one that reproduces every
 * quadratic (Farin's choice; error O(size³) for a smooth field), through()
 * the one through a known value at an interior point, which reproduces
 * every cubic (error O(size⁴)).
 *
 * Control points (10, in this order): b300 b030 b003 b210 b201 b120 b021
 * b102 b012 b111, i.e. the vertex values, the edge points next to vertex 0,
 * 1, 2 (towards the next and the other vertex), the centre.
 */
export class BezierTriangle {
  /**
   * BezierSurface.at()'s test that a point is in a stored piece: each
   * barycentric ≥ −SELECT (rounding; the builder charges the extrapolation
   * it allows).
   */
  static SELECT = 2 ** -40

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

  /**
   * Sets the centre control point so that the patch takes `value` at the
   * interior barycentric point (l0, l1, l2): any interior point makes the
   * patch exact for cubics.
   */
  static through(c, l0, l1, l2, value) {
    c[9] = 0
    c[9] = (value - BezierTriangle.evaluate(c, l0, l1, l2)) / (6 * l0 * l1 * l2)
    return c
  }

  /** The value at barycentric coordinates (l0, l1, l2) of control points c (from `offset`). */
  static evaluate(c, l0, l1, l2, offset = 0) {
    const o = offset
    return c[o] * l0 * l0 * l0 + c[o + 1] * l1 * l1 * l1 + c[o + 2] * l2 * l2 * l2
      + 3 * (c[o + 3] * l0 * l0 * l1 + c[o + 4] * l0 * l0 * l2 + c[o + 5] * l1 * l1 * l0 + c[o + 6] * l1 * l1 * l2 + c[o + 7] * l2 * l2 * l0 + c[o + 8] * l2 * l2 * l1)
      + 6 * c[o + 9] * l0 * l1 * l2
  }

  // --- As BezierSurface stores a piece (format v5) ------------------------
  // Its corners' data [f, ∂x, ∂y] are read from arrays (A at a, B at b, C at
  // c); (ex, ey), (fx, fy), (gx, gy) are its edges 0→1, 0→2, 1→2. Its centre
  // is stored as a residual from the prediction below (Farin's centre, the
  // one that reproduces quadratics, from the edge controls as read): the
  // builder and at() take it from this one function, so they agree to the
  // bit (JavaScript's arithmetic is IEEE double, never contracted).

  /** The stored piece's centre prediction. */
  static storedPrediction(A, a, B, b, C, c, ex, ey, fx, fy, gx, gy) {
    const f0 = A[a], f1 = B[b], f2 = C[c]
    const b210 = f0 + (A[a + 1] * ex + A[a + 2] * ey) / 3, b201 = f0 + (A[a + 1] * fx + A[a + 2] * fy) / 3
    const b120 = f1 - (B[b + 1] * ex + B[b + 2] * ey) / 3, b021 = f1 + (B[b + 1] * gx + B[b + 2] * gy) / 3
    const b102 = f2 - (C[c + 1] * fx + C[c + 2] * fy) / 3, b012 = f2 - (C[c + 1] * gx + C[c + 2] * gy) / 3
    return (b210 + b201 + b120 + b021 + b102 + b012) / 4 - (f0 + f1 + f2) / 6
  }

  /**
   * The stored piece's value at barycentrics (l0, l1, l2): its centre the
   * prediction plus `residual` (k = 1), or `residual` itself (k = 0: the
   * data before v5, which stored the centre).
   */
  static storedValue(A, a, B, b, C, c, ex, ey, fx, fy, gx, gy, residual, k, l0, l1, l2) {
    const f0 = A[a], f1 = B[b], f2 = C[c]
    const b210 = f0 + (A[a + 1] * ex + A[a + 2] * ey) / 3, b201 = f0 + (A[a + 1] * fx + A[a + 2] * fy) / 3
    const b120 = f1 - (B[b + 1] * ex + B[b + 2] * ey) / 3, b021 = f1 + (B[b + 1] * gx + B[b + 2] * gy) / 3
    const b102 = f2 - (C[c + 1] * fx + C[c + 2] * fy) / 3, b012 = f2 - (C[c + 1] * gx + C[c + 2] * gy) / 3
    // (storedPrediction()'s expression: the same operations, the same bits.)
    const centre = k ? (b210 + b201 + b120 + b021 + b102 + b012) / 4 - (f0 + f1 + f2) / 6 + residual : residual
    return f0 * l0 * l0 * l0 + f1 * l1 * l1 * l1 + f2 * l2 * l2 * l2
      + 3 * (b210 * l0 * l0 * l1 + b201 * l0 * l0 * l2 + b120 * l1 * l1 * l0 + b021 * l1 * l1 * l2 + b102 * l2 * l2 * l0 + b012 * l2 * l2 * l1)
      + 6 * centre * l0 * l1 * l2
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

