/**
 * Cubic Bézier curves stored flat: [x0, y0, x1, y1, x2, y2, x3, y3], with
 * (x0, y0) and (x3, y3) the endpoints and the middle pairs the control points.
 */
export class BezierCurve {
  /** The point of curve `c` at parameter `t` in [0, 1]. */
  static point(c, t) {
    const u = 1 - t
    return [0, 1].map(i => u ** 3 * c[i] + 3 * u * u * t * c[i + 2] + 3 * u * t * t * c[i + 4] + t ** 3 * c[i + 6])
  }

  /** The derivative [dx, dy] of curve `c` at parameter `t`. */
  static derivative(c, t) {
    const u = 1 - t
    return [
      3 * (u * u * (c[2] - c[0]) + 2 * u * t * (c[4] - c[2]) + t * t * (c[6] - c[4])),
      3 * (u * u * (c[3] - c[1]) + 2 * u * t * (c[5] - c[3]) + t * t * (c[7] - c[5])),
    ]
  }
}
