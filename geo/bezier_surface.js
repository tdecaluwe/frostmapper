import {AbstractField} from '../core/abstract_field.js'
import {BezierTriangle} from '../core/bezier_triangle.js'
import {QuadtreeMesh} from '../core/quadtree_mesh.js'
import {ContourVisibility} from './contour_visibility.js'

const finite = Number.isFinite
const CHECKS = BezierTriangle.CHECKS
// Refinement starts from a 2^START_DEPTH grid of cells: a feature that
// touches none of its check points (1/64 of the extent apart) is not seen.
const START_DEPTH = 4
// Grid coordinates are integers 0…N, N = 2^(FLOOR_DEPTH + 3), so that every
// check point of a cell (eighths of it) is a grid point; keys y·(N+1) + x are
// exact while N² < 2^53. Cells stop at 2^-FLOOR_DEPTH of the extent.
const FLOOR_DEPTH = 23
// Central differences: the step is this fraction of the finest cell using a
// vertex (truncation error ~ (ratio)²·size³·f''' — far below the patch's),
// enlarged for a noisy field.
const STEP_RATIO = 2 ** -5
// A field without visibility is seen with its extent this many pixels wide.
const PLAIN_PIXELS = 4096
// The certificate's margin: fit()'s estimate is the error to leading order;
// beyond it (coarse cells) it can be low by ~15%.
const MARGIN = 1.15
// Patch layout (Float32): the three corners relative to their leaf (in leaf
// sizes, so float32 keeps every depth exact), then the 10 control points.
const STRIDE = 16

/**
 * PROTOTYPE: a scalar field as a continuous surface of cubic Bézier triangles
 * (BezierTriangle), itself a field: at() reads it without evaluating the
 * original, ContourAtlas.fromField() contours it, toData() moves it between
 * workers (and packed for the GPU).
 *
 * BezierSurface.fromField(field, {tolerance, resolution}) builds it. Two
 * accuracy parameters set everything:
 * - tolerance: the largest value error, certified per triangle;
 * - resolution: the smallest detail refined, in display pixels (with the
 *   field's visibility; a plain field is seen PLAIN_PIXELS wide), and how
 *   closely the domain's boundary is followed.
 * Every other limit follows from these, the field's measured noise and the
 * grid's precision.
 *
 * Triangles: each leaf of a conforming quadtree, fanned from its centre
 * through its corners and those of finer neighbours (across a periodic seam
 * too). Vertices carry the field's value and gradient (central differences);
 * a triangle's edges are the Hermite cubics between its vertices, so the
 * surface is continuous everywhere. Each triangle's centre is fitted and its
 * error certified from the field at its six CHECKS (BezierTriangle.fit): the
 * patch is exact for cubics, and its error bound exact to leading order.
 * The checks are next level's edge midpoints, so a split reuses them.
 *
 * Refinement: passes over the conforming triangles split every leaf whose
 * certificate exceeds tolerance, until none does. A leaf still failing below
 * the resolution or at the grid floor is unresolved (at() is null there: a
 * singular point, a jump, noise beyond tolerance), never wrong.
 *
 * Domain boundaries (the field null, throwing or not finite): a triangle
 * with undefined vertices is clipped at the boundary, found by bisection on
 * its edges (to a quarter of the resolution); the cut points are vertices
 * shared with the neighbouring triangle, so continuity holds, and the chord
 * between them must stay within half the resolution of the boundary.
 */
export class BezierSurface extends AbstractField {
  static MODULE = import.meta.url
  static TYPE = 'bezier-surface'
  static VERSION = 1

  /**
   * @param field an AbstractField, or an object with at(p) → number | null,
   *   extent, periodicX and optionally visibility
   * @param options.tolerance the largest value error
   * @param options.resolution the smallest detail refined, in display pixels
   */
  static fromField(field, {tolerance = .003, resolution = 1} = {}) {
    if (!(tolerance > 0 && resolution > 0)) throw Error('Invalid surface accuracy')
    return new SurfaceBuilder(field, tolerance, resolution).build()
  }

  /** From the packed data (see serialize()). */
  constructor({extent, periodicX = false, visibility = null, tolerance, resolution, depth, children, leaves, patches, stats = {}}) {
    super()
    Object.assign(this, {extent: [...extent], periodicX, visibility, tolerance, resolution, stats})
    this.N = 2 ** depth
    this.children = children
    this.leaves = leaves
    this.patches = patches
  }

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
    const p = this.patches, lx = (gx - x) / size, ly = (gy - y) / size, l = [0, 0, 0]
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

// Builds a surface: the field's samples (cached), vertices, boundary cuts and
// the refinement. Discarded once the surface is packed.
class SurfaceBuilder {
  N = 2 ** (FLOOR_DEPTH + 3)
  values = new Map()     // grid key → field value (NaN: undefined)
  offGrid = new Map()    // "x,y" → field value, at clipped pieces' checks
  vertices = new Map()   // grid key → {d: [f, ∂x, ∂y] per grid unit, h}
  cuts = new Map()       // edge key → {t, d}
  chords = new Map()     // chord key → whether it follows the boundary
  pixelSizes = new Map() // node → its linear size in display pixels
  unresolved = new Set()

