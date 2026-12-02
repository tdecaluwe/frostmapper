const area = (u, v) => u.length === 2
  ? Math.abs(u[0] * v[1] - u[1] * v[0])
  : Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0])
const finite = q => q !== null && q.every(Number.isFinite)

/**
 * The local area scale of a map from a plane into R² or R³, from map
 * evaluations only (finite differences, no derivative functions).
 */
export class AreaScale {
  /**
   * ½·log2 of the area element of `map` at `point`, or null where it is
   * undefined. The stencil shrinks where the map bends within it (curvature
   * relative to the step), and at a fold or cut it tries one-sided quadrants
   * and keeps the straightest. Output x is unwrapped by `worldWidth` for
   * periodic planes.
   */
  static at(point, {map, step, worldWidth = 0, maxRefinements = 12, curvatureTolerance = .02}) {
    const center = map(point)
    if (!finite(center)) return null
    const n = center.length
    const at = (dx, dy) => {
      const q = map([point[0] + dx, point[1] + dy])
      if (!finite(q)) return null
      if (worldWidth > 0) q[0] -= Math.round((q[0] - center[0]) / worldWidth) * worldWidth
      return q
    }
    const sub = (a, b) => { const r = new Array(n); for (let i = 0; i < n; i++) r[i] = a[i] - b[i]; return r }
    const bend = (a, b, c) => { let s = 0; for (let i = 0; i < n; i++) { const d = a[i] + c[i] - 2 * b[i]; s += d * d } return Math.sqrt(s) }
    const norm = v => Math.sqrt(v.reduce((s, x) => s + x * x, 0))
    let h = step, last = null
    for (let round = 0; round <= maxRefinements; round++) {
      const xm = at(-h, 0), xp = at(h, 0), ym = at(0, -h), yp = at(0, h)
      let curvature = Infinity
      if (xm && xp && ym && yp) {
        const u = sub(xp, xm), v = sub(yp, ym)
        curvature = Math.max(bend(xm, center, xp) / (norm(u) || Number.MIN_VALUE), bend(ym, center, yp) / (norm(v) || Number.MIN_VALUE))
        const a = area(u, v) / (4 * h * h)
        last = a > 1e-300 && Number.isFinite(a) ? Math.log2(a) / 2 : null
        if (curvature <= curvatureTolerance) return last
      }
      // One-sided quadrants (second order) for a stencil straddling a fold.
      let best = null, bestBend = Infinity
      const side = [[xm, at(-2 * h, 0), -1], [xp, at(2 * h, 0), 1]], up = [[ym, at(0, -2 * h), -1], [yp, at(0, 2 * h), 1]]
      for (const [a, aa, sx] of side) for (const [b, bb, sy] of up) {
        if (!a || !aa || !b || !bb) continue
        const corner = at(sx * h, sy * h)
        if (!corner) continue
        const na = norm(sub(a, center)), nb = norm(sub(b, center)), mixed = norm(sub(sub(corner, a), sub(b, center)))
        const k = Math.max(bend(aa, a, center) / (na || Number.MIN_VALUE), bend(bb, b, center) / (nb || Number.MIN_VALUE), mixed / (Math.min(na, nb) || Number.MIN_VALUE))
        if (k < bestBend) {
          const u = new Array(n), v = new Array(n)
          for (let i = 0; i < n; i++) {
            u[i] = sx * (-3 * center[i] + 4 * a[i] - aa[i]) / (2 * h)
            v[i] = sy * (-3 * center[i] + 4 * b[i] - bb[i]) / (2 * h)
          }
          const s = area(u, v)
          if (s > 1e-300 && Number.isFinite(s)) { best = Math.log2(s) / 2; bestBend = k }
        }
      }
      if (best !== null && bestBend <= curvatureTolerance) return best
      const next = h * (Number.isFinite(curvature) ? Math.max(.05, Math.min(.5, curvatureTolerance / curvature)) : .125)
      // A stencil that keeps leaving the domain (a corner of two domain
      // boundaries) stops at a thousandth of the base step: below it,
      // differences of large coordinates are rounding noise. A bending
      // stencil (a true singularity such as a cone point) may shrink further.
      if (!Number.isFinite(curvature) && next < step * 1e-3) return last
      if (next <= 16 * Number.EPSILON * Math.max(1, Math.abs(point[0]), Math.abs(point[1]))) return last
      h = next
    }
    return last
  }
}
