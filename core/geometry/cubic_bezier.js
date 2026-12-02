/**
 * Cubic Bézier curves stored flat: [x0, y0, x1, y1, x2, y2, x3, y3], with
 * (x0, y0) and (x3, y3) the endpoints and the middle pairs the control points.
 */
export class CubicBezier {
  /** The point of curve `c` at parameter `t` in [0, 1]. */
  static point(c, t) {
    const u = 1 - t
    return [0, 1].map(i => u ** 3 * c[i] + 3 * u * u * t * c[i + 2] + 3 * u * t * t * c[i + 4] + t ** 3 * c[i + 6])
  }

  /**
   * Cubics through a polyline. Shared Hermite derivatives give C1 joins,
   * also across the closure of a closed (possibly periodic) path, whose last
   * point repeats the first one shifted by the period. Short handles (a
   * quarter of the shorter neighbouring segment) limit overshoot.
   */
  static smooth(points, closed) {
    const last = points.length - 1
    const delta = [points[last][0] - points[0][0], points[last][1] - points[0][1]]
    const tangent = i => {
      const p = points[i]
      const before = i ? points[i - 1] : closed ? [points[last - 1][0] - delta[0], points[last - 1][1] - delta[1]] : p
      const after = i < last ? points[i + 1] : closed ? [points[1][0] + delta[0], points[1][1] + delta[1]] : p
      const dx = after[0] - before[0], dy = after[1] - before[1], length = Math.hypot(dx, dy)
      const scale = length
        ? Math.min(Math.hypot(p[0] - before[0], p[1] - before[1]) || Infinity, Math.hypot(after[0] - p[0], after[1] - p[1]) || Infinity) / length * .25
        : 0
      return [dx * scale, dy * scale]
    }
    const curves = []
    let t0 = tangent(0)
    for (let i = 0; i < last; i++) {
      const a = points[i], b = points[i + 1], t1 = tangent(i + 1)
      curves.push([a[0], a[1], a[0] + t0[0], a[1] + t0[1], b[0] - t1[0], b[1] - t1[1], b[0], b[1]])
      t0 = t1
    }
    return curves
  }
}
