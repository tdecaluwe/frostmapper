import {AbstractField} from '../core/abstract_field.js'
import {BezierTriangle} from '../core/bezier_triangle.js'
import {QuadtreeMesh} from '../core/quadtree_mesh.js'
import {ContourVisibility} from './contour_visibility.js'

const finite = Number.isFinite
// Refinement starts from a 2^START_DEPTH grid of cells: a feature smaller
// than its data points' spacing (1/64 of the extent) can be missed.
const START_DEPTH = 4
// Grid coordinates are integers 0…N, N = 2^(FLOOR_DEPTH + 3), so that every
// data point of a cell (eighths of it) is a grid point; keys y·(N+1) + x are
// exact while N² < 2^53. Cells stop at 2^-FLOOR_DEPTH of the extent.
const FLOOR_DEPTH = 23
// The interior point each triangle's centre goes through (barycentric, from
// the leaf's centre): halfway from the centre to the side's midpoint, a
// grid point two levels down.
const INTERIOR = [.5, .25, .25]
// Patches are exact for cubics: halving a cell divides its error by up to
// 2^4 once the field is smooth on the cell's scale.
const CONVERGENCE = 16
// Forward differences: the step is this fraction of the cell (truncation
// error ~ ratio·size²·f'' / 2, far below the patch's), enlarged for a noisy
// field.
const STEP_RATIO = 2 ** -10
// A field without visibility is seen with its extent this many pixels wide.
const PLAIN_PIXELS = 4096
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
 * - tolerance: the largest value error;
 * - resolution: the smallest detail refined, in display pixels (with the
 *   field's visibility; a plain field is seen PLAIN_PIXELS wide), and how
 *   closely the domain's boundary is followed.
 * Every other limit follows from these, the field's measured noise and the
 * grid's precision.
 *
 * The surface: each leaf of a conforming quadtree is fanned from its centre
 * through its corners and those of finer neighbours (across a periodic seam
 * too). A vertex carries the field's value and gradient (forward
 * differences); a triangle's edges are the Hermite cubics between its
 * vertices (so the surface is continuous everywhere), its centre goes
 * through the field at its INTERIOR point (so it is exact for cubics).
 *
 * Every evaluation is the surface's data: 3 per vertex, 1 per triangle, the
 * fewest this representation can be built from (docs/bezier-surface.md).
 * Nothing is spent on checking. A leaf is split by what its parent's patches
 * got wrong at the leaf's own data points (sampled for the leaf anyway),
 * times the convergence rate seen down the tree (the slower of the last two
 * generations', at most 1/16, cubic patches' rate): the leaf's predicted
 * error.
 * One pass, top down. A leaf predicted to fail below the resolution or at the
 * grid floor is unresolved (at() is null there: a singular point, a jump,
 * noise beyond tolerance).
 *
 * Domain boundaries (the field null, throwing or not finite): a triangle
 * with undefined vertices is clipped at the boundary, found by bisection on
 * its edges (to a quarter of the resolution); the cut points are vertices
 * shared with the neighbouring triangle, so continuity holds. A leaf is split
 * while its cut points stray from its parent's chords by more than twice the
 * resolution (chords converge quadratically: the leaf's then by a quarter).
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
  offGrid = new Map()    // "x,y" → field value (clipped pieces' interior points)
  vertices = new Map()   // grid key → {d: [f, ∂x, ∂y] per grid unit, h}
  cuts = new Map()       // edge key → {t, d}
  pixelSizes = new Map() // node → its linear size in display pixels
  parents = new Map()    // split cell "x,y,size" → its patches and chords
  unresolved = new Set()

  constructor(field, tolerance, resolution) {
    Object.assign(this, {field, tolerance, resolution})
    this.extent = field.extent.slice()
    this.periodicX = !!field.periodicX
    this.stats = {evaluations: 0, byKind: {vertex: 0, gradient: 0, interior: 0, boundary: 0, noise: 0}, noise: 0, stepRatio: 0, noiseLimited: false, vertices: 0, cuts: 0, unresolved: 0, maxDepth: 0}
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
  value(x, y, kind) {
    const grid = Number.isInteger(x) && Number.isInteger(y), k = grid ? this.key(x, y) : `${this.wrap(x)},${y}`
    const cache = grid ? this.values : this.offGrid
    let v = cache.get(k)
    if (v === undefined) cache.set(k, v = this.sample(x / this.N, y / this.N, kind))
    return v
  }

  // The noise: third differences (σ·√20) at 16 points, with a step far below
  // any feature; the largest. It sets the gradient step (noise ε moves a
  // patch by about ε/(3·ratio): at most tolerance / 8); a field noisier than
  // half the tolerance cannot be represented to it (reported).
  #measureNoise() {
    let noise = 0
    for (let i = 0; i < 16; i++) {
      const u = (i % 4 + .5) / 4, v = (Math.floor(i / 4) + .5) / 4, d = 2 ** -30
      const f = [0, 1, 2, 3].map(k => this.sample(u + k * d, v, 'noise'))
      if (f.every(finite)) noise = Math.max(noise, Math.abs(f[3] - 3 * f[2] + 3 * f[1] - f[0]) / Math.sqrt(20))
    }
    let ratio = Math.max(STEP_RATIO, 8 * noise / (3 * this.tolerance))
    if (ratio > 1 / 4) ratio = 1 / 4
    Object.assign(this.stats, {noise, stepRatio: ratio, noiseLimited: 2 * noise > this.tolerance || ratio === 1 / 4})
    this.ratio = ratio
  }

  // The gradient (per grid unit) at a point with value f, step h (grid
  // units): forward differences, backward where the field or the extent ends
  // (x wraps when periodic); `fallback`'s component where both fail.
  gradient(x, y, f, h, fallback) {
    const N = this.N, out = []
    const inside = (px, py) => (this.periodicX || (px >= 0 && px <= N)) && py >= 0 && py <= N
    for (const [dx, dy, axis] of [[h, 0, 1], [0, h, 2]]) {
      const a = inside(x + dx, y + dy) ? this.sample((x + dx) / N, (y + dy) / N, 'gradient') : NaN
      if (finite(a)) { out.push((a - f) / h); continue }
      const b = inside(x - dx, y - dy) ? this.sample((x - dx) / N, (y - dy) / N, 'gradient') : NaN
      out.push(finite(b) ? (f - b) / h : fallback ? fallback[axis] : 0)
    }
    return out
  }

  // Vertex data [f, ∂x, ∂y] at a grid point; its step follows the finest
  // cell (size) using it, differenced again only when that is 64 times finer
  // (the truncation error then still far below the patch's).
  vertex(x, y, size) {
    const k = this.key(x, y), h = this.ratio * size
    let v = this.vertices.get(k)
    if (v && !(v.h > 64 * h)) return v.d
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
  // and its cut points.
  clip(T, size, precision) {
    const D = T.map(p => this.vertex(p[0], p[1], size)), ok = D.map(d => finite(d[0]))
    if (ok[0] && ok[1] && ok[2]) return {pieces: [{P: T, D}], cuts: []}
    if (!ok[0] && !ok[1] && !ok[2]) return {pieces: [], cuts: []}
    const polygon = [], cuts = []
    for (let i = 0; i < 3; i++) {
      const j = (i + 1) % 3
      if (ok[i]) polygon.push({p: T[i], d: D[i]})
      if (ok[i] !== ok[j]) {
        const c = ok[i] ? this.cut(T[i], D[i], T[j], size, precision) : this.cut(T[j], D[j], T[i], size, precision)
        polygon.push(c)
        cuts.push(c.p)
      }
    }
    const pieces = []
    for (let i = 1; i + 1 < polygon.length; i++) {
      const q = [polygon[0], polygon[i], polygon[i + 1]]
      const area = (q[1].p[0] - q[0].p[0]) * (q[2].p[1] - q[0].p[1]) - (q[2].p[0] - q[0].p[0]) * (q[1].p[1] - q[0].p[1])
      if (area !== 0) pieces.push({P: q.map(x => x.p), D: q.map(x => x.d)})
    }
    return {pieces, cuts}
  }

  // --- The surface over a leaf -------------------------------------------

  // A leaf's conforming triangles [centre, p, q] (grid points).
  fan(x, y, size) {
    const c = [x + size / 2, y + size / 2], out = []
    for (let side = 0; side < 4; side++) {
      const edge = this.mesh.gridEdgePoints(x, y, size, side)
      for (let j = 0; j < edge.length - 1; j++) out.push([c, edge[j], edge[j + 1]])
    }
    return out
  }

  // A piece's control points, its centre through the field at INTERIOR.
  patch({P, D}) {
    const c = BezierTriangle.controls(P, D), [l0, l1, l2] = INTERIOR
    const f = this.value(l0 * P[0][0] + l1 * P[1][0] + l2 * P[2][0], l0 * P[0][1] + l1 * P[1][1] + l2 * P[2][1], 'interior')
    if (finite(f)) BezierTriangle.through(c, l0, l1, l2, f)
    return c
  }

  // A leaf's surface: patches [{P, c}], its data points [x, y, f] and its
  // boundary's cut points (precision: of the cuts, grid units).
  surface(x, y, size, precision) {
    const patches = [], points = [], cuts = []
    for (const T of this.fan(x, y, size)) {
      const clipped = this.clip(T, size, precision)
      cuts.push(...clipped.cuts)
      for (const piece of clipped.pieces) {
        const c = this.patch(piece), [l0, l1, l2] = INTERIOR, P = piece.P
        const q = [l0 * P[0][0] + l1 * P[1][0] + l2 * P[2][0], l0 * P[0][1] + l1 * P[1][1] + l2 * P[2][1]]
        patches.push({P, c})
        points.push([...q, this.value(q[0], q[1], 'interior')])
        for (let i = 0; i < 3; i++) points.push([P[i][0], P[i][1], piece.D[i][0]])
      }
    }
    return {patches, points, cuts}
  }

  // The value of patches [{P, c}] at (x, y) (grid units), or NaN outside them.
  static valueOf(patches, x, y) {
    const l = [0, 0, 0]
    for (const {P, c} of patches) {
      BezierTriangle.barycentric(P[0][0], P[0][1], P[1][0], P[1][1], P[2][0], P[2][1], x, y, l)
      if (l[0] >= -1e-9 && l[1] >= -1e-9 && l[2] >= -1e-9) return BezierTriangle.evaluate(c, l[0], l[1], l[2])
    }
    return NaN
  }

  // The distance (grid units) from point p to the nearest of segments.
  static distance(p, segments) {
    let best = Infinity
    for (const [a, b] of segments) {
      const dx = b[0] - a[0], dy = b[1] - a[1], len2 = dx * dx + dy * dy
      const t = len2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2)) : 0
      best = Math.min(best, Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy))
    }
    return best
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

  // --- Refinement --------------------------------------------------------

  // What a parent's patches get wrong at a cell's own data points.
  static surplus(own, parent) {
    let surplus = 0
    for (const [qx, qy, f] of own.points) {
      const e = Math.abs(f - SurfaceBuilder.valueOf(parent.patches, qx, qy))
      if (e > surplus) surplus = e
    }
    return surplus
  }

  // The convergence a cell shows: from its parent's surplus to its own,
  // extrapolated one level; no faster than cubic patches converge, no slower
  // than not at all, not at all where there is no history yet.
  static seen(surplus, parent) {
    return parent.surplus === Infinity ? 1 : Math.min(1, Math.max(1 / CONVERGENCE, surplus / parent.surplus))
  }

  // How many of a kept cell's four children fail (counted once, when needed:
  // their data is sampled for them anyway).
  family(key, precision) {
    const cell = this.parents.get(key)
    if (!cell) return 0
    if (cell.family === undefined) {
      const [x, y, p] = key.split(',').map(Number), h = p / 2
      let failing = 0
      for (const [cx, cy] of [[x, y], [x + h, y], [x, y + h], [x + h, y + h]]) {
        const surplus = SurfaceBuilder.surplus(this.surface(cx, cy, h, precision), cell)
        if (surplus * Math.max(SurfaceBuilder.seen(surplus, cell), cell.seen) > this.tolerance) failing++
      }
      cell.family = failing
    }
    return cell.family
  }

  // Whether all 16 grandchildren of a kept cell (at depth, past the start
  // grid) fail.
  area(key, depth, precision) {
    const cell = this.parents.get(key)
    if (!cell || depth < START_DEPTH) return false
    const [x, y, p] = key.split(',').map(Number), h = p / 2
    if (this.family(key, precision) < 4) return false
    for (const [cx, cy] of [[x, y], [x + h, y], [x, y + h], [x + h, y + h]]) if (this.family(`${cx},${cy},${h}`, precision) < 4) return false
    return true
  }

  // Whether to split a leaf: its error predicted from its parent's at the
  // leaf's own data points; its boundary from the parent's chords.
  decide(node, x, y, size, depth) {
    if (depth < START_DEPTH - 1) return true
    const px = this.pixels(node, x, y, size), perPixel = px === Infinity ? 0 : size / px
    const precision = Math.max(perPixel * this.resolution / 4, 1)
    const own = this.surface(x, y, size, precision)
    let surplus = Infinity, seen = 1
    const keep = () => {
      const chords = []
      for (let i = 0; i + 1 < own.cuts.length; i += 2) chords.push([own.cuts[i], own.cuts[i + 1]])
      this.parents.set(`${x},${y},${size}`, {patches: own.patches, chords, surplus, seen, up: parentKey})
      return true
    }
    const p = 2 * size, parentKey = `${x - (x % p)},${y - (y % p)},${p}`
    if (depth < START_DEPTH) return keep()
    const parent = this.parents.get(parentKey)
    surplus = SurfaceBuilder.surplus(own, parent)
    // The rate is trusted once two generations agree on it.
    seen = SurfaceBuilder.seen(surplus, parent)
    const rate = Math.max(seen, parent.seen)
    let stray = 0
    for (const c of own.cuts) stray = Math.max(stray, parent.chords.length ? SurfaceBuilder.distance(c, parent.chords) : size)
    const failing = surplus * rate > this.tolerance
    const straying = stray / 4 > Math.max(perPixel * this.resolution / 2, 1)
    if (!failing && !straying) return false
    // Not converging, and failing over an area rather than along a curve or
    // at a point: all 16 grandchildren of the cell two levels up failing
    // (a jump or a singular point leaves most of them behind). Noise or an
    // erratic field: unresolved, followed no further.
    const stalled = failing && rate >= 1 / 2 && this.area(parent.up, depth - 2, precision)
    if (px >= this.resolution && depth < FLOOR_DEPTH && !stalled) return keep()
    if (failing) this.unresolved.add(node)
    return false
  }

  build() {
    const mesh = this.mesh, stats = this.stats
    mesh.refine((node, x, y, size, depth) => {
      if (depth > stats.maxDepth) stats.maxDepth = depth
      return mesh.isLeaf(node) && this.decide(node, x, y, size, depth)
    })
    this.parents.clear()
    stats.unresolved = this.unresolved.size
    stats.nodes = mesh.nodes
    return this.#pack()
  }

  // The surface: the tree, per leaf [first, count] of its patches, and how
  // many evaluations are its data (3 per vertex, 1 per interior point).
  #pack() {
    const mesh = this.mesh, nodes = mesh.nodes, leaves = new Uint32Array(2 * nodes), out = []
    const vertexKeys = new Set(), interiorKeys = new Set()
    mesh.walk((node, x, y, size) => {
      if (!mesh.isLeaf(node)) return true
      leaves[2 * node] = out.length
      let count = 0
      const unresolved = this.unresolved.has(node)
      // Cuts are cached: their precision no longer matters.
      for (const {P, c} of this.surface(x, y, size, Infinity).patches) {
        for (const p of P) {
          out.push((p[0] - x) / size, (p[1] - y) / size)
          if (Number.isInteger(p[0]) && Number.isInteger(p[1])) vertexKeys.add(this.key(p[0], p[1]))
        }
        const [l0, l1, l2] = INTERIOR
        interiorKeys.add(`${l0 * P[0][0] + l1 * P[1][0] + l2 * P[2][0]},${l0 * P[0][1] + l1 * P[1][1] + l2 * P[2][1]}`)
        for (let i = 0; i < 10; i++) out.push(unresolved ? NaN : c[i])
        count++
      }
      leaves[2 * node + 1] = count
      return true
    })
    const stats = this.stats
    stats.patches = out.length / STRIDE
    stats.data = 3 * vertexKeys.size + interiorKeys.size
    const surface = new BezierSurface({
      extent: this.extent, periodicX: this.periodicX, visibility: this.field.visibility ?? null, tolerance: this.tolerance, resolution: this.resolution,
      depth: FLOOR_DEPTH + 3, children: mesh.children.slice(0, nodes), leaves, patches: Float32Array.from(out), stats,
    })
    stats.byteLength = surface.byteLength
    return surface
  }
}