  constructor(field, tolerance, resolution) {
    Object.assign(this, {field, tolerance, resolution})
    this.extent = field.extent.slice()
    this.periodicX = !!field.periodicX
    this.stats = {evaluations: 0, byKind: {vertex: 0, gradient: 0, check: 0, boundary: 0, noise: 0}, noise: 0, stepRatio: 0, noiseLimited: false, vertices: 0, cuts: 0, passes: 0, unresolved: 0, maxDepth: 0}
    this.view = field.visibility ? new ContourVisibility({extent: this.extent, ...field.visibility}) : null
    this.mesh = new QuadtreeMesh({N: this.N, periodicX: this.periodicX, maxNodes: 1 << 26, initialNodes: 1 << 12, maxSeeds: 0})
    this.#measureNoise()
  }

  // --- Sampling ----------------------------------------------------------

  // The field at normalized (u, v): NaN where undefined (null, throws, not finite).
  sample(u, v, kind) {
    if (this.periodicX) u -= Math.floor(u)
    const e = this.extent, s = this.stats
    s.evaluations++
    s.byKind[kind]++
    let value
    try { value = this.field.at([e[0] + u * (e[2] - e[0]), e[1] + v * (e[3] - e[1])]) } catch { value = null }
    return finite(value) ? value : NaN
  }

  wrap(x) {
    return this.periodicX ? ((x % this.N) + this.N) % this.N : x
  }

  key(x, y) {
    return y * (this.N + 1) + this.wrap(x)
  }

  // The field at a point in grid coordinates (cached).
  value(x, y, kind = 'check') {
    const grid = Number.isInteger(x) && Number.isInteger(y), k = grid ? this.key(x, y) : `${this.wrap(x)},${y}`
    const cache = grid ? this.values : this.offGrid
    let v = cache.get(k)
    if (v === undefined) cache.set(k, v = this.sample(x / this.N, y / this.N, kind))
    return v
  }

  // The noise: third differences (σ·√20) at 16 points, with a step far below
  // any feature; the largest. It bounds the tolerance from below and sets
  // the gradient step: noise ε moves a patch by about ε/(6·ratio), at most
  // tolerance / 16.
  #measureNoise() {
    let noise = 0
    for (let i = 0; i < 16; i++) {
      const u = (i % 4 + .5) / 4, v = (Math.floor(i / 4) + .5) / 4, d = 2 ** -30
      const f = [0, 1, 2, 3].map(k => this.sample(u + k * d, v, 'noise'))
      if (f.every(finite)) noise = Math.max(noise, Math.abs(f[3] - 3 * f[2] + 3 * f[1] - f[0]) / Math.sqrt(20))
    }
    // The certificate's own noise: below twice that, a tolerance cannot be
    // certified; it is raised (and reported) instead of refining forever.
    const floor = 2 * MARGIN * BezierTriangle.NOISE_GAIN * noise
    if (floor > this.tolerance) { this.stats.noiseLimited = true; this.tolerance = floor }
    let ratio = Math.max(STEP_RATIO, 8 * noise / (3 * this.tolerance))
    if (ratio > 1 / 4) { this.stats.noiseLimited = true; ratio = 1 / 4 }
    Object.assign(this.stats, {noise, stepRatio: ratio, tolerance: this.tolerance})
    this.ratio = ratio
  }

  // The gradient (per grid unit) at a point with value f, step h (grid
  // units): central differences, one-sided where the field or the extent ends
  // (x wraps when periodic); `fallback`'s component where both sides fail.
  gradient(x, y, f, h, fallback) {
    const N = this.N, out = []
    for (const [dx, dy, axis] of [[h, 0, 1], [0, h, 2]]) {
      const inside = (px, py) => (this.periodicX || (px >= 0 && px <= N)) && py >= 0 && py <= N
      const a = inside(x + dx, y + dy) ? this.sample((x + dx) / N, (y + dy) / N, 'gradient') : NaN
      const b = inside(x - dx, y - dy) ? this.sample((x - dx) / N, (y - dy) / N, 'gradient') : NaN
      out.push(finite(a) && finite(b) ? (a - b) / (2 * h) : finite(a) ? (a - f) / h : finite(b) ? (f - b) / h : fallback ? fallback[axis] : 0)
    }
    return out
  }

