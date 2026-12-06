import {AbstractField} from '../core/abstract_field.js'
import {DistortionSmoothness} from './distortion_smoothness.js'
import {Wgs84} from './wgs84.js'

// Definitions the caller need not supply: geographic coordinates, and the
// ellipsoid as a side (ground).
const BUILT_IN = {'EPSG:4326': '+proj=longlat +datum=WGS84 +no_defs', ground: 'ground:wgs84-ecef-area'}
const definition = (strings, code) => strings[code] ?? BUILT_IN[code]
const finite = q => q !== null && q.every(Number.isFinite)
const inside = (p, extent, periodic) => !extent || p[1] >= extent[1] && p[1] <= extent[3] && (periodic || p[0] >= extent[0] && p[0] <= extent[2])
const width = projection => { const e = projection.getExtent(); return projection.canWrapX() && e ? e[2] - e[0] : 0 }
const box = e => Math.max(e[2] - e[0], e[3] - e[1])
const area = (u, v) => u.length === 2
  ? Math.abs(u[0] * v[1] - u[1] * v[0])
  : Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0])

/**
 * How many zoom levels a tile source is from a view, at each point: the
 * local linear scale between the view (target) and the source, from
 * transform evaluations only. At a point p of the coordinate plane C it is
 * ½·log2(area element of m at p), where m maps C into the other space O: a
 * projected plane (R²) or the ellipsoid embedded in R³ (ground). One unit
 * is one zoom level.
 *
 *   source coordinates (C = source, O = target): −½·log2 area(dT/dS)
 *   target coordinates (C = target, O = source): +½·log2 area(dS/dT)
 *   ground            (C = target, O = ECEF):    +½·log2 area(dX/dT)
 *                                                 = log2(metres per unit)
 *
 * Differences are always taken with FORWARD transforms, which are precise
 * everywhere; inverses only locate a point (they lose precision near
 * singular points, where neighbouring target points can come back as the
 * same source point).
 *
 *   source coordinates: stencil in the source plane, mapped to the target.
 *     Any finite image counts, but only where the view can show it: views
 *     are clamped to their extent (wrapped views in y only).
 *   target coordinates: the point's source position q (one inverse, checked
 *     by a round trip: one sheet of the inverse), then the source-coordinate
 *     stencil at q. The field is a property of the point, so this is the
 *     same value, with det(dS/dT) = 1/det(dT/dS).
 *   ground: the point's lon/lat, then stencils in lon/lat for both the
 *     ellipsoid (ECEF, R³) and the target; their ratio is the ground scale.
 *     Near a pole the stencil is taken in the target plane instead.
 *
 * Its plane is the coordinate projection's extent; patches are seen in the
 * target projection. Its data (the projection codes and their definitions)
 * rebuilds it on another worker, from the worker's projections.
 *
 * Projections are any objects with getExtent(), canWrapX() and getCode()
 * (OpenLayers projections qualify); `source` may also be
 * DistortionField.GROUND. `transforms(from, to)` returns a transform
 * function (point, output, dimension) → point (OpenLayers' getTransform
 * qualifies); 'EPSG:4326' must be accepted as geographic coordinates.
 */
export class DistortionField extends AbstractField {
  static MODULE = import.meta.url
  static TYPE = 'distortion-field'
  static VERSION = 1
  /** The ellipsoid as the source side: a field of ground scale. */
  static GROUND = 'ground'
  /** Within this many degrees of a pole the lon/lat chart degenerates. */
  static POLAR = .1
  /** The largest bend a stencil is accepted with (areaScale()'s curvatureTolerance). */
  static STENCIL_CURVATURE = .02

  #sample
  #definitions

