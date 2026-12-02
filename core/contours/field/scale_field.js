import {AreaScale} from './area_scale.js'
import {AtlasDefinition} from '../atlas/atlas_definition.js'
import {Wgs84} from '../../geodesy/wgs84.js'

const finite = q => q !== null && q.every(Number.isFinite)
const inside = (p, extent, periodic) => !extent || p[1] >= extent[1] && p[1] <= extent[3] && (periodic || p[0] >= extent[0] && p[0] <= extent[2])
const width = projection => { const e = projection.getExtent(); return projection.canWrapX() && e ? e[2] - e[0] : 0 }
const box = e => Math.max(e[2] - e[0], e[3] - e[1])
// Within this many degrees of a pole the lon/lat chart degenerates.
const POLAR = .1

/**
 * The contour atlas field: the local linear scale between a coordinate plane
 * and another space, from transform evaluations only. At a point p of the
 * coordinate plane C it is ½·log2(area element of m at p), where m maps C
 * into the other space O: a projected plane (R²) or the ellipsoid embedded
 * in R³ (ground). One unit is one zoom level.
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
 * Projections are any objects with getExtent(), canWrapX() and getCode()
 * (OpenLayers projections qualify); `source` may also be
 * AtlasDefinition.GROUND. `transforms(from, to)` returns a transform
 * function (point, output, dimension) → point (OpenLayers' getTransform
 * qualifies); 'EPSG:4326' must be accepted as geographic coordinates.
 */
export class ScaleField {
  #sample

  constructor(target, source, {transforms, coordinate = 'source', relativeStep = 2.5e-6, step: absoluteStep = null} = {}) {
    if (typeof transforms !== 'function') throw Error('ScaleField requires a transforms(from, to) function')
    const ground = source === AtlasDefinition.GROUND || source?.getCode?.() === AtlasDefinition.GROUND
    if (ground && coordinate !== 'target') throw Error('Ground atlases use target coordinates')
    const plane = coordinate === 'source' ? source : target, extent = plane.getExtent(), periodic = plane.canWrapX()
    if (!extent) throw Error('Contour coordinate projection requires a finite extent')
    const te = target.getExtent(), tp = target.canWrapX(), tw = width(target)
    // A stencil point outside its plane's extent is rejected, not clamped (as
    // OpenLayers clamps Mercator latitude): edges get one-sided differences.
    const bounded = (map, e, wrap) => p => inside(p, e, wrap) ? map(p) : null
    const forwardStencil = (from, to) => {
      const forward = transforms(from, to), e = from.getExtent(), wrap = from.canWrapX()
      const step = absoluteStep && from === plane ? absoluteStep : relativeStep * box(e)
      return {forward, step, map: bounded(p => forward(p, undefined, 2), e, wrap), worldWidth: width(to)}
    }
    const scale = (q, {map, step, worldWidth}) => AreaScale.at(q, {map, step, worldWidth})
    if (coordinate === 'source') {
      const s = forwardStencil(source, target)
      const shown = te ? [te[0] - (te[2] - te[0]) / 64, te[1] - (te[3] - te[1]) / 64, te[2] + (te[2] - te[0]) / 64, te[3] + (te[3] - te[1]) / 64] : null
      this.#sample = p => {
        const q = s.forward(p, undefined, 2)
        if (!finite(q) || !inside(q, shown, tp)) return null
        const v = scale(p, s)
        return v === null ? null : -v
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
        if (Math.abs(g[1]) > 90 - POLAR) return scale(p, polar)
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
  }

  /** The field at a point of the coordinate plane, or null outside its domain. */
  at(p) {
    if (!p.every(Number.isFinite)) return null
    try { return this.#sample(p) } catch { return null }
  }
}
