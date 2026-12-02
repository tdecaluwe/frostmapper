/**
 * A continuous chain of cubic Bézier curves, its points stored flat and
 * shared at the joins:
 *
 *   [x0, y0,  a1, b1,  c1, d1,  x1, y1,  a2, b2,  c2, d2,  x2, y2, …]
 *
 * curve i runs from point 3i to point 3i + 3, its two handles in between:
 * n curves take 3n + 1 points. One curve's flat array [x0, y0, x1, y1, x2,
 * y2, x3, y3] is a path of length 1. A path whose last point is its first
 * is closed.
 *
 * The points are a plain array (structured-cloneable, JSON-safe), used in
 * place: the path is a handle on them.
 */
export class BezierPath {
  /** @param points the flat points (6n + 2 numbers), used in place */
  constructor(points = []) {
    if (points.length && (points.length - 2) % 6) throw Error('A BezierPath needs 6n + 2 coordinates')
    this.points = points
  }

  /** The path through `curves` (flat, 8 numbers each), each starting where the previous one ends. */
  static fromCurves(curves) {
    const points = curves.length ? curves[0].slice() : []
    for (let i = 1; i < curves.length; i++) {
      const c = curves[i]
      if (c[0] !== points.at(-2) || c[1] !== points.at(-1)) throw Error('BezierPath curves must join')
      points.push(c[2], c[3], c[4], c[5], c[6], c[7])
    }
    return new BezierPath(points)
  }

  /** The number of curves. */
  get count() {
    return this.points.length ? (this.points.length - 2) / 6 : 0
  }

  /** Whether the path ends where it starts. */
  get closed() {
    const p = this.points
    return p.length > 2 && p.at(-2) === p[0] && p.at(-1) === p[1]
  }

  /** Curve i, as its own flat array (a copy). */
  curve(i) {
    return this.points.slice(6 * i, 6 * i + 8)
  }

  /** The point of curve i at parameter t in [0, 1]. */
  point(i, t) {
    const c = this.points, k = 6 * i, u = 1 - t
    return [
      u ** 3 * c[k] + 3 * u * u * t * c[k + 2] + 3 * u * t * t * c[k + 4] + t ** 3 * c[k + 6],
      u ** 3 * c[k + 1] + 3 * u * u * t * c[k + 3] + 3 * u * t * t * c[k + 5] + t ** 3 * c[k + 7],
    ]
  }

  /** The derivative [dx, dy] of curve i at parameter t. */
  derivative(i, t) {
    const c = this.points, k = 6 * i, u = 1 - t
    return [
      3 * (u * u * (c[k + 2] - c[k]) + 2 * u * t * (c[k + 4] - c[k + 2]) + t * t * (c[k + 6] - c[k + 4])),
      3 * (u * u * (c[k + 3] - c[k + 1]) + 2 * u * t * (c[k + 5] - c[k + 3]) + t * t * (c[k + 7] - c[k + 5])),
    ]
  }

  /** Points of every curve at t = 0, 1/n, …, 1 (joins appear twice). */
  *samples(n = 16) {
    for (let i = 0; i < this.count; i++) for (let j = 0; j <= n; j++) yield this.point(i, j / n)
  }

  /** Reverses the direction of travel, in place. */
  reverse() {
    const p = this.points
    for (let i = 0, j = p.length - 2; i < j; i += 2, j -= 2) {
      [p[i], p[j]] = [p[j], p[i]];
      [p[i + 1], p[j + 1]] = [p[j + 1], p[i + 1]]
    }
    return this
  }

  /** [minX, minY, maxX, maxY] of the points, handles included (the curves lie within). */
  get bounds() {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    const p = this.points
    for (let i = 0; i < p.length; i += 2) {
      minX = Math.min(minX, p[i]); maxX = Math.max(maxX, p[i])
      minY = Math.min(minY, p[i + 1]); maxY = Math.max(maxY, p[i + 1])
    }
    return [minX, minY, maxX, maxY]
  }

  /** A copy shifted by dx. */
  shifted(dx) {
    return new BezierPath(this.points.map((v, i) => i % 2 ? v : v + dx))
  }
}