  // Vertex data [f, ∂x, ∂y] at a grid point, its step following the finest
  // cell (size) that uses it: differenced again when that halves.
  vertex(x, y, size) {
    const k = this.key(x, y), h = this.ratio * size
    let v = this.vertices.get(k)
    if (v && !(v.h > 2 * h)) return v.d
    const f = this.value(x, y, 'vertex')
    if (!v) this.stats.vertices++
    v = {d: finite(f) ? [f, ...this.gradient(x, y, f, h)] : [NaN, 0, 0], h}
    this.vertices.set(k, v)
    return v.d
  }

  // --- Boundaries --------------------------------------------------------

  // The domain's boundary on the edge from defined a (data da) to undefined b:
  // {p, d}, its point for this caller (x unwrapped to a's side). Bisection to
  // `precision` (grid units); shared by the edge's two triangles.
  cut(a, da, b, size, precision) {
    const k = `${this.key(...a)}:${this.key(...b)}`
    let c = this.cuts.get(k)
    const at = t => [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]
    if (!c) {
      let lo = 0, hi = 1, f = da[0]
      const length = Math.hypot(b[0] - a[0], b[1] - a[1])
      while ((hi - lo) * length > precision) {
        const mid = (lo + hi) / 2, p = at(mid), v = this.sample(p[0] / this.N, p[1] / this.N, 'boundary')
        if (finite(v)) { lo = mid; f = v } else hi = mid
      }
      const p = at(lo)
      c = {t: lo, d: lo === 0 ? da : [f, ...this.gradient(p[0], p[1], f, this.ratio * size, da)]}
      this.cuts.set(k, c)
      this.stats.cuts++
    }
    return {p: at(c.t), d: c.d}
  }

  // A triangle T's defined part as pieces [{P, D}] (clipped at the boundary)
  // and, if clipped, its chord {a, b, inside} (inside: a defined vertex).
  clip(T, size, precision) {
    const D = T.map(p => this.vertex(p[0], p[1], size)), ok = D.map(d => finite(d[0]))
    if (ok[0] && ok[1] && ok[2]) return {pieces: [{P: T, D}], chord: null}
    if (!ok[0] && !ok[1] && !ok[2]) return {pieces: [], chord: null}
    const polygon = [], cuts = []
    for (let i = 0; i < 3; i++) {
      const j = (i + 1) % 3
      if (ok[i]) polygon.push({p: T[i], d: D[i]})
      if (ok[i] !== ok[j]) {
        const c = ok[i] ? this.cut(T[i], D[i], T[j], size, precision) : this.cut(T[j], D[j], T[i], size, precision)
        polygon.push(c)
        cuts.push(c)
      }
    }
    const pieces = []
    for (let i = 1; i + 1 < polygon.length; i++) {
      const q = [polygon[0], polygon[i], polygon[i + 1]]
      const area = (q[1].p[0] - q[0].p[0]) * (q[2].p[1] - q[0].p[1]) - (q[2].p[0] - q[0].p[0]) * (q[1].p[1] - q[0].p[1])
      if (area !== 0) pieces.push({P: q.map(x => x.p), D: q.map(x => x.d)})
    }
    return {pieces, chord: {a: cuts[0].p, b: cuts[1].p, inside: T[ok.indexOf(true)]}}
  }

  // Whether a chord stays within `distance` (grid units) of the boundary:
  // defined that far inside its midpoint, undefined that far outside. A
  // chord shorter than that is the boundary to within it.
  chordFollows({a, b, inside}, distance) {
    const length = Math.hypot(b[0] - a[0], b[1] - a[1])
    if (length <= distance) return true
    const k = `${this.wrap(a[0])},${a[1]}|${this.wrap(b[0])},${b[1]}`
    let ok = this.chords.get(k)
    if (ok !== undefined) return ok
    const m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
    let n = [-(b[1] - a[1]) / length, (b[0] - a[0]) / length]
    if ((inside[0] - m[0]) * n[0] + (inside[1] - m[1]) * n[1] < 0) n = [-n[0], -n[1]]
    const probe = s => this.sample((m[0] + s * distance * n[0]) / this.N, (m[1] + s * distance * n[1]) / this.N, 'boundary')
    ok = finite(probe(1)) && !finite(probe(-1))
    this.chords.set(k, ok)
    return ok
  }

  // --- Refinement --------------------------------------------------------

  // A leaf's conforming triangles [centre, p, q] (grid points).
  fan(x, y, size) {
    const c = [x + size / 2, y + size / 2], out = []
    for (let side = 0; side < 4; side++) {
      const edge = this.mesh.gridEdgePoints(x, y, size, side)
      for (let j = 0; j < edge.length - 1; j++) out.push([c, edge[j], edge[j + 1]])
    }
    return out
  }

