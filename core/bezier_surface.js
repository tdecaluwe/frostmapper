import {AbstractField} from './abstract_field.js'
import {BezierTriangle} from './bezier_triangle.js'
import {FloatTable} from './float_table.js'
import {KdMesh} from './kd_mesh.js'
import {SurfaceBuilder} from './surface_builder.js'

const finite = Number.isFinite
// A fan triangle's kind: unclipped (else its piece count, 0: none).
const WHOLE = 255
// Words per piece at run time (see #decode()).
const PIECE = 10
// at()'s test that a point is in a piece (see BezierTriangle.SELECT); the
// looser one, as before v5, only where no piece passes it (a cut's rounding).
const SELECT = BezierTriangle.SELECT, LOOSE = 1e-6
// Curve leaves with more curve segments than this get a grid of cells (#decodeCurves()).
const CELLS_MIN = 8
// The nearest curve segment part found (#insideCurve(); no allocation): its
// squared distance, segment, parameter on the segment's leaf part, and
// whether that is a cut at a cell's side.
const near = {best: Infinity, j: -1, t: 0, cut: false}
// Whether (gx, gy) is strictly left of p→q.
const leftOf = (px, py, qx, qy, gx, gy) => (qx - px) * (gy - py) - (qy - py) * (gx - px) > 0
const nearer = (K, j, rx, ry) => {
  const q = 6 * j, ax = K[q], ay = K[q + 1], bx = K[q + 2], by = K[q + 3]
  if (ax !== ax) return
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy
  let t = l2 ? ((rx - ax) * dx + (ry - ay) * dy) / l2 : 0
  t = t < 0 ? 0 : t > 1 ? 1 : t
  const ex = rx - ax - t * dx, ey = ry - ay - t * dy, d = ex * ex + ey * ey
  if (d < near.best) { near.best = d; near.j = j; near.t = t; near.cut = false }
}
// The same for the segment's part within the cell [x0, x1] × [y0, y1].
const nearerIn = (K, j, rx, ry, x0, y0, x1, y1) => {
  const q = 6 * j, ax = K[q], ay = K[q + 1], bx = K[q + 2], by = K[q + 3]
  if (!clipTest(ax, ay, bx, by, x0, y0, x1, y1)) return
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy
  let t = l2 ? ((rx - ax) * dx + (ry - ay) * dy) / l2 : 0
  const c0 = clipT0, c1 = clipT1
  t = t < c0 ? c0 : t > c1 ? c1 : t
  const ex = rx - ax - t * dx, ey = ry - ay - t * dy, d = ex * ex + ey * ey
  if (d < near.best) { near.best = d; near.j = j; near.t = t; near.cut = (t === c0 && c0 > 0) || (t === c1 && c1 < 1) }
}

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
 * The surface: each leaf of a conforming tree (KdMesh) is fanned from its
 * centre through its corners and those of finer neighbours (across a
 * periodic seam too). A vertex carries the field's value and gradient; a
 * triangle's edges are the Hermite cubics between its vertices (so the
 * surface is continuous everywhere, but across a jump's chords), its centre
 * goes through the field at one interior point (so it is exact for cubics).
 * Where the field is undefined the surface is too (triangles are clipped at
 * the domain's boundary); unresolved leaves (a singular point, a jump not
 * followed, noise beyond tolerance) are undefined.
 *
 * Data (v5): extent, periodicX, tolerance, resolution, depth (the grid is
 * 2^depth per axis), children (KdMesh's encoding: since v3 a split may
 * halve one axis only, so leaves are rectangles), offset (a number: values
 * are stored relative to it), and, the leaves taken in KdMesh.walk() order
 * and each leaf's fan in its order (from the centre, sides bottom, right,
 * top, left, counter-clockwise; the fan is the tree's, not stored):
 * - kinds (Uint8Array): per fan triangle, 255 for the whole triangle, else
 *   the number of pieces it is clipped into (0: none, undefined);
 * - refs (Uint16Array): per piece of a clipped triangle its corners: 0…2 the
 *   triangle's own, 3 + i the leaf's off-grid point i (numbered in order of
 *   first use, consecutively over the leaves);
 * - points (Float32Array): per off-grid point (a cut at the domain's
 *   boundary or a jump: one per side) its position relative to the leaf in
 *   the leaf's width and height, and its data f − offset, ∂x, ∂y, each as a
 *   pair (a Float32, the remainder: the value is their sum);
 * - vertices (Float32Array): per grid vertex, numbered in order of first
 *   use (a whole triangle's corners, a piece's grid corners; x wraps when
 *   periodic), its data f − offset (a pair), ∂x, ∂y (per grid unit);
 * - fine (Uint8Array, optional): per vertex a bit (vertex i: bit i & 7 of
 *   byte i >> 3), set where its gradient is stored finer: its ∂x, ∂y
 *   remainders are then the next pair in fineData (Float32Array);
 * - centres (Float32Array): per piece (a whole triangle is one) its centre
 *   control point b111 less its prediction from its corners' data as read
 *   (BezierTriangle.storedPrediction()); NaN on an unresolved leaf's;
 * - crossed (Uint8Array, optional): built with a field's domain (see
 *   SurfaceBuilder: domainParts()), per leaf a bit (leaf i: bit i & 7 of
 *   byte i >> 3), set where the domain's boundary may cross the leaf;
 * - curveLeaves, curves (v4, optional): see the constructor;
 * and stats (diagnostics, not part of the format). A piece's other control
 * points are its corners' Hermite data (BezierTriangle.controls()). The
 * builder certifies what is stored: each leaf's tolerance is charged the
 * stored data's distance from the data it was tested on, and at()'s
 * rounding (SurfaceBuilder: #storageCharge(); docs/bezier-surface.md §2).
 * Data v2 to v4 (no offset; vertices' data, centres in one Float32 each;
 * points five Float32 each) still reads, and is written back as it was.
 *
 * The domain itself is not data (its constraints evaluate the field's own
 * transforms): fromField() keeps the field as `domain`; deserialize() takes
 * it again. at() is null where one of domain.domainParts(p) is above 0 (or
 * where they are unknown) on a crossed leaf; without the domain, crossed
 * leaves are not clipped.
 */
export class BezierSurface extends AbstractField {
  static MODULE = import.meta.url
  static TYPE = 'bezier-surface'
  static VERSION = 5
  // v2 (a quadtree: every split in both axes) reads as v3 does; a v2 reader
  // would misread v3's one-axis splits, hence the bump. v5 stores values
  // relative to an offset, centres as residuals, finer data where needed.
  static READS = [2, 3, 4, 5]

  /**
   * @param field an AbstractField, or an object with at(p) → number | null,
   *   extent, periodicX and optionally visibility (kept, not used) and a
   *   domain: domainParts(p), unclipped(p) (see SurfaceBuilder; kept: at()
   *   clips by it)
   * @param options.tolerance the largest value error
   * @param options.resolution the smallest detail refined, in metric units
   * @param options.metric (point, value) → [a, b, c] (see ResolutionMetric);
   *   default: ResolutionMetric.plain(field.extent)
   * @param options.smoothness a bound K on the field's 5th partial
   *   derivatives (value units per coordinate unit⁵): a number, or six
   *   per partial [K50, K41, K32, K23, K14, K05] (K_ab ≥ |∂x^a∂y^b f|), or
   *   box [x0, y0, x1, y1] → either | null (null: unknown there); default
   *   field.smoothness. Where given, every leaf is certified within the
   *   tolerance with no assumption beyond K itself (docs/bezier-surface.md
   *   §1, §5.9); a K the field does not satisfy voids the proof.
   */
  static fromField(field, {tolerance = .003, resolution = 1, metric = null, smoothness = null} = {}) {
    if (!(tolerance > 0 && resolution > 0)) throw Error('Invalid surface accuracy')
    return new BezierSurface(new SurfaceBuilder(field, {tolerance, resolution, metric, smoothness}).build())
  }

  /** From the packed data (see serialize()). */
  constructor({version = null, extent, periodicX = false, visibility = null, domain = null, tolerance, resolution, depth, children, offset, vertices, fine = null, fineData = null, kinds, refs, points, centres, crossed = null, curveLeaves = null, curves = null, stats = {}}) {
    super()
    Object.assign(this, {extent: [...extent], periodicX, visibility, tolerance, resolution, stats})
    this.N = 2 ** depth
    Object.assign(this, {children, vertices, kinds, refs, points, centres})
    // v5: values relative to `offset`, centres residuals (k = 1), some
    // vertices' data finer (fine, fineData); before, absolute (k = 0).
    // (Untagged data: v5 has an offset.)
    this.version = version ?? (offset === undefined ? 4 : BezierSurface.VERSION)
    this.v5 = this.version >= 5
    this.offset = this.v5 ? offset : 0
    if (this.v5 && fine) Object.assign(this, {fine, fineData})
    if (crossed) Object.assign(this, {crossed, domain})
    // v4: the supplied boundary curves (grid coordinates, a NaN pair after
    // each component) and per leaf a bit: clipped by them at the query.
    if (curveLeaves && curves && curves.length) Object.assign(this, {curveLeaves, curves})
    this.#decode()
  }

  // What at() reads, from the data: per node its pieces [first, count]; per
  // piece (PIECE words, one cache line or so) its corners relative to the
  // leaf (in leaf sizes: Float32 holds them exactly), its centre control,
  // and its corners' data offsets (Int32: ≥ 0 in vertices, else −1 − the
  // offset in points).
  #decode() {
    const N = this.N, periodic = this.periodicX, mesh = new KdMesh({N, periodicX: periodic, children: this.children})
    const {kinds, refs, points} = this, pieces = this.centres.length, v5 = this.v5, stride = v5 ? 8 : 5
    const leafPieces = new Uint32Array(2 * mesh.nodes), corners = new Float32Array(PIECE * pieces), data = new Int32Array(corners.buffer)
    const vertexIndex = new FloatTable(1, Int32Array)
    let nk = 0, nr = 0, piece = 0, off = 0, vertexCount = 0, leaf = 0
    // With a domain: per node whether at() clips it.
    const clipped = this.crossed ? new Uint8Array(mesh.nodes) : null
    const curveNode = this.curveLeaves ? new Uint8Array(mesh.nodes) : null, ext = [], leafExt = this.curveLeaves ? new Uint32Array(2 * mesh.nodes) : null
    let tleaf = 0
    // A grid corner's vertex (numbered at first use): its data's offset.
    const vertex = p => {
      const key = p[1] * (N + 1) + (periodic ? ((p[0] % N) + N) % N : p[0])
      let v = vertexIndex.get(key)
      if (v === undefined) vertexIndex.set(key, 0, v = vertexCount++)
      return 3 * v
    }
    mesh.walk((node, x, y, w, h) => {
      if (!mesh.isLeaf(node)) return true
      if (clipped) clipped[node] = this.crossed[leaf >> 3] >> (leaf & 7) & 1, leaf++
      const isCurve = curveNode && (curveNode[node] = this.curveLeaves[tleaf >> 3] >> (tleaf & 7) & 1, tleaf++, curveNode[node])
      if (leafExt) leafExt[2 * node] = ext.length / 7
      const c = [x + w / 2, y + h / 2]
      let used = 0
      const grid = (i, p) => {
        corners[PIECE * piece + 2 * i] = (p[0] - x) / w
        corners[PIECE * piece + 2 * i + 1] = (p[1] - y) / h
        data[PIECE * piece + 7 + i] = vertex(p)
      }
      leafPieces[2 * node] = piece
      for (let side = 0; side < 4; side++) {
        const edge = mesh.gridEdgePoints(x, y, w, h, side)
        for (let j = 0; j + 1 < edge.length; j++) {
          const T = [c, edge[j], edge[j + 1]], kind = kinds[nk++]
          if (kind === WHOLE) {
            for (let i = 0; i < 3; i++) grid(i, T[i])
            piece++
            continue
          }
          if (isCurve) for (let k = 0; k < kind; k++) {
            let off = 0
            for (let i = 0; i < 3; i++) if (refs[nr + 3 * k + i] >= 3) off++
            if (off === 2) ext.push((T[0][0] - x) / w, (T[0][1] - y) / h, (T[1][0] - x) / w, (T[1][1] - y) / h, (T[2][0] - x) / w, (T[2][1] - y) / h, piece + k)
          }
          for (let k = 0; k < kind; k++, piece++) for (let i = 0; i < 3; i++) {
            const ref = refs[nr++]
            if (ref < 3) { grid(i, T[ref]); continue }
            const o = off + ref - 3
            corners[PIECE * piece + 2 * i] = points[stride * o]
            corners[PIECE * piece + 2 * i + 1] = points[stride * o + 1]
            data[PIECE * piece + 7 + i] = -1 - 3 * o
            used = Math.max(used, ref - 2)
          }
        }
      }
      leafPieces[2 * node + 1] = piece - leafPieces[2 * node]
      if (leafExt) leafExt[2 * node + 1] = ext.length / 7 - leafExt[2 * node]
      off += used
      return true
    })
    vertexIndex.release()
    if (clipped && leaf > 8 * this.crossed.length || nk !== kinds.length || nr !== refs.length || piece !== pieces || stride * off !== points.length || (v5 ? 4 : 3) * vertexCount !== this.vertices.length) {
      throw Error('BezierSurface: data inconsistent with its tree')
    }
    for (let i = 0; i < pieces; i++) corners[PIECE * i + 6] = this.centres[i]
    this.#decodeData(off)
    this.leafPieces = leafPieces
    this.clipped = clipped
    if (curveNode) this.#decodeCurves(mesh, curveNode, leafExt, ext)
    this.pieces = corners
    this.pieceData = data
  }

  // The corners' data as at() reads it (Float64, [f, ∂x, ∂y] each; f
  // relative to the offset since v5): per vertex (vertexData) and per
  // off-grid point (pointData). v5: a vertex's [f, f's remainder, ∂x, ∂y]
  // in Float32 (f the pair's sum, exact in Float64), its gradient plus,
  // where its fine bit is set, the next pair of remainders in fineData; a
  // point's data as Float32 pairs.
  #decodeData(count) {
    const v = this.vertices, p = this.points, Q = new Float64Array(3 * count)
    let V
    if (this.v5) {
      const n = v.length / 4
      V = new Float64Array(3 * n)
      for (let i = 0; i < n; i++) { V[3 * i] = v[4 * i] + v[4 * i + 1]; V[3 * i + 1] = v[4 * i + 2]; V[3 * i + 2] = v[4 * i + 3] }
      if (this.fine) {
        const bits = this.fine, lo = this.fineData
        let k = 0
        for (let i = 0; i < n; i++) if (bits[i >> 3] >> (i & 7) & 1) { V[3 * i + 1] += lo[k]; V[3 * i + 2] += lo[k + 1]; k += 2 }
        if (k !== lo.length) throw Error('BezierSurface: data inconsistent with its tree')
      }
      for (let i = 0; i < count; i++) for (let j = 0; j < 3; j++) Q[3 * i + j] = p[8 * i + 2 + 2 * j] + p[8 * i + 3 + 2 * j]
    } else {
      V = Float64Array.from(v)
      for (let i = 0; i < count; i++) for (let j = 0; j < 3; j++) Q[3 * i + j] = p[5 * i + 2 + j]
    }
    this.vertexData = V
    this.pointData = Q
  }

  // Per curve leaf its curve segments (vertex index i: i → i + 1,
  // with an x shift when periodic), and its extensions (fan triangle, piece).
  #decodeCurves(mesh, curveNode, leafExt, ext) {
    const C = this.curves, N = this.N, lists = new Map()
    const n = C.length / 2
    const visit = (i, o, ax, ay, bx, by) => {
      const walk = (node, x, y, w, h) => {
        if (!segRect(ax, ay, bx, by, x, y, x + w, y + h)) return
        if (mesh.isLeaf(node)) {
          if (curveNode[node]) { let l = lists.get(node); if (!l) lists.set(node, l = []); l.push(i, o) }
          return
        }
        for (const [k, kx, ky, kw, kh] of KdMesh.kids(mesh.children[node], x, y, w, h)) walk(k, kx, ky, kw, kh)
      }
      walk(0, 0, 0, N, N)
    }
    for (let i = 0; i + 1 < n; i++) {
      const ax = C[2 * i], ay = C[2 * i + 1], bx = C[2 * i + 2], by = C[2 * i + 3]
      if (!finite(ax) || !finite(bx)) continue
      const k = this.periodicX ? -Math.floor(Math.min(ax, bx) / N) * N : 0
      visit(i, k, ax + k, ay, bx + k, by)
      if (this.periodicX && Math.max(ax, bx) + k > N) visit(i, k - N, ax + k - N, ay, bx + k - N, by)
    }
    const start = new Uint32Array(mesh.nodes + 1), segs = []
    for (let node = 0; node < mesh.nodes; node++) {
      start[node] = segs.length / 2
      const l = lists.get(node)
      if (l) for (const v of l) segs.push(v)
    }
    start[mesh.nodes] = segs.length / 2
    this.curveStart = start
    this.curveSegs = Float64Array.from(segs)
    // Per curve leaf, each segment's part in it (precomputed clip): ax, ay,
    // bx, by (grid, relative to the leaf's corner; Float32), whether each end is a cut (not a curve vertex): 6 floats.
    {
      const clip = new Float64Array(6 * (segs.length / 2))
      mesh.walk((node, x, y, w, h) => {
        if (!mesh.isLeaf(node)) return true
        for (let j = start[node]; j < start[node + 1]; j++) {
          const i = segs[2 * j], o = segs[2 * j + 1], ax = C[2 * i] + o, ay = C[2 * i + 1], bx = C[2 * i + 2] + o, by = C[2 * i + 3], q = 6 * j
          if (!clipTest(ax, ay, bx, by, x, y, x + w, y + h)) { clip[q] = NaN; continue }
          clip[q] = ax + clipT0 * (bx - ax) - x; clip[q + 1] = ay + clipT0 * (by - ay) - y; clip[q + 2] = ax + clipT1 * (bx - ax) - x; clip[q + 3] = ay + clipT1 * (by - ay) - y
          clip[q + 4] = clipT0 > 0 ? 1 : 0; clip[q + 5] = clipT1 < 1 ? 1 : 0
        }
        return true
      })
      this.curveClip = clip
    }
    // Leaves with many segments: a G × G grid of cells each (G a power of 2,
    // about two cells per segment, 4 to 32 a side). A cell no segment part
    // meets lies in one region of the leaf: its side, decided once (at its
    // centre); else the parts meeting it (by node: cellsAt).
    const cellsAt = new Map(), clip = this.curveClip
    let cellBytes = 0
    mesh.walk((node, x, y, w, h) => {
      const n = start[node + 1] - start[node]
      if (!mesh.isLeaf(node) || n <= CELLS_MIN) return true
      const G = Math.min(32, Math.max(4, 2 ** Math.ceil(Math.log2(Math.sqrt(2 * n))))), cw = w / G, chh = h / G
      const lists = Array.from({length: G * G}, () => []), state = new Int8Array(G * G)
      for (let j = start[node]; j < start[node + 1]; j++) {
        const q = 6 * j, ax = clip[q], ay = clip[q + 1], bx = clip[q + 2], by = clip[q + 3]
        if (ax !== ax) continue
        const i0 = Math.max(0, Math.floor(Math.min(ax, bx) / cw) - 1), i1 = Math.min(G - 1, Math.floor(Math.max(ax, bx) / cw) + 1)
        const k0 = Math.max(0, Math.floor(Math.min(ay, by) / chh) - 1), k1 = Math.min(G - 1, Math.floor(Math.max(ay, by) / chh) + 1)
        for (let k = k0; k <= k1; k++) for (let i = i0; i <= i1; i++) if (clipTest(ax, ay, bx, by, i * cw, k * chh, (i + 1) * cw, (k + 1) * chh)) lists[k * G + i].push(j)
      }
      const first = new Uint32Array(G * G + 1)
      for (let c = 0; c < G * G; c++) first[c + 1] = first[c] + lists[c].length
      const parts = new Uint32Array(first[G * G])
      for (let c = 0; c < G * G; c++) {
        parts.set(lists[c], first[c])
        if (lists[c].length) { state[c] = -1; continue }
        const gx = x + (c % G + .5) * cw, gy = y + (Math.floor(c / G) + .5) * chh
        near.best = Infinity; near.j = -1; near.cut = false
        for (let j = start[node]; j < start[node + 1]; j++) nearer(clip, j, gx - x, gy - y)
        state[c] = this.#side(node, gx, gy) ? 1 : 0
      }
      cellsAt.set(node, {G, cw, ch: chh, state, first, parts})
      cellBytes += state.byteLength + first.byteLength + parts.byteLength
      return true
    })
    this.cellsAt = cellsAt
    this.cellBytes = cellBytes
    this.leafExt = leafExt
    this.ext = Float64Array.from(ext)
  }

  // Whether grid point (gx, gy) of curve leaf `node` (x, y, w, h)
  // is in the domain: by the nearest point of the leaf's curve portions (none
  // between: exact) and the side of it, the domain on the curve's left; at a
  // vertex, by its wedge.
  #insideCurve(node, x, y, w, h, gx, gy) {
    const K = this.curveClip, rx = gx - x, ry = gy - y
    const j0 = this.curveStart[node], j1 = this.curveStart[node + 1]
    near.best = Infinity; near.j = -1; near.cut = false
    if (j1 - j0 <= CELLS_MIN) for (let j = j0; j < j1; j++) nearer(K, j, rx, ry)
    else {
      // The point's cell: its side, or the nearest of the parts meeting it,
      // clipped to it (a cut at its side counts as a cut end).
      const {G, cw, ch, state, first, parts} = this.cellsAt.get(node)
      const i = Math.min(G - 1, Math.floor(rx / cw)), k = Math.min(G - 1, Math.floor(ry / ch)), c = k * G + i
      if (state[c] >= 0) return state[c] === 1
      const cx0 = i * cw, cy0 = k * ch, cx1 = cx0 + cw, cy1 = cy0 + ch
      for (let n = first[c], end = first[c + 1]; n < end; n++) nearerIn(K, parts[n], rx, ry, cx0, cy0, cx1, cy1)
    }
    return this.#side(node, gx, gy)
  }

  // The side of (gx, gy) by near (the nearest part found): the segment's own
  // where the point is nearest to its interior or a cut end; at a vertex, its
  // wedge. True (inside) when no part was found.
  #side(node, gx, gy) {
    const C = this.curves, K = this.curveClip, S = this.curveSegs, j = near.j
    if (j < 0) return true
    const bi = S[2 * j], bo = S[2 * j + 1], bt = near.t, q = 6 * j
    // At a cut end (the leaf's side), the segment's own side; else, at a vertex, its wedge.
    const bend = near.cut || (bt === 0 && K[q + 4] === 1) || (bt === 1 && K[q + 5] === 1)
    const ax = C[2 * bi] + bo, ay = C[2 * bi + 1], bx = C[2 * bi + 2] + bo, by = C[2 * bi + 3]
    const L = leftOf(ax, ay, bx, by, gx, gy)
    if (bend || (bt > 0 && bt < 1)) return L
    // At a vertex: its other segment (if any).
    const v = bt <= 0 ? bi : bi + 1, prev = v - 1, next = v + 1
    if (prev < 0 || next >= C.length / 2 || !finite(C[2 * prev]) || !finite(C[2 * next])) return L
    const px = C[2 * prev] + bo, py = C[2 * prev + 1], vx = C[2 * v] + bo, vy = C[2 * v + 1], nx = C[2 * next] + bo, ny = C[2 * next + 1]
    const L1 = leftOf(px, py, vx, vy, gx, gy), L2 = leftOf(vx, vy, nx, ny, gx, gy)
    return (vx - px) * (ny - vy) - (vy - py) * (nx - vx) > 0 ? L1 && L2 : L1 || L2
  }

  /** The bytes of the data (what serialize() gives). */
  get dataByteLength() {
    return this.children.byteLength + this.vertices.byteLength + (this.fine ? this.fine.byteLength + this.fineData.byteLength : 0) + this.kinds.byteLength + this.refs.byteLength + this.points.byteLength + this.centres.byteLength + (this.crossed?.byteLength ?? 0) + (this.curveLeaves ? this.curveLeaves.byteLength + this.curves.byteLength : 0)
  }

  /** The bytes held: the data and what at() reads. */
  get byteLength() {
    return this.dataByteLength + this.leafPieces.byteLength + this.pieces.byteLength + this.vertexData.byteLength + this.pointData.byteLength + (this.curveSegs ? this.curveSegs.byteLength + this.curveStart.byteLength + this.leafExt.byteLength + this.ext.byteLength + (this.curveClip?.byteLength ?? 0) + this.cellBytes : 0)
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
    let node = 0, x = 0, y = 0, w = N, h = N, c
    while ((c = children[node])) {
      const split = c & 3
      let ix = 0, iy = 0
      if (split & 1) { w /= 2; ix = gx >= x + w ? 1 : 0; x += ix * w }
      if (split & 2) { h /= 2; iy = gy >= y + h ? 1 : 0; y += iy * h }
      node = (c >>> 2) + (split === 3 ? ix + 2 * iy : ix + iy)
    }
    const lx = (gx - x) / w, ly = (gy - y) / h
    if (this.clipped?.[node] && this.domain && this.leafPieces[2 * node + 1] && !this.#inDomain(u, v)) return null
    const curve = this.curveSegs && this.curveStart[node + 1] > this.curveStart[node]
    if (curve && !this.#insideCurve(node, x, y, w, h, gx, gy)) return null
    // The first piece holding the point (up to rounding: SELECT); where
    // none does, the first within LOOSE of it.
    const p = this.pieces
    let loose = -1
    for (let i = this.leafPieces[2 * node], end = i + this.leafPieces[2 * node + 1]; i < end; i++) {
      // Barycentric coordinates (as BezierTriangle.barycentric()).
      const o = PIECE * i, x0 = p[o], y0 = p[o + 1], x1 = p[o + 2], y1 = p[o + 3], x2 = p[o + 4], y2 = p[o + 5]
      const det = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0)
      const l1 = ((lx - x0) * (y2 - y0) - (x2 - x0) * (ly - y0)) / det, l2 = ((x1 - x0) * (ly - y0) - (lx - x0) * (y1 - y0)) / det, l0 = 1 - l1 - l2
      if (l0 >= -SELECT && l1 >= -SELECT && l2 >= -SELECT) {
        // Its value (inline: #value()'s, BezierTriangle.storedValue()'s):
        // the controls of BezierTriangle.controls() from the corners' data,
        // the centre the prediction (storedPrediction()'s expression, bit
        // for bit) plus its residual (v5; before, the centre itself).
        const data = this.pieceData, centre = p[o + 6]
        if (!finite(centre)) return null
        const da = data[o + 7], db = data[o + 8], dc = data[o + 9], v = this.vertexData, q = this.pointData
        const A = da >= 0 ? v : q, a = da >= 0 ? da : -1 - da, B = db >= 0 ? v : q, b = db >= 0 ? db : -1 - db, C = dc >= 0 ? v : q, c = dc >= 0 ? dc : -1 - dc
        const ex = (x1 - x0) * w, ey = (y1 - y0) * h, fx = (x2 - x0) * w, fy = (y2 - y0) * h, gx2 = (x2 - x1) * w, gy2 = (y2 - y1) * h
        const f0 = A[a], f1 = B[b], f2 = C[c]
        const b210 = f0 + (A[a + 1] * ex + A[a + 2] * ey) / 3, b201 = f0 + (A[a + 1] * fx + A[a + 2] * fy) / 3
        const b120 = f1 - (B[b + 1] * ex + B[b + 2] * ey) / 3, b021 = f1 + (B[b + 1] * gx2 + B[b + 2] * gy2) / 3
        const b102 = f2 - (C[c + 1] * fx + C[c + 2] * fy) / 3, b012 = f2 - (C[c + 1] * gx2 + C[c + 2] * gy2) / 3
        const b111 = this.v5 ? (b210 + b201 + b120 + b021 + b102 + b012) / 4 - (f0 + f1 + f2) / 6 + centre : centre
        return this.offset + (f0 * l0 * l0 * l0 + f1 * l1 * l1 * l1 + f2 * l2 * l2 * l2
          + 3 * (b210 * l0 * l0 * l1 + b201 * l0 * l0 * l2 + b120 * l1 * l1 * l0 + b021 * l1 * l1 * l2 + b102 * l2 * l2 * l0 + b012 * l2 * l2 * l1)
          + 6 * b111 * l0 * l1 * l2)
      }
      if (loose < 0 && l0 >= -LOOSE && l1 >= -LOOSE && l2 >= -LOOSE) loose = i
    }
    if (loose >= 0) return this.#evaluate(loose, lx, ly, w, h)
    if (!curve) return null
    // Beyond a boundary chord, within its fan triangle: the chord piece's
    // polynomial, extrapolated.
    const E = this.ext
    for (let k = this.leafExt[2 * node], end = k + this.leafExt[2 * node + 1]; k < end; k++) {
      const o = 7 * k, x0 = E[o], y0 = E[o + 1], x1 = E[o + 2], y1 = E[o + 3], x2 = E[o + 4], y2 = E[o + 5]
      const det = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0)
      const l1 = ((lx - x0) * (y2 - y0) - (x2 - x0) * (ly - y0)) / det, l2 = ((x1 - x0) * (ly - y0) - (lx - x0) * (y1 - y0)) / det, l0 = 1 - l1 - l2
      if (l0 >= -LOOSE && l1 >= -LOOSE && l2 >= -LOOSE) return this.#evaluate(E[o + 6], lx, ly, w, h)
    }
    return null
  }

  // Piece i's polynomial at leaf-relative (lx, ly), outside it too.
  #evaluate(i, lx, ly, w, h) {
    const p = this.pieces, o = PIECE * i, x0 = p[o], y0 = p[o + 1], x1 = p[o + 2], y1 = p[o + 3], x2 = p[o + 4], y2 = p[o + 5]
    const det = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0)
    const l1 = ((lx - x0) * (y2 - y0) - (x2 - x0) * (ly - y0)) / det, l2 = ((x1 - x0) * (ly - y0) - (lx - x0) * (y1 - y0)) / det
    return this.#value(o, 1 - l1 - l2, l1, l2, w, h)
  }

  // The piece at word o's value at barycentrics (l0, l1, l2) (null on an
  // unresolved leaf): its controls from its corners' data and its edges
  // (BezierTriangle.controls(), as stored: storedValue()), plus the offset.
  #value(o, l0, l1, l2, w, h) {
    const p = this.pieces, data = this.pieceData, centre = p[o + 6]
    if (!finite(centre)) return null
    const x0 = p[o], y0 = p[o + 1], x1 = p[o + 2], y1 = p[o + 3], x2 = p[o + 4], y2 = p[o + 5]
    const da = data[o + 7], db = data[o + 8], dc = data[o + 9], v = this.vertexData, q = this.pointData
    const A = da >= 0 ? v : q, a = da >= 0 ? da : -1 - da, B = db >= 0 ? v : q, b = db >= 0 ? db : -1 - db, C = dc >= 0 ? v : q, c = dc >= 0 ? dc : -1 - dc
    const ex = (x1 - x0) * w, ey = (y1 - y0) * h, fx = (x2 - x0) * w, fy = (y2 - y0) * h, gx = (x2 - x1) * w, gy = (y2 - y1) * h
    const f0 = A[a], f1 = B[b], f2 = C[c]
    const b210 = f0 + (A[a + 1] * ex + A[a + 2] * ey) / 3, b201 = f0 + (A[a + 1] * fx + A[a + 2] * fy) / 3
    const b120 = f1 - (B[b + 1] * ex + B[b + 2] * ey) / 3, b021 = f1 + (B[b + 1] * gx + B[b + 2] * gy) / 3
    const b102 = f2 - (C[c + 1] * fx + C[c + 2] * fy) / 3, b012 = f2 - (C[c + 1] * gx + C[c + 2] * gy) / 3
    const b111 = this.v5 ? (b210 + b201 + b120 + b021 + b102 + b012) / 4 - (f0 + f1 + f2) / 6 + centre : centre
    return this.offset + (f0 * l0 * l0 * l0 + f1 * l1 * l1 * l1 + f2 * l2 * l2 * l2
      + 3 * (b210 * l0 * l0 * l1 + b201 * l0 * l0 * l2 + b120 * l1 * l1 * l0 + b021 * l1 * l1 * l2 + b102 * l2 * l2 * l0 + b012 * l2 * l2 * l1)
      + 6 * b111 * l0 * l1 * l2)
  }

  // Whether normalized (u, v) is within the domain: every constraint ≤ 0.
  #inDomain(u, v) {
    const e = this.extent
    let g
    try { g = this.domain.domainParts([e[0] + u * (e[2] - e[0]), e[1] + v * (e[3] - e[1])]) } catch { return false }
    if (!g?.length) return false
    for (const x of g) if (!(x <= 0)) return false
    return true
  }

  serialize() {
    const {extent, periodicX, tolerance, resolution, children, offset, vertices, kinds, refs, points, centres, stats} = this
    // (Data read from an older version is written as it was, tagged so.)
    return {...this.v5 ? {offset} : {version: this.version}, extent, periodicX, tolerance, resolution, depth: Math.log2(this.N), children, vertices, ...this.fine ? {fine: this.fine, fineData: this.fineData} : {}, kinds, refs, points, centres, ...this.crossed ? {crossed: this.crossed} : {}, ...this.curveLeaves ? {curveLeaves: this.curveLeaves, curves: this.curves} : {}, stats}
  }

  /**
   * The visibility (functions) is not data: pass it again, if wanted; so is
   * the domain (an object with domainParts(), the field it was built from).
   */
  static deserialize(data, {visibility = null, domain = null} = {}) {
    return new BezierSurface({...data, visibility, domain})
  }
}

// Helpers: whether segment a→b meets the closed rectangle; its part in it [t0, t1] or null.
let clipT0 = 0, clipT1 = 1
// Liang–Barsky: whether a→b meets the rectangle; its part [clipT0, clipT1] (no allocation).
const clipTest = (ax, ay, bx, by, x0, y0, x1, y1) => {
  let t0 = 0, t1 = 1
  const dx = bx - ax, dy = by - ay
  for (let k = 0; k < 4; k++) {
    const p = k === 0 ? -dx : k === 1 ? dx : k === 2 ? -dy : dy, q = k === 0 ? ax - x0 : k === 1 ? x1 - ax : k === 2 ? ay - y0 : y1 - ay
    if (p === 0) { if (q < 0) return false; continue }
    const r = q / p
    if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r }
    else { if (r < t0) return false; if (r < t1) t1 = r }
  }
  clipT0 = t0; clipT1 = t1
  return true
}
const clipRect = (ax, ay, bx, by, x0, y0, x1, y1) => clipTest(ax, ay, bx, by, x0, y0, x1, y1) ? [clipT0, clipT1] : null
const segRect = clipTest
