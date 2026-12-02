import {CubicBezier} from '../../geometry/cubic-bezier.js'
import {ContourBudgetError} from '../../errors.js'

const finite = Number.isFinite

/**
 * Corrects a smoothed contour towards its level. Each cubic is probed at a
 * few parameters; where the field is off by more than the tolerance, a point
 * is moved onto the level by Newton steps along the field's gradient and
 * inserted as a new vertex. Repeats up to five rounds.
 */
export class ContourPolisher {
  /**
   * @param points the contour's vertices; corrected vertices are inserted in place
   * @param closed whether the path is closed
   * @param level the contour level
   * @param options.sample (x, y) → field value
   * @param options.steps levels per zoom, which scales the tolerance
   * @param options.maxVertices budget: exceeding it throws ContourBudgetError
   * @returns the cubics (CubicBezier layout)
   */
  static polish(points, closed, level, {sample, steps = 4, maxVertices = 16384, tolerance = .025} = {}) {
    let curves
    for (let round = 0; round < 5; round++) {
      curves = CubicBezier.smooth(points, closed)
      const additions = []
      for (let i = 0; i < curves.length; i++) {
        const c = curves[i]
        let worst = 0, at = .5
        for (const t of [.2, .4, .6, .8]) {
          const p = CubicBezier.point(c, t), v = sample(...p), error = Math.abs(v - level)
          if (finite(v) && error > worst) { worst = error; at = t }
        }
        if (worst <= tolerance * .25 / steps) continue
        const origin = CubicBezier.point(c, at), length = Math.hypot(c[6] - c[0], c[7] - c[1])
        const h = Math.max(length * .02, Number.EPSILON * 2)
        let p = origin.slice(), ok = false
        for (let j = 0; j < 16; j++) {
          const v = sample(...p), e = v - level
          if (!finite(v)) break
          if (Math.abs(e) < tolerance * .025 / steps) { ok = true; break }
          const gx = (sample(p[0] + h, p[1]) - sample(p[0] - h, p[1])) / (2 * h)
          const gy = (sample(p[0], p[1] + h) - sample(p[0], p[1] - h)) / (2 * h)
          const norm = gx * gx + gy * gy
          if (!(norm > 0) || !finite(norm)) break
          const factor = Math.min(1, length * .5 / (Math.abs(e) / Math.sqrt(norm)))
          p = [p[0] - factor * e * gx / norm, p[1] - factor * e * gy / norm]
          if (Math.hypot(p[0] - origin[0], p[1] - origin[1]) > length) break
        }
        if (ok) additions.push([i, p])
      }
      if (!additions.length) return curves
      if (points.length + additions.length > maxVertices) throw new ContourBudgetError('Curve correction budget exhausted')
      for (let j = additions.length - 1; j >= 0; j--) {
        const [i, p] = additions[j]
        points.splice(i + 1, 0, p)
      }
    }
    return CubicBezier.smooth(points, closed)
  }
}
