import {AbstractField} from './abstract_field.js'
import {BezierTriangle} from './bezier_triangle.js'
import {SurfaceBuilder} from './surface_builder.js'

const finite = Number.isFinite
// Patch layout (Float32): the three corners relative to their leaf (in leaf
// sizes, so float32 keeps every depth exact), then the 10 control points.
const STRIDE = 16

/**
 * A scalar field as a continuous surface of cubic Bézier triangles
 * (BezierTriangle), itself a field: at() reads it without evaluating the
 * original, ContourAtlas.fromField() contours it, toData() moves it between
 * workers.
 *
 * BezierSurface.fromField(field, {tolerance, resolution, metric}) builds it
 * (SurfaceBuilder: how it is refined, and what the two accuracy parameters
 * mean):
 * - tolerance: the largest value error;
 * - resolution: the smallest detail refined, in the units of the metric
 *   (ResolutionMetric; display pixels of a map, say), and how closely the
 *   domain's boundary is followed. A map passes its view's metric
 *   (ContourVisibility.metric(field)); a plain field's default sees the
 *   extent PLAIN_PIXELS long along each axis.
 *
 * The surface: each leaf of a conforming tree is fanned from its centre
 * through its corners and those of finer neighbours (across a periodic seam
 * too). A vertex carries the field's value and gradient; a triangle's edges
 * are the Hermite cubics between its vertices (so the surface is continuous
 * everywhere, but across a jump's chords), its centre goes through the
 * field at one interior point (so it is exact for cubics). Where the field is
 * undefined the surface is too (triangles are clipped at the domain's
 * boundary); unresolved leaves (a singular point, a jump not followed,
 * noise beyond tolerance) are undefined.
 *
 * Data (v1): extent, periodicX, tolerance, resolution, depth (the grid is
 * 2^depth per axis), children (per node its first child, 0 for a leaf;
 * children SW, SE, NW, NE), leaves (per node [offset in floats, count] of its
 * patches), patches (Float32Array, STRIDE floats each: the corners relative
 * to the leaf in leaf sizes, then the 10 controls; NaN controls: unresolved)
 * and stats (diagnostics, not part of the format).
 */
export class BezierSurface extends AbstractField {
  static MODULE = import.meta.url
  static TYPE = 'bezier-surface'
  static VERSION = 1

  /**
   * @param field an AbstractField, or an object with at(p) → number | null,
   *   extent, periodicX and optionally visibility (kept, not used)
   * @param options.tolerance the largest value error
   * @param options.resolution the smallest detail refined, in metric units
   * @param options.metric (point, value) → [a, b, c] (see ResolutionMetric);
   *   default: ResolutionMetric.plain(field.extent)
   */
  static fromField(field, {tolerance = .003, resolution = 1, metric = null} = {}) {
    if (!(tolerance > 0 && resolution > 0)) throw Error('Invalid surface accuracy')
    return new BezierSurface(new SurfaceBuilder(field, {tolerance, resolution, metric}).build())
  }

  /** From the packed data (see serialize()). */
  constructor({extent, periodicX = false, visibility = null, tolerance, resolution, depth, children, leaves, patches, stats = {}}) {
    super()
    Object.assign(this, {extent: [...extent], periodicX, visibility, tolerance, resolution, stats})
    this.N = 2 ** depth
    this.children = children
    this.leaves = leaves
    this.patches = patches
    this.#l = [0, 0, 0]
  }

  #l

  get byteLength() {
    return this.children.byteLength + this.leaves.byteLength + this.patches.byteLength
  }

  /** The value at a plane point, or null where the surface is undefined. */
  at(point) {
    const e = this.extent
    return this.atNormalized((point[0] - e[0]) / (e[2] - e[0]), (point[1] - e[1]) / (e[3] - e[1]))
  }

  /** The value at a normalized point ([0, 1]²), or null where undefined. */
  atNormalized(u, v) {
    if (this.periodicX) u -= Math.floor(u)
    if (!(u >= 0 && u <= 1 && v >= 0 && v <= 1)) return null
    const children = this.children, N = this.N
    const gx = Math.min(u * N, N * (1 - 2 ** -52)), gy = Math.min(v * N, N * (1 - 2 ** -52))
    let node = 0, x = 0, y = 0, size = N
    while (children[node]) {
      size /= 2
      const ix = gx >= x + size ? 1 : 0, iy = gy >= y + size ? 1 : 0
      node = children[node] + ix + 2 * iy
      x += ix * size
      y += iy * size
    }
    const p = this.patches, lx = (gx - x) / size, ly = (gy - y) / size, l = this.#l
    for (let i = this.leaves[2 * node], end = i + this.leaves[2 * node + 1] * STRIDE; i < end; i += STRIDE) {
      BezierTriangle.barycentric(p[i], p[i + 1], p[i + 2], p[i + 3], p[i + 4], p[i + 5], lx, ly, l)
      if (!(l[0] >= -1e-6 && l[1] >= -1e-6 && l[2] >= -1e-6)) continue
      return finite(p[i + 6]) ? BezierTriangle.evaluate(p, l[0], l[1], l[2], i + 6) : null
    }
    return null
  }

  serialize() {
    const {extent, periodicX, tolerance, resolution, children, leaves, patches, stats} = this
    return {extent, periodicX, tolerance, resolution, depth: Math.log2(this.N), children, leaves, patches, stats}
  }

  /** The visibility (functions) is not data: pass it again, if wanted. */
  static deserialize(data, {visibility = null} = {}) {
    return new BezierSurface({...data, visibility})
  }
}
