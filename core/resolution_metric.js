const finite = Number.isFinite

/**
 * Resolution metrics: how long a plane step is, in display units (pixels,
 * say), where and for which value. A metric is a function
 * metric(point, value) → [a, b, c], the symmetric tensor M = [[a, b], [b, c]]
 * at a plane point for a field value there: a step v is √(vᵀMv) units long.
 * M = 0: no detail is needed there (at that value); null, or anything not
 * finite: unknown (refined as if infinitely fine).
 *
 * Optional properties of a metric:
 * - levels [lo, hi]: the values at which detail is ever needed (a contour
 *   ladder); a cell whose values (± tolerance) miss them needs none, values
 *   above hi are measured at hi;
 * - plainPixels: the metric is plain() of that many pixels (constant, the
 *   extent's axes each that long): a builder may measure it on its grid
 *   exactly.
 *
 * BezierSurface's `resolution` is in these units.
 */
export class ResolutionMetric {
  /** A field without a metric is seen with its extent this many pixels wide. */
  static PLAIN_PIXELS = 4096

  /** The constant metric that sees `extent` `pixels` long along each axis. */
  static plain(extent, pixels = ResolutionMetric.PLAIN_PIXELS) {
    const kx = pixels / (extent[2] - extent[0]), ky = pixels / (extent[3] - extent[1]), M = [kx * kx, 0, ky * ky]
    const metric = () => M
    metric.plainPixels = pixels
    return metric
  }

  /**
   * JᵀJ of a point map (plane → R² or R³) by finite differences: point →
   * [a, b, c], or null where the map fails at the point. Per axis, the
   * central difference where both sides map and agree (their one-sided
   * differences within `agree` of each other, relatively); else the longer
   * one-sided difference (a fold, a seam or a domain edge between them: the
   * safe side). x of the images is unwrapped by worldWidth (a seam inside
   * the stencil). `step`: the difference step, plane units.
   */
  static pointMap(map, {step, worldWidth = 0, agree = .1} = {}) {
    if (!(step > 0)) throw Error('A point map metric requires a positive step')
    const image = p => {
      let q
      try { q = map(p) } catch { return null }
      return q && q.every(finite) ? q : null
    }
    return point => {
      const c = image(point)
      if (!c) return null
      const n = c.length
      const lift = q => {
        if (q && worldWidth > 0) q[0] -= Math.round((q[0] - c[0]) / worldWidth) * worldWidth
        return q
      }
      const column = (dx, dy) => {
        const p = lift(image([point[0] + dx, point[1] + dy])), m = lift(image([point[0] - dx, point[1] - dy]))
        const f = p && new Array(n), b = m && new Array(n)
        for (let i = 0; i < n; i++) { if (f) f[i] = (p[i] - c[i]) / step; if (b) b[i] = (c[i] - m[i]) / step }
        if (!f && !b) return null
        if (!f || !b) return f ?? b
        let d = 0, nf = 0, nb = 0
        for (let i = 0; i < n; i++) { d += (f[i] - b[i]) ** 2; nf += f[i] ** 2; nb += b[i] ** 2 }
        if (Math.sqrt(d) <= agree * Math.sqrt(Math.max(nf, nb))) return f.map((x, i) => (x + b[i]) / 2)
        return nf >= nb ? f : b
      }
      const u = column(step, 0), v = column(0, step)
      if (!u || !v) return null
      let a = 0, b = 0, cc = 0
      for (let i = 0; i < n; i++) { a += u[i] * u[i]; b += u[i] * v[i]; cc += v[i] * v[i] }
      return [a, b, cc]
    }
  }
}
