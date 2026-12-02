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

  /**
   * One cubic from its ends and end tangents: from point `a` leaving along
   * unit vector `u` with handle length `h`, to point `b` arriving along
   * unit vector `v` with handle length `k`.
   */
  static fromTangents(a, u, h, b, v, k) {
    return new BezierPath([...a, a[0] + u[0] * h, a[1] + u[1] * h, b[0] - v[0] * k, b[1] - v[1] * k, ...b])
  }

  /** The cubic Bernstein weights at t: of the start, the two handles and the end. */
  static basis(t) {
    return [(1 - t) ** 3, 3 * (1 - t) ** 2 * t, 3 * (1 - t) * t * t, t ** 3]
  }

  /**
   * Cubics `a` then `b` (flat, `a` ending where `b` starts) with the handles
   * at their join made collinear: both turned to the bisecting direction,
   * the shorter one's length kept, rounded to the coordinates' precision
   * there (so the join stays collinear once stored). Copies [a, b], or null
   * when the join is already straight (or a handle is degenerate).
   */
  static alignJoin(a, b) {
    const u = [a[6] - a[4], a[7] - a[5]], v = [b[2] - b[0], b[3] - b[1]], n = Math.hypot(...u), m = Math.hypot(...v)
    if (!(n && m && (u[0] * v[0] + u[1] * v[1]) / (n * m) < .999999)) return null
    const dx = u[0] / n + v[0] / m, dy = u[1] / n + v[1] / m, f = Math.min(n, m) / Math.hypot(dx, dy)
    const grid = 2 ** (Math.floor(Math.log2(Math.max(Math.abs(a[6]), Math.abs(a[7]), Math.abs(b[0]), Math.abs(b[1]), Number.MIN_VALUE))) - 51)
    const rx = Math.round(dx * f / grid) * grid, ry = Math.round(dy * f / grid) * grid
    const ac = a.slice(), bc = b.slice()
    ac[4] = ac[6] - rx
    ac[5] = ac[7] - ry
    bc[2] = b[0] + rx
    bc[3] = b[1] + ry
    return [ac, bc]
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

  /** Every curve, as its own flat array (copies). */
  *curves() {
    for (let i = 0; i < this.count; i++) yield this.curve(i)
  }

  /** Whether curve i's points are all finite. */
  finite(i) {
    const p = this.points
    for (let k = 6 * i; k < 6 * i + 8; k++) if (!Number.isFinite(p[k])) return false
    return true
  }

  /** [minX, minY, maxX, maxY] of curve i's points (the curve lies within). */
  curveBounds(i) {
    const p = this.points, k = 6 * i
    return [Math.min(p[k], p[k + 2], p[k + 4], p[k + 6]), Math.min(p[k + 1], p[k + 3], p[k + 5], p[k + 7]), Math.max(p[k], p[k + 2], p[k + 4], p[k + 6]), Math.max(p[k + 1], p[k + 3], p[k + 5], p[k + 7])]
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