  // A piece's control points, fitted, and its certified error (Infinity
  // where a check is undefined: the piece reaches past the boundary).
  patch({P, D}) {
    const c = BezierTriangle.controls(P, D), residuals = new Array(6)
    for (let i = 0; i < 6; i++) {
      const [l0, l1, l2] = CHECKS[i]
      residuals[i] = this.value(l0 * P[0][0] + l1 * P[1][0] + l2 * P[2][0], l0 * P[0][1] + l1 * P[1][1] + l2 * P[2][1]) - BezierTriangle.evaluate(c, l0, l1, l2)
    }
    if (!residuals.every(finite)) return {c, error: Infinity}
    return {c, error: BezierTriangle.fit(c, residuals) * MARGIN}
  }

  // A leaf's size in display pixels at the zoom of its corners' and centre's
  // largest defined value (a plain field: PLAIN_PIXELS across the extent).
  pixels(node, x, y, size) {
    let px = this.pixelSizes.get(node)
    if (px !== undefined) return px
    const N = this.N
    if (!this.view) px = size / N * PLAIN_PIXELS
    else {
      let top = -Infinity
      for (const [qx, qy] of [[x, y], [x + size, y], [x + size, y + size], [x, y + size], [x + size / 2, y + size / 2]]) {
        const v = this.value(qx, qy, 'vertex')
        if (v > top) top = v
      }
      // No defined value to place it: nothing here to see.
      px = top === -Infinity ? 0 : this.view.pixels([[x / N, y / N], [(x + size) / N, y / N], [(x + size) / N, (y + size) / N], [x / N, (y + size) / N]], top + this.tolerance)
    }
    this.pixelSizes.set(node, px)
    return px
  }

  // Whether to split a leaf; marks it unresolved where it fails and may not.
  decide(node, x, y, size, depth) {
    if (depth < START_DEPTH) return true
    const px = this.pixels(node, x, y, size), perPixel = px === Infinity ? 0 : size / px
    const precision = Math.max(perPixel * this.resolution / 4, 1), small = px < this.resolution
    let error = 0, boundaryOnly = true
    for (const T of this.fan(x, y, size)) {
      const {pieces, chord} = this.clip(T, size, precision)
      for (const piece of pieces) {
        const e = this.patch(piece).error
        if (e > error) error = e
        if (finite(e) && e > this.tolerance) boundaryOnly = false
      }
      if (chord && !this.chordFollows(chord, Math.max(perPixel * this.resolution / 2, 1))) error = Infinity
      if (error > this.tolerance && !small && depth < FLOOR_DEPTH) return true
    }
    if (error <= this.tolerance) return false
    // At the limit: a boundary not followed more closely is kept (sub-pixel);
    // a failing value is not.
    if (!boundaryOnly) this.unresolved.add(node)
    return false
  }

  build() {
    const mesh = this.mesh, stats = this.stats
    for (let split = true; split;) {
      split = false
      stats.passes++
      this.unresolved.clear()
      mesh.refine((node, x, y, size, depth) => {
        if (depth > stats.maxDepth) stats.maxDepth = depth
        if (!mesh.isLeaf(node)) return false
        const go = this.decide(node, x, y, size, depth)
        split ||= go
        return go
      })
    }
    stats.unresolved = this.unresolved.size
    stats.nodes = mesh.nodes
    return this.#pack()
  }

  // The surface: the tree, and per leaf [first, count] of its patches.
  #pack() {
    const mesh = this.mesh, nodes = mesh.nodes, leaves = new Uint32Array(2 * nodes), out = []
    mesh.walk((node, x, y, size) => {
      if (!mesh.isLeaf(node)) return true
      leaves[2 * node] = out.length
      let count = 0
      const unresolved = this.unresolved.has(node)
      for (const T of this.fan(x, y, size)) {
        // Every cut is known: the last pass clipped every leaf it kept.
        for (const piece of this.clip(T, size, Infinity).pieces) {
          const {c} = this.patch(piece)
          for (const p of piece.P) out.push((p[0] - x) / size, (p[1] - y) / size)
          for (let i = 0; i < 10; i++) out.push(unresolved ? NaN : c[i])
          count++
        }
      }
      leaves[2 * node + 1] = count
      return true
    })
    const stats = this.stats
    stats.patches = out.length / STRIDE
    const children = mesh.children.slice(0, nodes)
    const surface = new BezierSurface({
      extent: this.extent, periodicX: this.periodicX, visibility: this.field.visibility ?? null, tolerance: this.tolerance, resolution: this.resolution,
      depth: FLOOR_DEPTH + 3, children, leaves, patches: Float32Array.from(out), stats,
    })
    stats.byteLength = surface.byteLength
    return surface
  }
}