  /**
   * @param target the view projection
   * @param source the tile source projection, or DistortionField.GROUND
   * @param options.coordinate 'target' or 'source': the plane (ground: always target)
   * @param options.transforms (from, to) → transform function
   * @param options.definitions PROJ strings by code: the field's identity (toData)
   * @param options.relativeStep, step the stencil: relative to the plane's extent, or absolute
   * @param options.smoothness true: expose smoothness(box), a proved bound K
   *   on the exact field's 5th partials over a box (or null), which a
   *   BezierSurface build then uses (docs/bezier-surface.md §3.13); default
   *   false: no smoothness, the build unchanged
   */
  constructor(target, source, {coordinate = 'target', transforms, definitions = {}, relativeStep = 2.5e-6, step: absoluteStep = null, smoothness = false} = {}) {
    super()
    if (typeof transforms !== 'function') throw Error('DistortionField requires a transforms(from, to) function')
    const ground = source === DistortionField.GROUND || source?.getCode?.() === DistortionField.GROUND
    if (ground) coordinate = 'target'
    const plane = coordinate === 'source' ? source : target, extent = plane.getExtent(), periodic = plane.canWrapX()
    if (!extent) throw Error('Contour coordinate projection requires a finite extent')
    this.target = target.getCode()
    this.source = ground ? DistortionField.GROUND : source.getCode()
    this.coordinate = coordinate
    this.extent = extent
    this.periodicX = periodic
    this.#definitions = definitions
    if (smoothness) {
      // (Opt-in: a field with smoothness is built in certified mode.)
      const bound = DistortionSmoothness.of({target: this.target, source: this.source, coordinate, definition: code => definition(definitions, code), extent, periodicX: periodic})
      /** K over box = [x0, y0, x1, y1] (plane coordinates), or null where none is proved (docs/proofs/projk/). */
      this.smoothness = bound ? box => bound.bound(box) : () => null
      /** Its cost: queries, cells bounded, ms. */
      this.smoothnessStats = bound ? bound.stats : {queries: 0, cells: 0, unbounded: 0, ms: 0}
    }
    const te = target.getExtent(), tp = target.canWrapX(), tw = width(target)
    // Patches are seen in the target projection.
    const toTarget = plane === target ? null : transforms(plane, target)
    this.visibility = {
      project: toTarget ? p => toTarget(p, undefined, p.length) : p => p,
      resolutionAtZoom: z => (te ? box(te) : box(extent)) / 256 / 2 ** z,
      worldWidth: tp && te ? te[2] - te[0] : 0,
    }
    // A stencil point outside its plane's extent is rejected, not clamped (as
    // OpenLayers clamps Mercator latitude): edges get one-sided differences.
    const bounded = (map, e, wrap) => p => inside(p, e, wrap) ? map(p) : null
    const forwardStencil = (from, to) => {
      const forward = transforms(from, to), e = from.getExtent(), wrap = from.canWrapX()
      const step = absoluteStep && from === plane ? absoluteStep : relativeStep * box(e)
      return {forward, step, map: bounded(p => forward(p, undefined, 2), e, wrap), worldWidth: width(to), extent: e, wrap}
    }
    const scale = (q, {map, step, worldWidth, extent: e = null, wrap = false}) => {
      const at = r => DistortionField.areaScale(r, {map, step, worldWidth})
      if (!e) return at(q)
      // Near its plane's extent edge a stencil reaches the edge, where a
      // transform may lose precision (PEIRCE's folded edge snaps points within
      // ~1e-8 of the extent onto it: values on the edge line were up to 0.17
      // off). A stencil spans 2h (one-sided quadrants), h ≤ step: a point
      // within 2·step of the edge may use the edge's points (measured: biased
      // up to 2.01 steps, not from 2.5). Within reach = 3·step, where a
      // stencil's points may come within one step of the edge, the field is
      // extrapolated linearly from the interior along each edge's normal
      // (continuous at reach), from reach, 2·reach and 4·reach.
      // Only where the field is defined there and linear there: the two
      // extrapolations to the edge (from reach and 2·reach, from 2·reach and
      // 4·reach) agree, 2f1 − 3f2 + f3 within what the values' own errors
      // allow. A stencil accepted at bend c (≤ STENCIL_CURVATURE) has its
      // central differences off by about (2c)²/6 relatively, so a value by
      // e = 2c²/(3 ln 2) (two of them in ½·log2 of an area); the combination,
      // by (2 + 3 + 1)·e = 2.3e-3 at most. A singular edge (a lon/lat plane's
      // poles, ½·log2 of the distance) misses by ½: left as it was.
      const v = at(q)
      if (v === null) return null
      const c = DistortionField.STENCIL_CURVATURE, linear = 6 * 2 * c * c / (3 * Math.LN2)
      const reach = 3 * step, q1 = [q[0], q[1]], near = []
      for (const axis of wrap ? [1] : [0, 1]) {
        const low = q[axis] - e[axis], high = e[axis + 2] - q[axis]
        if (!(Math.min(low, high) < reach) || e[axis + 2] - e[axis] < 4 * reach) continue
        const sign = low <= high ? 1 : -1
        q1[axis] = sign > 0 ? e[axis] + reach : e[axis + 2] - reach
        near.push([axis, sign, Math.min(low, high)])
      }
      if (!near.length) return v
      const f1 = at(q1)
      if (f1 === null) return v
      let f = f1
      for (const [axis, sign, d] of near) {
        const q2 = [q1[0], q1[1]], q3 = [q1[0], q1[1]]
        q2[axis] += sign * reach
        q3[axis] += 3 * sign * reach
        const f2 = at(q2), f3 = at(q3)
        if (f2 === null || f3 === null || !(Math.abs(2 * f1 - 3 * f2 + f3) <= linear)) return v
        f += (f1 - f2) * (reach - Math.max(0, d)) / reach
      }
      return f
    }
    if (coordinate === 'source') {
      const s = forwardStencil(source, target)
      const shown = te ? [te[0] - (te[2] - te[0]) / 64, te[1] - (te[3] - te[1]) / 64, te[2] + (te[2] - te[0]) / 64, te[3] + (te[3] - te[1]) / 64] : null
      const unclipped = p => {
        const v = scale(p, s)
        return v === null ? null : -v
      }
      this.#sample = p => {
        const q = s.forward(p, undefined, 2)
        if (!finite(q) || !inside(q, shown, tp)) return null
        return unclipped(p)
      }
      if (!shown) return
      // The domain (see SurfaceBuilder): the view's extent, padded, is a clip
      // of a field defined beyond it; its constraints are the image's
      // overshoot past each side (wrapped views: in y only), in fractions of
      // the padded extent's larger side. Unknown where the image fails.
      const size = box(shown)
      const parts = p => {
        const q = s.forward(p, undefined, 2)
        if (!finite(q)) return null
        const below = (shown[1] - q[1]) / size, above = (q[1] - shown[3]) / size
        return tp ? [below, above] : [(shown[0] - q[0]) / size, (q[0] - shown[2]) / size, below, above]
      }
      /** The domain's constraints at p (each ≤ 0 inside), or null where the image fails. */
      this.domainParts = p => {
        if (!p.every(Number.isFinite)) return null
        try { return parts(p) } catch { return null }
      }
      /** The field without the view's clip: null only where it fails. */
      this.unclipped = p => {
        if (!p.every(Number.isFinite)) return null
        try { return finite(s.forward(p, undefined, 2)) ? unclipped(p) : null } catch { return null }
      }
      return
    }
    // Locating a point: inverse, then a round trip to stay on its sheet. The
    // extent edge of a folded projection is a cut whose two sides are the
    // same points: a round trip from one edge to another is accepted.
    const tolerance = Math.max(relativeStep * box(extent) * .01, 1e-9 * box(extent))
    const onEdge = p => Math.abs(p[1] - extent[1]) <= tolerance || Math.abs(p[1] - extent[3]) <= tolerance
      || !tw && (Math.abs(p[0] - extent[0]) <= tolerance || Math.abs(p[0] - extent[2]) <= tolerance)
    const locate = (inverse, forward, valid) => p => {
      const q = inverse(p, undefined, 2)
      if (!finite(q) || !valid(q)) return null
      const r = forward(q, undefined, 2)
      if (!finite(r)) return null
      let dx = r[0] - p[0]
      if (tw) dx -= tw * Math.round(dx / tw)
      // Near singular points the inverse is only good to some metres; a
      // wrong sheet is far away. One stencil step separates the two.
      return Math.hypot(dx, r[1] - p[1]) <= relativeStep * box(extent) || onEdge(p) && onEdge(r) ? q : null
    }
    if (ground) {
      const lonLat = transforms(target, 'EPSG:4326'), geographic = transforms('EPSG:4326', target)
      const where = locate(lonLat, geographic, g => Math.abs(g[1]) <= 90)
      const step = relativeStep * 360, inLonLat = bounded(g => g, [-Infinity, -90, Infinity, 90], true)
      const surface = {step, worldWidth: 0, map: g => inLonLat(g) ? Wgs84.ecef(g) : null}
      const projected = {step, worldWidth: tw, map: g => inLonLat(g) ? geographic(g, undefined, 2) : null}
      // Near the poles: the target-plane stencil through the inverse.
      const polar = {
        step: relativeStep * box(extent), worldWidth: 0,
        map: bounded(p => { const g = lonLat(p, undefined, 2); return finite(g) && Math.abs(g[1]) <= 90 ? Wgs84.ecef(g) : null }, extent, periodic),
      }
      this.#sample = p => {
        if (!inside(p, extent, periodic)) return null
        const g = where(p)
        if (!g) return null
        if (Math.abs(g[1]) > 90 - DistortionField.POLAR) return scale(p, polar)
        const a = scale(g, surface), b = scale(g, projected)
        return a === null || b === null ? null : a - b
      }
      return
    }
    const s = forwardStencil(source, target), sourceExtent = source.getExtent(), sourcePeriodic = source.canWrapX()
    const where = locate(transforms(target, source), s.forward, q => inside(q, sourceExtent, sourcePeriodic))
    this.#sample = p => {
      if (!inside(p, extent, periodic)) return null
      const q = where(p)
      if (!q) return null
      const v = scale(q, s)
      return v === null ? null : -v
    }
    if (!sourceExtent) return
    // The domain is the source extent's forward image. Its boundary within
    // the plane, as curves (SurfaceBuilder, docs/bezier-surface.md §1): the
    // forward images of the source extent's edges (a wrapped source: its two
    // y edges), counter-clockwise in the source; each with a bend bound
    // where the pair is known conformal off known tears (#tears()), else none.
    const edges = DistortionField.#edgeCurves(s.forward, sourceExtent, sourcePeriodic, DistortionField.#tears(definition(definitions, this.source), definition(definitions, this.target)))
    this.boundary = () => edges
  }

  // Where target ∘ source⁻¹ is conformal and univalent off a known set
  // (docs/proofs/curves/): [the largest latitude the set reaches north of
  // the source's edges, its smallest south of them], or null. Source: the
  // spherical Mercator (conformal). Targets: PEIRCE (Peirce's quincuncial
  // on the sphere, two squares: conformal and univalent off the equator,
  // where its sheets are cut), and FROST:TRIPTYCHIAL (the same rotated: its
  // pole at (45° E, 45° S); its equator, a great circle within 45° of the
  // geographic equator; scrolled by half a square: cut along a half
  // meridian through its pole, reaching 60° S at its lowest and 30° N at
  // its highest).
  static #tears(source, target) {
    if (source !== '+proj=merc +a=6378137 +b=6378137 +lat_ts=0 +lon_0=0 +x_0=0 +y_0=0 +k=1 +units=m +nadgrids=@null +wktext +no_defs') return null
    if (target === '+proj=peirce_q +lon_0=25 +shape=horizontal +units=m +no_defs') return [0, 0]
    if (target === '+proj=pipeline +step +proj=ob_tran +o_proj=peirce_q +o_lat_p=-45 +o_lon_p=45 +o_type=horizontal +o_scrollx=-0.25 +step +proj=affine +s11=-1 +s12=0 +s21=0 +s22=-1') return [45, -60]
    return null
  }

  // The edge curves; with tears (spherical Mercator, radius a), a bend bound
  // from Koebe's theorems: f = forward is univalent on the disk of radius R
  // about any edge point z0 (R: the distance in y to the tears' latitude, at
  // most πa: half the period), so with ρ = |z − z0|/R < 1 on the chord,
  // |f'(z0)| ≤ |f(z1) − f(z0)|(1 + ρ)²/|z1 − z0| (growth), |f'(z)| ≤
  // |f'(z0)|(1 + ρ)/(1 − ρ)³ (distortion) and |f''(z)/f'(z)| ≤
  // (4 + 2ρ)/(R(1 − ρ²)); the curve p(t) = f(e(t)), e linear (|e'| = L),
  // has p'' = f''(e)·e'², so |p''| ≤ L²·|f''|.
  static #edgeCurves(forward, se, periodic, tears) {
    const map = q => { let r; try { r = forward(q, undefined, 2) } catch { return null } return finite(r) ? r : null }
    const w = se[2] - se[0], h = se[3] - se[1], a = 6378137
    const bend = (y, L) => {
      if (!tears) return undefined
      const Y = lat => a * Math.asinh(Math.tan(lat * Math.PI / 180))
      const R = Math.min(Math.PI * a, y > 0 ? y - Y(tears[0]) : Y(tears[1]) - y)
      if (!(R > 0)) return undefined
      return (ta, tb, pa, pb) => {
        const dz = L * (tb - ta), r = dz / R
        if (!(r < 1) || !pa || !pb) return Infinity
        const f0 = Math.hypot(pb[0] - pa[0], pb[1] - pa[1]) * (1 + r) ** 2 / dz
        return L * L * f0 * (1 + r) / (1 - r) ** 3 * (4 + 2 * r) / (R * (1 - r * r))
      }
    }
    if (periodic) return [
      {at: t => map([se[0] + t * w, se[1]]), t0: 0, t1: 1, closed: true, bend: bend(se[1], w)},
      {at: t => map([se[2] - t * w, se[3]]), t0: 0, t1: 1, closed: true, bend: bend(se[3], w)},
    ]
    return [{at: t => map(t <= 1 ? [se[0] + t * w, se[1]] : t <= 2 ? [se[2], se[1] + (t - 1) * h] : t <= 3 ? [se[2] - (t - 2) * w, se[3]] : [se[0], se[3] - (t - 3) * h]), t0: 0, t1: 4, closed: true, breaks: [1, 2, 3]}]
  }

  /** The code of the coordinate plane's projection. */
  get plane() {
    return this.coordinate === 'source' ? this.source : this.target
  }

  /** The field at a point of the coordinate plane, or null outside its domain. */
  at(p) {
    if (!p.every(Number.isFinite)) return null
    try { return this.#sample(p) } catch { return null }
  }

  /**
   * ½·log2 of the area element of `map` (a plane into R² or R³) at `point`,
   * from map evaluations only, or null where it is undefined. The stencil
   * shrinks where the map bends within it (curvature relative to the step),
   * and at a fold or cut it tries one-sided quadrants and keeps the
   * straightest. Output x is unwrapped by `worldWidth` for periodic planes.
   */
  static areaScale(point, {map, step, worldWidth = 0, maxRefinements = 12, curvatureTolerance = DistortionField.STENCIL_CURVATURE}) {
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

  serialize() {
    const targetDefinition = definition(this.#definitions, this.target), sourceDefinition = definition(this.#definitions, this.source)
    if (!targetDefinition || !sourceDefinition) throw Error('Unsupported contour projection')
    const data = {target: this.target, source: this.source, coordinate: this.coordinate, targetDefinition, sourceDefinition}
    if (this.smoothness) data.smoothness = true
    return data
  }

  /**
   * The field of `data`, from the context's projections: context.projection
   * (code → projection), context.transforms and context.definitions, which
   * must define both projections as the data does.
   */
  static deserialize(data, {projection, transforms, definitions = {}} = {}) {
    if (definition(definitions, data.target) !== data.targetDefinition || definition(definitions, data.source) !== data.sourceDefinition) {
      throw Error('Projection definition changed while preparing the atlas')
    }
    const source = data.source === DistortionField.GROUND ? DistortionField.GROUND : projection(data.source)
    return new DistortionField(projection(data.target), source, {coordinate: data.coordinate, transforms, definitions, smoothness: data.smoothness === true})
  }
}
