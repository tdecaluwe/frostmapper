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
  /** The planes a field may be in: the coordinate option's values. */
  static COORDINATES = Object.freeze(['target', 'source'])
  /** `coordinate` if it is one of COORDINATES, else a RangeError naming it (an unknown name would otherwise read as target). */
  static coordinate(coordinate) {
    if (!DistortionField.COORDINATES.includes(coordinate)) throw new RangeError(`Unknown coordinate ${JSON.stringify(coordinate)}: expected 'target' or 'source'`)
    return coordinate
  }
  /** Within this many degrees of a pole the lon/lat chart degenerates. */
  static POLAR = .1
  /** The largest bend a stencil is accepted with (areaScale()'s curvatureTolerance). */
  static STENCIL_CURVATURE = .02
  // The stencil's error model (docs/proofs/stencil/): with c the bend and
  // cond = |u||v|/|u × v| the area's condition, the relative error in the
  // area of second-order differences is at most K2·cond·c², of fourth-order
  // ones K4·cond·c⁴ (one unit of field is ½·log2 of the area: a relative
  // area error e is a field error e/(2·ln2)).
  /** What at() is to be within of the field, away from singular points (DistortionSmoothness's caps keep it; free). */
  static STENCIL_ACCURACY = 1e-6
  /** The share of it the second-order truncation may take before the fourth-order refinement (free). */
  static STENCIL_TRUNCATION_SHARE = .01
  /** K2: h²f‴/6f′ = (4/3)·c² per difference at distance d from a logarithmic singularity (c = h/2d), 8/3 if both add in full; 1.7 measured at most; between them (docs/proofs/stencil/ 5 has the sensitivity). */
  static STENCIL_K2 = 2
  /** K4: 0.8·(h/d)⁴ = 12.8·c⁴ per difference at distance d from a logarithmic singularity (h⁴f⁽⁵⁾/30f′, c = h/2d), 25.6 for both; 112 measured (Peirce's cone); with a margin. */
  static STENCIL_K4 = 256

  #sample
  #definitions

  /**
   * @param target the view projection
   * @param source the tile source projection, or DistortionField.GROUND
   * @param options.coordinate 'target' or 'source': the plane (ground: always target)
   * @param options.transforms (from, to) → transform function
   * @param options.definitions PROJ strings by code: the field's identity (toData)
   * @param options.relativeStep, step the stencil: relative to the plane's extent, or absolute
   * @param options.smoothness true: expose smoothness, {5: box → K, 4:
   *   (box, need, cell) → K4}, proved bounds on the exact field's 5th and
   *   4th partials over a box (or null), which a BezierSurface build then
   *   uses (core/smoothness.js, docs/bezier-surface.md §3.13, §3.16);
   *   default false: no smoothness, the build unchanged
   */
  constructor(target, source, {coordinate = 'target', transforms, definitions = {}, relativeStep = 2.5e-6, step: absoluteStep = null, smoothness = false} = {}) {
    super()
    if (typeof transforms !== 'function') throw Error('DistortionField requires a transforms(from, to) function')
    DistortionField.coordinate(coordinate)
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
      const stencil = {step: absoluteStep ?? relativeStep * box(extent), curvature: DistortionField.STENCIL_CURVATURE, k4: DistortionField.STENCIL_K4, accuracy: DistortionField.STENCIL_ACCURACY}
      const args = {target: this.target, source: this.source, coordinate, definition: code => definition(definitions, code), extent, periodicX: periodic, stencil}
      const bound = DistortionSmoothness.of(args), bound4 = bound ? DistortionSmoothness.of({...args, order: 4}) : null
      /**
       * 5: K over box = [x0, y0, x1, y1] (plane coordinates), per partial
       * where the field varies in y only, or null where none is proved
       * (docs/proofs/projk/); 4: K4 over box likewise, refined until within
       * need where it can be (DistortionSmoothness.refined()).
       */
      this.smoothness = {5: bound ? box => bound.partials(box) : () => null, 4: bound4 ? (box, need, cell) => bound4.refined(box, need, cell) : () => null}
      /** Its cost: queries, cells bounded, ms (K5; K4's as smoothness4Stats). */
      this.smoothnessStats = bound ? bound.stats : {queries: 0, cells: 0, unbounded: 0, ms: 0}
      this.smoothness4Stats = bound4 ? bound4.stats : {queries: 0, cells: 0, unbounded: 0, ms: 0, refinedMs: 0}
      /** Where K is null for at()'s sake: {lon, lat, radius} (degrees) about a singular point, or null. */
      this.smoothnessCap = bound?.cap ?? null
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
    // The target's fold (#fold), as a side of each stencil plane's points.
    const fold = DistortionField.#fold(definition(definitions, target.getCode()))
    const forwardStencil = (from, to) => {
      const forward = transforms(from, to), e = from.getExtent(), wrap = from.canWrapX()
      const step = absoluteStep && from === plane ? absoluteStep : relativeStep * box(e)
      const geographic = fold && to === target ? transforms(from, 'EPSG:4326') : null
      const side = geographic ? p => fold(geographic(p, undefined, 2)) : null
      return {forward, step, map: bounded(p => forward(p, undefined, 2), e, wrap), worldWidth: width(to), extent: e, wrap, side}
    }
    // `image`: q's image under the stencil's map where the caller has it
    // already (it located the point with it), not evaluated again.
    const scale = (q, {map, step, worldWidth, extent: e = null, wrap = false, side = null}, image = null) => {
      // A stencil keeps to its centre's side of the target's fold: points
      // across it read as outside, and areaScale() takes one-sided
      // quadrants.
      const at = (r, center = null) => {
        const s = side && side(r)
        return s ? DistortionField.areaScale(r, {map: p => side(p) === s ? map(p) : null, step, worldWidth, cut: true, center}) : DistortionField.areaScale(r, {map, step, worldWidth, center})
      }
      if (image && e && !inside(q, e, wrap)) return null
      if (!e) return at(q, image)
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
      const v = at(q, image)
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
      const unclipped = (p, q) => {
        const v = scale(p, s, q)
        return v === null ? null : -v
      }
      this.#sample = p => {
        const q = s.forward(p, undefined, 2)
        if (!finite(q) || !inside(q, shown, tp)) return null
        return unclipped(p, q)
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
        try { const q = s.forward(p, undefined, 2); return finite(q) ? unclipped(p, q) : null } catch { return null }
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
      // Near singular points an inverse loses precision (PEIRCE's: below
      // 0.1 m since its latitude is taken from sin φ, which acos(cos φ) left
      // at 1.5e-8 rad: hundreds of metres, or the other sheet, at the
      // corners); a wrong sheet is far away. One stencil step separates the
      // two. A point within rounding of the equator may still land on its
      // other image (Mercator's y rounds to −7e-10 m there): on the
      // extent's edge, which the exception below covers.
      // (With its image r, the stencil's centre.)
      return Math.hypot(dx, r[1] - p[1]) <= relativeStep * box(extent) || onEdge(p) && onEdge(r) ? [q, r] : null
    }
    if (ground) {
      const lonLat = transforms(target, 'EPSG:4326'), geographic = transforms('EPSG:4326', target)
      const where = locate(lonLat, geographic, g => Math.abs(g[1]) <= 90)
      const step = relativeStep * 360, inLonLat = bounded(g => g, [-Infinity, -90, Infinity, 90], true)
      const surface = {step, worldWidth: 0, map: g => inLonLat(g) ? Wgs84.ecef(g) : null}
      const projected = {step, worldWidth: tw, map: g => inLonLat(g) ? geographic(g, undefined, 2) : null, side: fold}
      // Near the poles: the target-plane stencil through the inverse.
      const polar = {
        step: relativeStep * box(extent), worldWidth: 0,
        map: bounded(p => { const g = lonLat(p, undefined, 2); return finite(g) && Math.abs(g[1]) <= 90 ? Wgs84.ecef(g) : null }, extent, periodic),
      }
      this.#sample = p => {
        if (!inside(p, extent, periodic)) return null
        const located = where(p)
        if (!located) return null
        const [g, r] = located
        if (Math.abs(g[1]) > 90 - DistortionField.POLAR) return scale(p, polar, Wgs84.ecef(g))
        const a = scale(g, surface), b = scale(g, projected, r)
        return a === null || b === null ? null : a - b
      }
      return
    }
    const s = forwardStencil(source, target), sourceExtent = source.getExtent(), sourcePeriodic = source.canWrapX()
    const where = locate(transforms(target, source), s.forward, q => inside(q, sourceExtent, sourcePeriodic))
    this.#sample = p => {
      if (!inside(p, extent, periodic)) return null
      const located = where(p)
      if (!located) return null
      const [q, r] = located
      const v = scale(q, s, r)
      return v === null ? null : -v
    }
    if (!sourceExtent) return
    // The domain is the source extent's forward image. Its boundary within
    // the plane, as curves (SurfaceBuilder, docs/bezier-surface.md §1): the
    // forward images of the source extent's edges (a wrapped source: its two
    // y edges), counter-clockwise in the source; each with a bend bound where
    // one is proved for the pair (#bends(), docs/proofs/curves/), else none.
    const bends = DistortionField.#bends(definition(definitions, this.source), definition(definitions, this.target), tw)
    const edges = DistortionField.#edgeCurves(s.forward, sourceExtent, sourcePeriodic, bends)
    this.boundary = () => edges
  }

  static MERCATOR = '+proj=merc +a=6378137 +b=6378137 +lat_ts=0 +lon_0=0 +x_0=0 +y_0=0 +k=1 +units=m +nadgrids=@null +wktext +no_defs'
  static PEIRCE = '+proj=peirce_q +lon_0=25 +shape=horizontal +units=m +no_defs'
  static TRIPTYCHIAL = '+proj=pipeline +step +proj=ob_tran +o_proj=peirce_q +o_lat_p=-45 +o_lon_p=45 +o_type=horizontal +o_scrollx=-0.25 +step +proj=affine +s11=-1 +s12=0 +s21=0 +s22=-1'
  static SOUTH_POLAR = '+proj=stere +lat_0=-90 +lat_ts=-71 +lon_0=0 +x_0=0 +y_0=0 +datum=WGS84 +units=m +no_defs'

  // The side of a target's fold, of a geographic point [lon, lat] (degrees):
  // ±1, or null for a target without one. PEIRCE draws the southern
  // hemisphere as the northern one mirrored about x = 0, and Triptychial does
  // so in its rotated frame (ob_tran: sin φ' = sin φp·sin φ − cos φp·cos φ·
  // cos λ, φp = −45°). The mirror is the map's analytic continuation only
  // where the equator is drawn on x = 0, and there only up to the
  // polynomial's K(1 + 2.1e-8): the two sides' images of the equator lie
  // 0.5 m apart (docs/proofs/curves/ §3.1). A stencil across the equator
  // takes that jump into its differences (up to 4e-3 in the field near the
  // singular points), or folds; one side of it is smooth. The sign is the
  // forward map's own test (lat < 0, φ' < 0).
  static #fold(target) {
    if (target === DistortionField.PEIRCE) return g => g[1] < 0 ? -1 : 1
    if (target === DistortionField.TRIPTYCHIAL) {
      const r = Math.PI / 180, s = Math.sin(-45 * r), c = Math.cos(-45 * r)
      return g => s * Math.sin(g[1] * r) - c * Math.cos(g[1] * r) * Math.cos(g[0] * r) < 0 ? -1 : 1
    }
    return null
  }

  // The bend bounds proved for a pair (docs/proofs/curves/ §3, §9, §10):
  // edge → bend(ta, tb, pa, pb), for an edge e(t) = z0 + (t − t0)·L·u of the
  // source extent ({y: z0[1] of a horizontal edge, z0, u, L}), or null.
  // - Spherical Mercator to PEIRCE or Triptychial: Koebe (#koebe), given the
  //   latitudes the target tears (its sheet cuts) reach: PEIRCE, the
  //   equator; Triptychial, two quarters of its oblique equator, between
  //   45° S and 45° N (its scroll is a translation of the wrapped plane).
  // - Spherical Mercator to the south polar stereographic: a parallel maps
  //   to a circle about the pole, |p''| = ρ·(L/a)².
  // - South polar stereographic to spherical Mercator: |p''| ≤
  //   L²·a·√(1 + (1 + ε)²)/ρ², ρ the least distance from the pole on the chord.
  // - LAEA Europe to spherical Mercator: #laea().
  static #bends(source, target, targetWidth) {
    const a = 6378137
    if (source === DistortionField.MERCATOR) {
      if (target === DistortionField.PEIRCE) return edge => DistortionField.#koebe(edge, [0, 0], targetWidth)
      if (target === DistortionField.TRIPTYCHIAL) return edge => DistortionField.#koebe(edge, [45, -45], targetWidth)
      if (target === DistortionField.SOUTH_POLAR) return ({L}) => (ta, tb, pa, pb) => pa && pb ? Math.max(Math.hypot(pa[0], pa[1]), Math.hypot(pb[0], pb[1])) * (1 + 1e-9) * (L / a) ** 2 : Infinity
    }
    if (source === DistortionField.SOUTH_POLAR && target === DistortionField.MERCATOR) {
      // WGS84: e² = f(2 − f), f = 1/298.257223563.
      const f = 1 / 298.257223563, e2 = f * (2 - f), eps = e2 / (1 - e2) * (2 / (1 - e2) + 2), k = a * Math.sqrt(1 + (1 + eps) ** 2) * (1 + 1e-9)
      return ({z0, u, L}) => (ta, tb) => {
        // The least distance from the pole (the origin) to the chord's segment.
        const c = Math.abs(z0[0] * u[1] - z0[1] * u[0]), s0 = z0[0] * u[0] + z0[1] * u[1], sa = s0 + ta * L, sb = s0 + tb * L
        const s = sa <= 0 && sb >= 0 ? 0 : Math.min(Math.abs(sa), Math.abs(sb)), r2 = c * c + s * s
        return r2 > 0 ? k * L * L / r2 : Infinity
      }
    }
    if (source === DistortionField.LAEA_EUROPE && target === DistortionField.MERCATOR) return DistortionField.#laea()
    return null
  }

  static LAEA_EUROPE = '+proj=laea +lat_0=52 +lon_0=10 +x_0=4321000 +y_0=3210000 +ellps=GRS80 +units=m +no_defs'

  // LAEA Europe (proj4's ellipsoidal oblique inverse) to spherical Mercator
  // (docs/proofs/curves/ §10.3). In units of a, the edge point is q =
  // ((x − x0)/dd, (y − y0)·dd), |q'| = V; it is the point P(q) =
  // (1 − w/2R²)·c + √(1 − w/4R²)/R·Tq (w = |q|², R = rq) of the unit
  // authalic sphere, so with r ≥ |q| and g = √(1 − r²/4R²) on the chord,
  // |P'| ≤ V(r/R² + r²/(4R³g) + 1/R) = P1, |P''| ≤ V²(1/R² + r³/(16R⁵g³) +
  // 3r/(4R³g)) = P2. Mercator: X = a·atan2(P₂, P₁), |X''| ≤ a(P2/ch +
  // 2P1²/ch²), ch = cos β ≥ √(1 − Z²) for |P₃| ≤ Z on the chord; Y =
  // a·atanh(sin φ(asin P₃)), φ proj4's authalic series, |Y''| ≤ a(T1·P2 +
  // T2·P1²) with T1, T2 bounds on its first two derivatives (sec, tan of β
  // and φ ≤ β + Σ|A|).
  static #laea() {
    const a = 6378137, f = 1 / 298.257222101, es = f * (2 - f), e = Math.sqrt(es), lat0 = 52 * Math.PI / 180
    const qs = s => (1 - es) * (s / (1 - es * s * s) - .5 / e * Math.log((1 - e * s) / (1 + e * s)))
    const qp = qs(1), R = Math.sqrt(qp / 2), sinb1 = qs(Math.sin(lat0)) / qp, cosb1 = Math.sqrt(1 - sinb1 * sinb1)
    const dd = Math.cos(lat0) / (Math.sqrt(1 - es * Math.sin(lat0) ** 2) * R * cosb1)
    // |A_i| of the series (authset), one part in 1e6 over.
    const A = [es / 3 + es * es * .17222222222222222 + es ** 3 * .10257936507936508, es * es * .06388888888888889 + es ** 3 * .0664021164021164, es ** 3 * .016415012942191544].map(v => v * (1 + 1e-6))
    const D = A[0] + A[1] + A[2], F1 = 1 + 2 * A[0] + 4 * A[1] + 6 * A[2], F2 = 4 * A[0] + 16 * A[1] + 36 * A[2]
    const q = z => [(z[0] - 4321000) / a / dd, (z[1] - 3210000) / a * dd]
    const u3 = Q => { const w = Q[0] * Q[0] + Q[1] * Q[1]; return (1 - w / (2 * R * R)) * sinb1 + Q[1] * Math.sqrt(Math.max(0, 1 - w / (4 * R * R))) / R * cosb1 }
    return ({z0, u, L}) => {
      const V = L * Math.hypot(u[0] / dd, u[1] * dd) / a
      return (ta, tb) => {
        const qa = q([z0[0] + ta * L * u[0], z0[1] + ta * L * u[1]]), qb = q([z0[0] + tb * L * u[0], z0[1] + tb * L * u[1]])
        const r = Math.max(Math.hypot(...qa), Math.hypot(...qb)), g2 = 1 - r * r / (4 * R * R)
        if (!(g2 > 0)) return Infinity
        const g = Math.sqrt(g2)
        const P1 = V * (r / R ** 2 + r * r / (4 * R ** 3 * g) + 1 / R), P2 = V * V * (1 / R ** 2 + r ** 3 / (16 * R ** 5 * g ** 3) + 3 * r / (4 * R ** 3 * g))
        const Z = (Math.abs(u3(qa)) + Math.abs(u3(qb)) + P1 * (tb - ta)) / 2, B = Math.asin(Math.min(1, Z))
        if (!(Z < 1 && B + D < Math.PI / 2)) return Infinity
        const ch = Math.cos(B), sB = 1 / ch, tB = Math.tan(B), sP = 1 / Math.cos(B + D), tP = Math.tan(B + D)
        const T1 = sP * F1 * sB, T2 = sB * sB * sP * (tP * F1 * F1 + F2 + F1 * tB)
        const X2 = a * (P2 / ch + 2 * P1 * P1 / (ch * ch)), Y2 = a * (T1 * P2 + T2 * P1 * P1)
        return Math.hypot(X2, Y2) * (1 + 1e-9)
      }
    }
  }

  // Koebe's theorems (docs/proofs/curves/ §3): f = forward is univalent on
  // the disk of radius R about any point z0 of a horizontal edge at y (R:
  // the distance in y to the tears' latitudes, at most πa: half the period),
  // so with ρ = |z − z0|/R < 1 on the chord, |f'(z0)| ≤ |f(z1) −
  // f(z0)|(1 + ρ)²/|z1 − z0| (growth), |f'(z)| ≤ |f'(z0)|(1 + ρ)/(1 − ρ)³
  // (distortion) and |f''(z)/f'(z)| ≤ (4 + 2ρ)/(R(1 − ρ²)); the curve p(t)
  // = f(e(t)), e linear (|e'| = L), has p'' = f''(e)·e'², so |p''| ≤
  // L²·|f''|. A wrapped target's images are compared across its seam.
  static #koebe({y, L}, tears, width) {
    const a = 6378137, Y = lat => a * Math.asinh(Math.tan(lat * Math.PI / 180))
    const R = Math.min(Math.PI * a, y > 0 ? y - Y(tears[0]) : Y(tears[1]) - y)
    if (!(R > 0)) return null
    return (ta, tb, pa, pb) => {
      const dz = L * (tb - ta), r = dz / R
      if (!(r < 1) || !pa || !pb) return Infinity
      let dx = pb[0] - pa[0]
      if (width) dx -= width * Math.round(dx / width)
      const f0 = Math.hypot(dx, pb[1] - pa[1]) * (1 + r) ** 2 / dz
      return L * L * f0 * (1 + r) / (1 - r) ** 3 * (4 + 2 * r) / (R * (1 - r * r))
    }
  }

  // The edge curves, each with its bend bound (bends(edge)), if any.
  static #edgeCurves(forward, se, periodic, bends) {
    const map = q => { let r; try { r = forward(q, undefined, 2) } catch { return null } return finite(r) ? r : null }
    const w = se[2] - se[0], h = se[3] - se[1]
    const bend = edge => bends?.(edge) ?? undefined
    if (periodic) return [
      {at: t => map([se[0] + t * w, se[1]]), t0: 0, t1: 1, closed: true, bend: bend({y: se[1], z0: [se[0], se[1]], u: [1, 0], L: w})},
      {at: t => map([se[2] - t * w, se[3]]), t0: 0, t1: 1, closed: true, bend: bend({y: se[3], z0: [se[2], se[3]], u: [-1, 0], L: w})},
    ]
    // The perimeter, counter-clockwise: edge k on t ∈ [k, k + 1]; a chord
    // never spans a break (BoundaryCurves), so a bend is asked of one edge.
    const sides = [[[se[0], se[1]], [1, 0], w], [[se[2], se[1]], [0, 1], h], [[se[2], se[3]], [-1, 0], w], [[se[0], se[3]], [0, -1], h]]
    const own = sides.map(([z0, u, L], k) => bend({y: z0[1], z0, u, L, k}))
    const perimeter = own.every(Boolean)
      ? (ta, tb, pa, pb) => { const k = Math.min(3, Math.floor(ta)); return tb <= k + 1 ? own[k](ta - k, tb - k, pa, pb) : Infinity }
      : undefined
    return [{at: t => map(t <= 1 ? [se[0] + t * w, se[1]] : t <= 2 ? [se[2], se[1] + (t - 1) * h] : t <= 3 ? [se[2] - (t - 2) * w, se[3]] : [se[0], se[3] - (t - 3) * h]), t0: 0, t1: 4, closed: true, breaks: [1, 2, 3], bend: perimeter}]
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
   * With `cut`, the map is null across a cut through the domain (a fold
   * the caller keeps the stencil from straddling): an incomplete stencil then
   * shrinks by its quadrants' bend, as a complete one by its own, until it
   * fits on its side.
   */
  static areaScale(point, {map, step, worldWidth = 0, maxRefinements = 12, curvatureTolerance = DistortionField.STENCIL_CURVATURE, cut = false, center: image = null}) {
    const center = image ?? map(point)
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
        const s = area(u, v), a = s / (4 * h * h)
        last = a > 1e-300 && Number.isFinite(a) ? Math.log2(a) / 2 : null
        if (curvature <= curvatureTolerance) {
          // The second-order area is off by up to K2·cond·c² relatively
          // (the error model above): where the map is strongly anisotropic
          // the cross product amplifies the differences' truncation while
          // the bend passes (3035's antipode: cond 6e3 at 1° from it, c =
          // 3e-3, the area off by 2e-3). Where that bound exceeds the share
          // of STENCIL_ACCURACY given to it, and on the base step only (a
          // shrunk stencil is at a fold or singular point, left as it was):
          // the fourth-order differences, Richardson's of h and 2h, (8(f(h)
          // − f(−h)) − (f(2h) − f(−2h)))/12h, from four more points. They
          // are taken if those pass the curvature test too, and if the area
          // moves by more than their own bound K4·cond·c⁴ (else the second-
          // order area is as good as they can tell: in a conformal map the
          // two directions' errors cancel in it, the Peirce planes) and by
          // no more than the second-order bound K2·cond·c² (else the points
          // straddle a crease the bend does not show: the Peirce plane's
          // mirrored equator, 0.5 m apart).
          const condition = norm(u) * norm(v) / s, c2 = curvature * curvature, second = DistortionField.STENCIL_K2 * condition * c2
          if (last === null || round > 0 || !(second > 2 * Math.LN2 * DistortionField.STENCIL_ACCURACY * DistortionField.STENCIL_TRUNCATION_SHARE)) return last
          const xmm = at(-2 * h, 0), xpp = at(2 * h, 0), ymm = at(0, -2 * h), ypp = at(0, 2 * h)
          if (!xmm || !xpp || !ymm || !ypp) return last
          const U = sub(xpp, xmm), V = sub(ypp, ymm)
          if (!(Math.max(bend(xmm, center, xpp) / (norm(U) || Number.MIN_VALUE), bend(ymm, center, ypp) / (norm(V) || Number.MIN_VALUE)) <= curvatureTolerance)) return last
          for (let i = 0; i < n; i++) { U[i] = 8 * u[i] - U[i]; V[i] = 8 * v[i] - V[i] }
          const a4 = area(U, V) / (144 * h * h)
          if (!(a4 > 1e-300 && Number.isFinite(a4))) return last
          const fourth = Math.log2(a4) / 2, moved = Math.abs(fourth - last) * 2 * Math.LN2
          return moved > DistortionField.STENCIL_K4 * condition * c2 * c2 && moved <= second ? fourth : last
        }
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
      const shrink = Number.isFinite(curvature) ? curvature : cut ? bestBend : Infinity
      const next = h * (Number.isFinite(shrink) ? Math.max(.05, Math.min(.5, curvatureTolerance / shrink)) : .125)
      // A stencil that keeps leaving the domain (a corner of two domain
      // boundaries) stops at a thousandth of the base step: below it,
      // differences of large coordinates are rounding noise. A bending
      // stencil (a true singularity such as a cone point) may shrink further.
      if (!Number.isFinite(shrink) && next < step * 1e-3) return last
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
