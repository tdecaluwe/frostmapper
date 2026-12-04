import {BezierTriangle} from './bezier_triangle.js'
import {EdgeCutter} from './edge_cutter.js'
import {FieldSampler} from './field_sampler.js'
import {KdMesh} from './kd_mesh.js'
import {ResolutionMetric} from './resolution_metric.js'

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
// A Hermite edge with one end's slope off by δ deviates by L·δ/8 at its
// midpoint, by up to L·δ·4/27 along it: a midpoint residual bounds the edge's
// error times this.
const EDGE_PEAK = 32 / 27
// Look-ahead: a leaf predicted to fail is split only if its own patches'
// error at its children's data points, times LOOK_MARGIN, exceeds the
// tolerance. The margin covers the error between those points: at most 1.15
// times theirs for the quartic (h⁴) term (stencil gradients leave no h²
// term to cover).
const LOOK_MARGIN = 1.25
// The child vertices are read first; the child interior points too where the
// error there fell faster than cubic patches converge, LOOK_DROP times more
// than the surplus (a feature or a gradient error the vertices straddle).
const LOOK_DROP = 1 / 32
// That bound is the quartic term's: it holds once the leaf's own error has
// converged from its parent's as cubic patches do (by 1/16, sampled by
// at most 1.23 either way), not where it fell by less than this (a singular
// point, a feature, higher-order terms still in play): there it splits.
const LOOK_RATE = 1 / 8
// A leaf's predicted error (its surplus times the rate) is trusted where the
// rate shows convergence over two generations as cubic patches converge
// (LOOK_RATE, the look-ahead's test of it). Slower (a singular point, noise,
// a feature not yet resolved; or a rate read off a few points, most of them
// the parent's own data), the error is not extrapolated, and the spread
// between the sampled maximum and the true one is unbounded. Such a leaf,
// within a generation's convergence of failing, is measured at its
// children's data points instead (see measured()): the error between them
// taken as up to UNTRUSTED_MARGIN times theirs (no quartic term to bound
// it). Below the resolution it is unresolved: unresolved costs nothing, a
// wrong value is the worst outcome. The look-ahead veto needs a trusted rate
// too, or else the same measured evidence (see decide()).
const TRUST_RATE = LOOK_RATE
const UNTRUSTED_MARGIN = 2
// Margins certified by linear programming (docs/bezier-surface-constants.md,
// cited as §): to leading (quartic) order, the worst field a leaf's checks
// admit, over the configurations of finer neighbours on its sides.
// - The prediction: its surplus·rate times PRED_MARGIN within the
//   tolerance, the spokes times SPOKE_MARGIN (§3.2: worst 0.9999 τ over
//   the 45 configurations with the parent's sides unsplit; without the
//   margins 1.563 τ in the plain fan, up to 35 τ with finer neighbours). The surplus is the larger of the parent's fan's and its
//   plain fan's (§3.1: a fan with a finer neighbour's vertex on a side
//   leaves the surplus blind there; see plainPatches()).
const PRED_MARGIN = 1.8
const SPOKE_MARGIN = 1.25
// - The look-ahead kept on its 8 child vertices alone (the interior not
//   read): VERTEX_MARGIN times their error within the limit (§3.3: worst
//   0.9996 τ; 2.11 τ at LOOK_MARGIN).
const VERTEX_MARGIN = 2.75
// - The look-ahead on a fan whose side shared with a sibling carries a
//   finer vertex (the sibling split): the 24 points miss errors the plain
//   fan's would not (ρ up to 5.27 against 1.178): this margin, the interior
//   always read, and the residual within the tolerance (§3.4). Rule E (an
//   untrusted leaf predicted to fail, measured: untrustedAccepted()) on such
//   a fan takes it too in place of UNTRUSTED_MARGIN: its quartic part is
//   then 0.994 τ at most over the 171 configurations, against 1.987 τ at
//   UNTRUSTED_MARGIN (0.589 τ on every fan without the split; §3.6).
const SPLIT_LOOK_MARGIN = 5.3
// A clipped leaf has no uniform constant (a small piece is seen by no
// check: §2, §7): it is accepted on its own certified bound (clippedBound(),
// §8.1). Numerical floors of that computation, far below
// anything it decides on:
// - a group of rows measured 0 is bounded by this fraction of the
//   tolerance (else its rows would weigh infinitely);
const BOUND_FLOOR = 1e-3
// - a row (unit quartic direction) adds rank only with a component this
//   large orthogonal to the span reached (§8.3: near-dependent rows do not
//   count);
const RANK_GAIN = 1e-3
// - a blind leaf samples at most this many interior points (§8.3: rank 5
//   needs 5 at most where the candidates span; the rest where some fail);
const SLIVER_SAMPLES = 8
// - a pivot this small relative to the matrix's scale is singular.
const PIVOT = 1e-12
// - an upper estimate of a sum of |terms| (Σ_k |c_k|·Σ_r |w_rk|) exceeds
//   the sum as rounded by far less than this factor (some 30 terms, each
//   rounded by 2^-53 relative).
const ESTIMATE_SLACK = 1 + 1e-9
// Local roughness (see FieldSampler.NOISE_SPREAD and LEBESGUE_BASE). A
// patch is linear in its samples, so noise |n| ≤ a in them moves it by up to
// Λ·a, and the leaf's error by B = (1 + Λ)·a beyond its smooth part's. Each
// acceptance's margin holds for the smooth part, and its error measured at
// points m bounds the smooth part's by m + B: a margin M then bounds the
// whole by M·(m + B) + B. So every acceptance charges c·B on top of its
// own test: prediction c = 1 + rate, look-ahead LOOK_MARGIN + 1, an
// untrusted leaf measured UNTRUSTED_MARGIN + 1 (or the global noise's
// charge, tolerance − limit(), where larger: never both). A leaf of noise
// alone (m = B) passes a measured acceptance with margin M, within(M·m,
// M + 1, ·), only if pureNoise(M)·B is within the tolerance: beyond, no
// measurement can accept it, and splitting does not shrink B (noise is
// scale-free): noise-limited. The measured acceptance a leaf falls back on
// is rule E's (UNTRUSTED_MARGIN: NOISE_LIMIT), on a fan with an inner side
// split SPLIT_LOOK_MARGIN's (the veto's and rule E's there): each leaf's
// own limit is noiseLimit()'s (§3.10 of docs/bezier-surface.md).
const pureNoise = margin => margin + (margin + 1)
const NOISE_LIMIT = pureNoise(UNTRUSTED_MARGIN)
// The smallest Λ any leaf has (its gradients central stencils at its own
// spacing: gain 1.5 in half leaf sizes). The noise-limited verdict is on it
// (σ alone): a larger Λ (a cut point's forward difference, a finer
// neighbour's vertex) is the leaf's own, and its children may not share it.
const LEBESGUE_MIN = FieldSampler.LEBESGUE_BASE + 1.5 * FieldSampler.LEBESGUE_SLOPE
// A probe's third differences are f'''·d³ (smooth, falling 8 times as the
// step halves) plus noise (σ·√20, whatever the step): Richardson's split. A
// verdict's probe is taken again at the step where the smooth part, all of
// the first probe's at most, is this share of the verdict's threshold σ*
// (see noiseConfirmed()): an f''' up to 8 times the first probe's (a level's
// fall of third differences) stays below σ*.
const SMOOTH_SHARE = 1 / 8
// Parent records: per patch its three corners, then 10 controls.
const STRIDE = 16
// A stored record's header: patch count, node, x, y, surplus, seen, local × 4, corner count, σ, plain fan (1) or none (0).
const RECORD = 13
// A record's plain fan: its 5 corners [x, y, f, ∂x, ∂y] (centre, then the
// cell's corners), its 4 patches' centre controls.
const PLAIN = 5 * 5 + 4
// A fan triangle's kind in the output, unclipped (else its piece count: 0 none).
const WHOLE = 255
// Per-node flags: unresolved; to be written again; noise-limited (unresolved
// too); decided again once for a neighbour's noise (see build()).
const UNRESOLVED = 1, STALE = 2, NOISY = 4, AGAIN = 8
// A field's domain (see SurfaceBuilder): a leaf wholly outside it (no
// surface), wholly inside it (no clip; so are its children).
const OUTSIDE = 16, INSIDE = 32
// The 9 points' lines (row-major indices): rows, columns, diagonals.
const DOMAIN_LINES = [[0, 1, 2], [3, 4, 5], [6, 7, 8], [0, 3, 6], [1, 4, 7], [2, 5, 8], [0, 4, 8], [2, 4, 6]]

// A typed array on a resizable buffer (pages committed as written), of
// `length` elements at most.
const growable = (Type, length) => new Type(new ArrayBuffer(0, {maxByteLength: length * Type.BYTES_PER_ELEMENT}))
// Grows it to hold `length` elements, by a sixteenth at least (in place:
// no copy, so little slack is needed).
const ensure = (array, length) => {
  const b = array.buffer, bytes = length * array.BYTES_PER_ELEMENT
  if (bytes > b.byteLength) b.resize(Math.min(b.maxByteLength, Math.max(bytes, Math.ceil(b.byteLength * 1.0625 / 4096) * 4096)))
}
// Gives typed arrays' memory back at once (not when collected).
const release = (...arrays) => { for (const a of arrays) if (a && !a.buffer.detached) a.buffer.transfer(0) }

/**
 * Builds the data of a BezierSurface from a field: the refinement of a
 * conforming kd tree (KdMesh) over the field's grid (FieldSampler: its
 * samples, vertex data, noise), its boundaries and jumps (EdgeCutter), each
 * leaf's patches (BezierTriangle), and their packing. Discarded once built.
 * See BezierSurface for what the surface is; this is how it is decided.
 *
 * Two accuracy parameters set everything:
 * - tolerance: the largest value error;
 * - resolution: the smallest detail refined, in the units of the metric
 *   (see ResolutionMetric; default: the plain one, the extent PLAIN_PIXELS
 *   long along each axis), and how closely the domain's boundary is
 *   followed.
 * Measured with the metric, in resolution units, per leaf (a Ruler: M at its
 * centre and corners, the largest length of a step among them, M taken for
 * the leaf's top value):
 * - its size: √ of its image's area, √det(M)·side (refined while ≥ 1; a
 *   sliver is small however long it is);
 * - boundary and jump bisection: to a bracket under 1/4 along the edge;
 * - straying and bulges: 1/2;
 * each floored at one grid unit (the grid's precision). Every other limit
 * follows from these, the field's measured noise and the grid's precision.
 *
 * The evaluations are the surface's data and its gradients' stencils, most
 * of whose nodes are other data points. Nothing is spent on checking. A leaf
 * is split by what its parent's patches got wrong at the leaf's own data
 * points (sampled for the leaf anyway), times the convergence rate seen down
 * the tree (the slower of the last two generations', at most 1/16, cubic
 * patches' rate; each generation's from its parent's error on the cell
 * itself): the leaf's predicted error. It is also split by what its own
 * patches get wrong at its parent's data points (and on the start grid's
 * lines, which no parent's are on, at its edges' midpoints): the Hermite
 * edges carry only the vertex data, and a gradient gone wrong (a stencil
 * across a jump, a kink, a fold) shows there. Where the prediction cannot
 * see (data it rests on, a rate too slow to extrapolate) the leaf is checked
 * further (checked(), measured()); a leaf predicted to fail is kept if its
 * own patches meet the tolerance at its children's data points (the
 * look-ahead veto, measuredFailing(); with an untrusted rate, the same
 * evidence as an untrusted leaf predicted to pass, untrustedAccepted()).
 * Every acceptance also charges the field's local roughness: noise far below
 * the leaf's scale moves its patches by their Lebesgue constant times it (see
 * NOISE_LIMIT; σ from the vertices' stencils, probed where it could change a
 * decision). A leaf whose noise alone could never be accepted is
 * noise-limited: unresolved, reported (stats.noisy, noisyArea), not split.
 * A leaf failing below the resolution or at the grid floor is unresolved
 * (at() is null there: a singular point, a jump, noise beyond tolerance); so
 * is one failing where the field is rough (its stencils inconsistent by about
 * as much as it varies over the leaf: noise at the leaf's scale).
 *
 * Domain boundaries and jumps are cut on the triangles' edges (EdgeCutter).
 * A leaf is split while its cut points stray from its parent's chords by
 * more than twice the resolution (chords converge quadratically: the
 * leaf's then by a quarter), or, once that predicts it done, while the
 * domain reaches beyond one of its own chords' midpoints, or falls short of
 * it, by half the resolution (a corner or a lobe between two cuts). Its
 * checks ignore points near jump chords (they may be on the other side).
 * Refinement runs in passes, top down: a leaf whose fan gains vertices from
 * a neighbour split after it (new edges, new cuts), or whose corner data
 * a neighbour's split has re-estimated, is decided again; so, once, is one
 * accepted before a neighbour sharing a vertex was found noise-limited.
 *
 * A field may know part of its domain: a clip of a field defined beyond it
 * (an extent, say), smooth constraints g_k (≤ 0 inside), as
 * field.domainParts(p) → [g_k] (null where unknown: where the field itself
 * fails), with field.unclipped(p) the field without that clip
 * (field.at(p) = unclipped(p) where every g_k ≤ 0, else null). The surface
 * is then built on the unclipped field, and that boundary is not cut but
 * clipped by g at the query (BezierSurface.at()). A leaf one of whose
 * constraints exceeds twice its curvature at all 9 points (corners, side
 * midpoints, centre) is outside (no evaluation, no surface); one where every
 * constraint is below minus twice its curvature at all 9 is inside, and so
 * are its children; only the others, the leaves the boundary crosses, are
 * clipped at the query. Where the field truly fails, it is cut as before.
 */
export class SurfaceBuilder {
  static START_DEPTH = START_DEPTH
  static FLOOR_DEPTH = FLOOR_DEPTH
  static INTERIOR = INTERIOR

  N = 2 ** (FLOOR_DEPTH + 3)
  // Per node its ruler (a metric field: only those not constant): 0 none
  // yet, 1 zero, else 2 + its offset in `tensors` (a count, then the
  // tensors); a split node's is dropped, its block reused by a ruler of as
  // many tensors (tensorsFree[n]).
  rulerAt = growable(Uint32Array, 2 ** 28)
  tensors = growable(Float64Array, 2 ** 31)
  tensorsLength = 0
  tensorsFree = [[], [], [], [], [], []]
  // Split nodes with leaf children: their records (see #record()), in
  // `records` (per node its offset + 1, 0 none; compacted once a quarter of it
  // is dropped records), their chords where they have any.
  recordAt = growable(Uint32Array, 2 ** 28)
  records = growable(Float64Array, 2 ** 31)
  recordsLength = 0
  recordsDropped = 0
  recordPatches = growable(Float64Array, 2 ** 28)
  recordPlain = new Float64Array(4 * STRIDE)
  recordChords = new Map()
  // Per node: flags; the signature of the fan it was last decided with (0:
  // never); its patches in the output pool [first, count].
  flags = growable(Uint8Array, 2 ** 28)
  signature = growable(Float64Array, 2 ** 28)
  outFirst = growable(Uint32Array, 2 ** 28)
  outCount = growable(Uint32Array, 2 ** 28)
  nodeCapacity = 0
  // The output pool: a record per kept leaf (see #output()).
  pool = growable(Float32Array, 2 ** 31)
  poolLength = 0

  /**
   * @param field at(point) → number | null (may throw), extent, periodicX,
   *   visibility (kept); optionally domainParts(point) and unclipped(point) (see above)
   * @param options.tolerance, options.resolution, options.metric see above
   */
  constructor(field, {tolerance, resolution, metric = null}) {
    metric ??= ResolutionMetric.plain(field.extent)
    Object.assign(this, {field, tolerance, resolution, metric})
    if (typeof field.domainParts === 'function') {
      if (typeof field.unclipped !== 'function') throw Error('SurfaceBuilder: a field with domainParts() needs unclipped()')
      this.domainParts = p => field.domainParts(p)
      this.domainCache = new Map()
    }
    this.extent = field.extent.slice()
    this.periodicX = !!field.periodicX
    this.stats = {evaluations: 0, byKind: {vertex: 0, gradient: 0, interior: 0, boundary: 0, jump: 0, noise: 0, sliver: 0}, noise: 0, stepRatio: 0, noiseLimited: false, vertices: 0, cuts: 0, jumps: 0, unresolved: 0, rough: 0, maxDepth: 0, passes: 0, vetoed: 0, vetoEvaluations: 0, noiseProbes: 0, noisy: 0, noisyRing: 0, noisyArea: 0, clipChecked: 0, clipFailed: 0, clipBlind: 0, sliverLeaves: 0, sliverSamples: 0, clipNoisy: 0}
    // A plain metric in resolution units per grid unit: isotropic on the
    // grid, exact (powers of two for a power-of-two resolution).
    if (metric.plainPixels) {
      const k = metric.plainPixels / this.N / resolution
      this.plain = new Ruler(new Float64Array([1, k * k, 0, k * k]), 0)
    }
    this.zero = new Ruler(new Float64Array([0]), 0)
    this.mesh = new KdMesh({N: this.N, periodicX: this.periodicX, maxNodes: 1 << 26, initialNodes: 1 << 12})
    if (this.domainParts) Object.assign(this.stats, {domainEvaluations: 0, outsideLeaves: 0, crossedLeaves: 0})
    const sampled = this.domainParts ? {extent: field.extent, periodicX: field.periodicX, at: p => field.unclipped(p)} : field
    this.sampler = new FieldSampler(sampled, {N: this.N, tolerance, stats: this.stats, noiseLimit: NOISE_LIMIT})
    this.cutter = new EdgeCutter(this.sampler)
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

  // A piece's control points, its centre through the field at INTERIOR,
  // unless (next to a jump of size J) that point is across the jump: off
  // the edges' surface by half the jump (then not one of its data points).
  patch({P, D, J}) {
    // (A plain array: a typed one would allocate a buffer per patch, freed
    // only when collected.)
    const c = BezierTriangle.controls(P, D, Array(10).fill(0)), [l0, l1, l2] = INTERIOR
    const f = this.sampler.value(l0 * P[0][0] + l1 * P[1][0] + l2 * P[2][0], l0 * P[0][1] + l1 * P[1][1] + l2 * P[2][1], 'interior')
    const across = J > 0 && Math.abs(f - BezierTriangle.evaluate(c, l0, l1, l2)) > J / 2
    if (finite(f) && !across) BezierTriangle.through(c, l0, l1, l2, f)
    return {c, f: across ? NaN : f}
  }

  // A leaf's surface: patches [{P, c}], its data points [x, y, f] (per
  // piece: its interior point, then its vertices), its boundary as chords
  // (ruler: the leaf's; guide: chords the boundary is near, the parent's)
  // and its fan's triangles [{T, D, pieces}] (the patches are their pieces'
  // in order).
  surface(x, y, size, ruler, guide = null) {
    const patches = [], points = [], chords = [], triangles = [], sampler = this.sampler
    for (const T of this.fan(x, y, size)) {
      const D = T.map(p => sampler.vertex(p[0], p[1], size, this.cutter.noiseStep(size, sampler.local)))
      const clipped = this.cutter.clip(T, D, size, ruler, guide)
      triangles.push({T, D, pieces: clipped.pieces})
      chords.push(...clipped.chords)
      for (const piece of clipped.pieces) {
        const {c, f} = this.patch(piece), [l0, l1, l2] = INTERIOR, P = piece.P, D = piece.D
        const q = [l0 * P[0][0] + l1 * P[1][0] + l2 * P[2][0], l0 * P[0][1] + l1 * P[1][1] + l2 * P[2][1]]
        // (Its corners' data as the controls were made from: a record keeps
        // these, not the controls.)
        patches.push({P, c, data: [D[0][0], D[0][1], D[0][2], D[1][0], D[1][1], D[1][2], D[2][0], D[2][1], D[2][2]]})
        points.push([...q, f])
        for (let i = 0; i < 3; i++) points.push([P[i][0], P[i][1], piece.D[i][0]])
      }
    }
    return {patches, points, chords, triangles}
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

  // The distance from point p to the nearest of chords: [grid units, ruler
  // units] (of the same, nearest on the grid, offset).
  static distance(p, chords, ruler) {
    let best = Infinity, vx = 0, vy = 0
    for (const {p: a, q: b} of chords) {
      const dx = b[0] - a[0], dy = b[1] - a[1], len2 = dx * dx + dy * dy
      const t = len2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2)) : 0
      const ox = p[0] - a[0] - t * dx, oy = p[1] - a[1] - t * dy, d = Math.hypot(ox, oy)
      if (d < best) best = d, vx = ox, vy = oy
    }
    return [best, best === Infinity ? Infinity : ruler.units(vx, vy)]
  }

  // A leaf's ruler: the metric where its contours are shown (a plain
  // metric: the constant one). Its contours are at values within its fan's
  // (± the tolerance: its corners, centre and finer neighbours' corners,
  // all sampled for its surface anyway), measured at the top one (the
  // metric's levels clamp it; values all beyond them: nothing of it is ever
  // shown, zero). No defined value: zero too, until a finer neighbour brings
  // one to its sides (not cached). M is taken at the leaf's centre and
  // corners: a step's length is the largest among them (M varying across
  // the leaf: the finest it is seen anywhere on it, as far as those show).
  ruler(node, x, y, size) {
    if (this.plain) return this.plain
    const at = this.rulerAt[node]
    if (at) return at === 1 ? this.zero : new Ruler(this.tensors, at - 2)
    const metric = this.metric, sampler = this.sampler
    let top = -Infinity, bottom = Infinity
    const visit = v => { if (v > top) top = v; if (v < bottom) bottom = v }
    visit(sampler.value(x + size / 2, y + size / 2, 'vertex'))
    for (let side = 0; side < 4; side++) for (const [qx, qy] of this.mesh.gridEdgePoints(x, y, size, side)) visit(sampler.value(qx, qy, 'vertex'))
    if (top === -Infinity) return this.zero
    const tol = this.tolerance, levels = metric.levels
    let value = top + tol
    if (levels && (bottom - tol > levels[1] || top + tol < levels[0])) {
      this.rulerAt[node] = 1
      return this.zero
    }
    if (levels) value = Math.min(value, levels[1])
    const N = this.N, e = this.extent, sx = (e[2] - e[0]) / N, sy = (e[3] - e[1]) / N, k = 1 / (this.resolution * this.resolution)
    const q = []
    let n = 0
    for (const [qx, qy] of [[x + size / 2, y + size / 2], [x, y], [x + size, y], [x, y + size], [x + size, y + size]]) {
      let M
      try { M = metric([e[0] + qx * sx, e[1] + qy * sy], value) } catch { M = null }
      if (!M || !M.every(finite)) { n = 1; q[0] = Infinity; q[1] = 0; q[2] = Infinity; break }
      if (!(M[0] || M[1] || M[2])) continue
      q[3 * n] = M[0] * sx * sx * k
      q[1 + 3 * n] = M[1] * sx * sy * k
      q[2 + 3 * n] = M[2] * sy * sy * k
      n++
    }
    let o = this.tensorsFree[n].pop()
    if (o === undefined) {
      o = this.tensorsLength
      this.tensorsLength += 1 + 3 * n
      ensure(this.tensors, this.tensorsLength)
    }
    const t = this.tensors
    t[o] = n
    for (let i = 0; i < 3 * n; i++) t[o + 1 + i] = q[i]
    this.rulerAt[node] = o + 2
    return new Ruler(t, o)
  }

  // --- Refinement --------------------------------------------------------

  // What a parent's patches get wrong at each of a cell's own data points,
  // [x, y, error], but those `near` a jump (its sides there are the chords'
  // business: a point may be on the other side of the parent's).
  static errors(own, parent, near) {
    const out = []
    for (const [qx, qy, f] of own.points) if (!near(qx, qy)) out.push([qx, qy, Math.abs(f - SurfaceBuilder.recordValue(parent, qx, qy))])
    return out
  }

  // The value of a parent record's patches at (x, y), as valueOf().
  static recordValue(record, x, y) {
    const p = record.patches, l = record.l
    for (let i = 0; i < p.length; i += STRIDE) {
      BezierTriangle.barycentric(p[i], p[i + 1], p[i + 2], p[i + 3], p[i + 4], p[i + 5], x, y, l)
      if (l[0] >= -1e-9 && l[1] >= -1e-9 && l[2] >= -1e-9) return BezierTriangle.evaluate(p, l[0], l[1], l[2], i + 6)
    }
    return NaN
  }

  // A split cell's record, what its children are decided against: its
  // patches packed (STRIDE doubles each: corners, controls), its chords,
  // whether it has a surplus (no: no history), its largest error in each
  // quadrant (what seen() reads), its rate. Stored as [n, node, x, y,
  // surplus, seen, local × 4, m, σ (its local noise, if measured: its
  // children's forward differences' σ)], its m distinct corners [x, y, f, ∂x, ∂y]
  // and per patch its corners' indices (packed) and centre control: the
  // other controls are made again from the corners as they were made
  // (BezierTriangle.controls(), the same doubles), in about half the space.
  #record(node, own, errors, surplus, seen, noise, x, y, size, plain) {
    if (this.recordsDropped > this.recordsLength / 4 && this.recordsLength > 1 << 16) this.#compactRecords()
    const n = own.patches.length, corners = [], index = []
    for (const {P, data} of own.patches) for (let k = 0; k < 3; k++) {
      const point = [P[k][0], P[k][1], data[3 * k], data[3 * k + 1], data[3 * k + 2]]
      let j = 0
      while (j < corners.length && !point.every((v, i) => Object.is(v, corners[j][i]))) j++
      if (j === corners.length) corners.push(point)
      index.push(j)
    }
    if (corners.length > 65535) throw Error('SurfaceBuilder: too many corners in a record')
    const m = corners.length, o = this.recordsLength
    this.recordsLength += RECORD + 5 * m + 2 * n + (plain ? PLAIN : 0)
    ensure(this.records, this.recordsLength)
    const r = this.records
    r[o] = n; r[o + 1] = node; r[o + 2] = x; r[o + 3] = y; r[o + 4] = surplus === Infinity ? Infinity : 0; r[o + 5] = seen; r[o + 10] = m; r[o + 11] = noise; r[o + 12] = plain ? 1 : 0
    corners.forEach((point, j) => r.set(point, o + RECORD + 5 * j))
    own.patches.forEach(({c}, i) => {
      r[o + RECORD + 5 * m + 2 * i] = index[3 * i] + index[3 * i + 1] * 2 ** 16 + index[3 * i + 2] * 2 ** 32
      r[o + RECORD + 5 * m + 2 * i + 1] = c[9]
    })
    if (plain) {
      const a = o + RECORD + 5 * m + 2 * n
      for (let k = 0; k < 5; k++) r.set(plain.corners[k], a + 5 * k)
      for (let i = 0; i < 4; i++) r[a + 25 + i] = plain.c[i]
    }
    const h = size / 2
    for (let q = 0; q < 4; q++) {
      const qx = x + (q & 1) * h, qy = y + (q >> 1) * h
      let e = 0
      for (const [ex, ey, error] of errors) if (ex >= qx && ex <= qx + h && ey >= qy && ey <= qy + h && error > e) e = error
      r[o + 6 + q] = e
    }
    if (own.chords.length) this.recordChords.set(node, own.chords)
    this.recordAt[node] = o + 1
  }

  // A record's length in doubles.
  static #recordLength(r, o) {
    return RECORD + 5 * r[o + 10] + 2 * r[o] + (r[o + 12] ? PLAIN : 0)
  }

  // A node's record as {x, y, patches, chords, surplus, local, seen, noise,
  // plain, l}, or undefined; its patches (and its plain fan's, else plain
  // null) unpacked into buffers the next call reuses.
  #recordOf(node) {
    const o = node >= 0 ? this.recordAt[node] - 1 : -1
    if (o < 0) return undefined
    const r = this.records, n = r[o], m = r[o + 10], p = this.recordPatches, P = [[0, 0], [0, 0], [0, 0]], D = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]
    ensure(p, STRIDE * n)
    for (let i = 0; i < n; i++) {
      const packed = r[o + RECORD + 5 * m + 2 * i], c = p.subarray(STRIDE * i + 6, STRIDE * i + 16)
      const index = [packed % 2 ** 16, Math.floor(packed / 2 ** 16) % 2 ** 16, Math.floor(packed / 2 ** 32)]
      for (let k = 0; k < 3; k++) {
        const a = o + RECORD + 5 * index[k]
        P[k][0] = p[STRIDE * i + 2 * k] = r[a]
        P[k][1] = p[STRIDE * i + 2 * k + 1] = r[a + 1]
        D[k][0] = r[a + 2]; D[k][1] = r[a + 3]; D[k][2] = r[a + 4]
      }
      BezierTriangle.controls(P, D, c)
      c[9] = r[o + RECORD + 5 * m + 2 * i + 1]
    }
    let plain = null
    if (r[o + 12]) {
      const a = o + RECORD + 5 * m + 2 * n, q = this.recordPlain
      for (let i = 0; i < 4; i++) {
        const c = q.subarray(STRIDE * i + 6, STRIDE * i + 16)
        for (const [k, j] of [[0, 0], [1, 1 + i], [2, 1 + (i + 1) % 4]]) {
          const b = a + 5 * j
          P[k][0] = q[STRIDE * i + 2 * k] = r[b]
          P[k][1] = q[STRIDE * i + 2 * k + 1] = r[b + 1]
          D[k][0] = r[b + 2]; D[k][1] = r[b + 3]; D[k][2] = r[b + 4]
        }
        BezierTriangle.controls(P, D, c)
        c[9] = r[a + 25 + i]
      }
      plain = {patches: q, l: [0, 0, 0]}
    }
    return {x: r[o + 2], y: r[o + 3], patches: p.subarray(0, STRIDE * n), chords: this.recordChords.get(node) ?? [], surplus: r[o + 4], local: r.subarray(o + 6, o + 10), seen: r[o + 5], noise: r[o + 11], plain, l: [0, 0, 0]}
  }

  #dropRecord(node) {
    const o = this.recordAt[node] - 1
    this.recordsDropped += SurfaceBuilder.#recordLength(this.records, o)
    this.recordAt[node] = 0
    this.recordChords.delete(node)
  }

  // The records kept, moved down over the dropped ones (none is in use:
  // records are made last in a decision); the buffer shrunk to them.
  #compactRecords() {
    const r = this.records, at = this.recordAt
    let w = 0
    for (let o = 0; o < this.recordsLength;) {
      const length = SurfaceBuilder.#recordLength(r, o), node = r[o + 1]
      if (at[node] === o + 1) {
        if (w !== o) r.copyWithin(w, o, o + length)
        at[node] = w + 1
        w += length
      }
      o += length
    }
    this.recordsLength = w
    this.recordsDropped = 0
    r.buffer.resize(Math.ceil(w * 1.25 / 512) * 4096)
  }

  // Their largest.
  static surplus(errors) {
    let surplus = 0
    for (const e of errors) if (e[2] > surplus) surplus = e[2]
    return surplus
  }

  // The convergence a cell (x, y, size) shows: from its parent's surplus on
  // the cell (at the parent's data points in it: the parent's surplus
  // elsewhere says nothing of the cell, and dividing by it reads a steep
  // sibling's error as convergence) to its own, extrapolated one level; no
  // faster than cubic patches converge, no slower than not at all, not at
  // all where there is no history yet.
  static seen(surplus, parent, x, y) {
    if (parent.surplus === Infinity) return 1
    const local = parent.local[(x === parent.x ? 0 : 1) + (y === parent.y ? 0 : 2)]
    return Math.min(1, Math.max(1 / CONVERGENCE, surplus / local))
  }

  // What a cell's own patches get wrong where the field is known on their
  // edges, which carry the vertex data alone (a bad gradient shows here and
  // nowhere else), times EDGE_PEAK (the edge's error from its midpoint's):
  // - the parent's interior points in the cell (cached: no evaluation), on
  //   its sides inside the parent, halfway from the parent's centre to its
  //   sides' midpoints;
  // - the midpoints of its sides inside the parent (along the parent's
  //   spokes to its sides' midpoints) where no parent interior point is:
  //   the parent's side there split by a finer neighbour, its fan's
  //   interior points off those spokes (children's vertices: sampled for
  //   them if it is split);
  // - the midpoints of its fan's edges on the start grid's lines (the
  //   extent's sides among them), inside no parent: mostly a stencil node of
  //   an edge's vertex, else one evaluation;
  // but those `near` a jump.
  residual(own, parent, x, y, size, near, points = null) {
    const sampler = this.sampler
    let residual = 0
    const check = (qx, qy, f) => {
      if (near(qx, qy)) return
      const value = SurfaceBuilder.valueOf(own.patches, qx, qy)
      if (finite(value) && finite(f)) residual = Math.max(residual, EDGE_PEAK * Math.abs(f - value)), points?.push([qx, qy])
    }
    const [l0, l1, l2] = INTERIOR, pp = parent.patches
    for (let i = 0; i < pp.length; i += STRIDE) {
      const qx = l0 * pp[i] + l1 * pp[i + 2] + l2 * pp[i + 4], qy = l0 * pp[i + 1] + l1 * pp[i + 3] + l2 * pp[i + 5]
      if (qx >= x && qx <= x + size && qy >= y && qy <= y + size) check(qx, qy, sampler.value(qx, qy, 'interior'))
    }
    const p = 2 * size, inner = new Set()
    for (let i = 0; i < pp.length; i += STRIDE) inner.add(`${l0 * pp[i] + l1 * pp[i + 2] + l2 * pp[i + 4]},${l0 * pp[i + 1] + l1 * pp[i + 3] + l2 * pp[i + 5]}`)
    for (const side of [y % p ? 0 : 2, x % p ? 3 : 1]) {
      const edge = this.mesh.gridEdgePoints(x, y, size, side)
      for (let j = 0; j + 1 < edge.length; j++) {
        const mx = (edge[j][0] + edge[j + 1][0]) / 2, my = (edge[j][1] + edge[j + 1][1]) / 2
        if (!inner.has(`${mx},${my}`) && finite(SurfaceBuilder.valueOf(own.patches, mx, my))) check(mx, my, sampler.value(mx, my, 'vertex'))
      }
    }
    const grid = this.N / 2 ** (START_DEPTH - 1)
    for (let side = 0; side < 4; side++) {
      const edge = this.mesh.gridEdgePoints(x, y, size, side), [ax, ay] = edge[0], [bx, by] = edge[edge.length - 1]
      if (!(ax === bx && ax % grid === 0 || ay === by && ay % grid === 0)) continue
      for (let j = 0; j + 1 < edge.length; j++) {
        const mx = (edge[j][0] + edge[j + 1][0]) / 2, my = (edge[j][1] + edge[j + 1][1]) / 2
        if (finite(SurfaceBuilder.valueOf(own.patches, mx, my))) check(mx, my, sampler.value(mx, my, 'vertex'))
      }
    }
    return residual
  }

  // What a cell's own patches get wrong at its spokes' midpoints (the
  // centres of its quarters: sampled for them if it is split). A spoke is a
  // Hermite edge inside the cell, on none of its data points nor its
  // parent's: where its error peaks while the field is not yet smooth on
  // the cell's scale (the data points converging faster).
  spokes(own, x, y, size, near, points = null) {
    let residual = 0
    for (const [qx, qy] of [[x + size / 4, y + size / 4], [x + 3 * size / 4, y + size / 4], [x + size / 4, y + 3 * size / 4], [x + 3 * size / 4, y + 3 * size / 4]]) {
      if (near(qx, qy)) continue
      const value = SurfaceBuilder.valueOf(own.patches, qx, qy)
      if (!finite(value)) continue
      const f = this.sampler.value(qx, qy, 'vertex')
      if (finite(f)) residual = Math.max(residual, Math.abs(f - value)), points?.push([qx, qy])
    }
    return residual
  }

  /**
   * A clipped leaf's certified error (leading order: the field's quartic
   * part q, 5 coefficients, cubics being exact;
   * docs/bezier-surface-constants.md §8). Every
   * error the leaf has measured is a linear function of q, row·q, bounded
   * by what its group measured: the surplus (the parent's pieces at the
   * leaf's data points), the residual and the spokes (its own pieces, at
   * `checks`' points: {R, r, SP, sp}), the boundary bisection's samples on
   * its pieces' edges (free) by their largest miss. The error on a piece is
   * a quartic whose Bernstein coefficients are c·q; any c = λ·A (A the rows
   * over their bounds) gives |c·q| ≤ Σ|λ|, the least-squares λ one: the
   * bound is the largest over the coefficients of each piece split in 16.
   * Rows that leave quartics unseen (a sliver: rank < 5) are completed by
   * sampling the fewest interior points that see them (a greedy unisolvent
   * set: each the candidate whose error functional adds the most rank), on
   * the children's and grandchildren's lattice first (cached for a split),
   * then the pieces' interior domain points, each bounded by its own miss
   * |f − own| (exact for the quartic). Still blind: Infinity. Rows of very
   * unequal bounds may fail the pivot test though they span: then c is
   * represented on the unit rows U = r/|r| (|c·q| ≤ Σ|μ_i|/|r_i|, another
   * exact representation). Nothing is tuned: geometry and measurements.
   * Returns [K, N]: noise moving each measurement by B at most moves
   * |c·q| by B·Σ|λ_i|/b_i (b_i the row's bound), N the largest of those
   * sums (§8.4). `passes(K, N)` (an upper estimate of both, see below)
   * returns early.
   */
  clippedBound(own, parent, x, y, size, near, surplus, checks, passes = () => false) {
    const floor = this.tolerance * BOUND_FLOOR, cx = x + size / 2, cy = y + size / 2
    const mono = (px, py) => { const u = (px - cx) / size, v = (py - cy) / size; return [u ** 4, u ** 3 * v, u * u * v * v, u * v ** 3, v ** 4] }
    const grad = (px, py) => {
      const u = (px - cx) / size, v = (py - cy) / size, s = size
      return [[4 * u ** 3 / s, 3 * u * u * v / s, 2 * u * v * v / s, v ** 3 / s, 0], [0, u ** 3 / s, 2 * u * u * v / s, 3 * u * v * v / s, 4 * v ** 3 / s]]
    }
    // Per piece, the patches each basis quartic gets ({P, cs: 5 controls}).
    const fit = triangles => triangles.map(P => {
      const cs = [0, 1, 2, 3, 4].map(k => {
        const D = P.map(p => { const m = mono(...p), g = grad(...p); return [m[k], g[0][k], g[1][k]] })
        const c = BezierTriangle.controls(P, D), [l0, l1, l2] = INTERIOR
        BezierTriangle.through(c, l0, l1, l2, mono(l0 * P[0][0] + l1 * P[1][0] + l2 * P[2][0], l0 * P[0][1] + l1 * P[1][1] + l2 * P[2][1])[k])
        return c
      })
      return {P, cs}
    })
    const at = (fan, px, py) => {
      const l = [0, 0, 0]
      for (const {P, cs} of fan) {
        BezierTriangle.barycentric(P[0][0], P[0][1], P[1][0], P[1][1], P[2][0], P[2][1], px, py, l)
        if (l[0] >= -1e-9 && l[1] >= -1e-9 && l[2] >= -1e-9) return cs.map(c => BezierTriangle.evaluate(c, l[0], l[1], l[2]))
      }
      return null
    }
    const pp = parent.patches, parentTriangles = []
    for (let i = 0; i < pp.length; i += STRIDE) parentTriangles.push([[pp[i], pp[i + 1]], [pp[i + 2], pp[i + 3]], [pp[i + 4], pp[i + 5]]])
    const mine = fit(own.patches.map(({P}) => P)), theirs = fit(parentTriangles), rows = [], weights = []
    const add = (px, py, fan, bound) => {
      const v = at(fan, px, py)
      if (!v) return
      const m = mono(px, py), r = m.map((mk, k) => (mk - v[k]) / Math.max(bound, floor))
      if (Math.hypot(...r) * Math.max(bound, floor) > PIVOT) rows.push(r), weights.push(Math.max(bound, floor))
    }
    for (const [qx, qy, f] of own.points) if (finite(f) && !near(qx, qy)) add(qx, qy, theirs, surplus)
    for (const [qx, qy] of checks.R) add(qx, qy, mine, checks.r / EDGE_PEAK)
    for (const [qx, qy] of checks.SP) add(qx, qy, mine, checks.sp)
    const samples = []
    for (const {P} of own.patches) for (let i = 0; i < 3; i++) {
      const a = P[i], b = P[(i + 1) % 3]
      if (!a.every(Number.isInteger) || !b.every(Number.isInteger)) continue
      this.cutter.samplesBetween(a, b, (u, f) => {
        if (!finite(f)) return
        const qx = a[0] + u * (b[0] - a[0]), qy = a[1] + u * (b[1] - a[1]), v = SurfaceBuilder.valueOf(own.patches, qx, qy)
        if (finite(v) && !near(qx, qy)) samples.push([qx, qy, Math.abs(f - v)])
      })
    }
    const miss = Math.max(0, ...samples.map(s => s[2]))
    for (const [qx, qy] of samples) add(qx, qy, mine, miss)
    const normal = () => [0, 1, 2, 3, 4].map(i => [0, 1, 2, 3, 4].map(j => rows.reduce((s, r) => s + r[i] * r[j], 0)))
    let inv = invert(normal())
    if (!inv) {
      const unit = r => { const n = Math.hypot(...r); return n > 0 ? r.map(t => t / n) : null }
      const basis = []
      const project = r => { let w = r; for (const b of basis) { const d = w.reduce((s, t, i) => s + t * b[i], 0); w = w.map((t, i) => t - d * b[i]) } return w }
      const grow = r => { const w = project(r), n = Math.hypot(...w); if (n > RANK_GAIN) basis.push(w.map(t => t / n)) }
      for (const r of rows) { const u = unit(r); if (u) grow(u) }
      const candidates = []
      for (const step of [4, 8]) for (let i = 1; i < step; i++) for (let j = 1; j < step; j++) candidates.push([x + i * size / step, y + j * size / step])
      for (const {P} of own.patches) for (const [a, b, c] of [[2, 1, 1], [1, 2, 1], [1, 1, 2]]) candidates.push([(a * P[0][0] + b * P[1][0] + c * P[2][0]) / 4, (a * P[0][1] + b * P[1][1] + c * P[2][1]) / 4])
      const usable = []
      for (const [px, py] of candidates) {
        if (near(px, py)) continue
        const v = at(mine, px, py)
        if (!v) continue
        const d = unit(mono(px, py).map((mk, k) => mk - v[k]))
        if (d) usable.push({px, py, d, used: false})
      }
      let added = 0
      while (basis.length < 5 && added < SLIVER_SAMPLES) {
        let best = null, most = RANK_GAIN
        for (const c of usable) if (!c.used) { const n = Math.hypot(...project(c.d)); if (n > most) most = n, best = c }
        if (!best) break
        best.used = true
        added++
        const f = this.sampler.value(best.px, best.py, 'sliver'), v = SurfaceBuilder.valueOf(own.patches, best.px, best.py)
        if (!finite(f) || !finite(v)) continue
        grow(best.d)
        add(best.px, best.py, mine, Math.abs(f - v))
      }
      this.stats.sliverLeaves++
      this.stats.sliverSamples += added
      inv = invert(normal())
    }
    let unitRows = false
    if (!inv) {
      const U = rows.map(r => { const n = Math.hypot(...r); return r.map(t => t / n) })
      inv = invert([0, 1, 2, 3, 4].map(i => [0, 1, 2, 3, 4].map(j => U.reduce((s, r) => s + r[i] * r[j], 0))))
      if (!inv) return [Infinity, 0]
      unitRows = true
    }
    // A (AᵀA)⁻¹, each row times its bound's weight (1 for the weighted rows).
    const W = rows.map(r => { const n = unitRows ? Math.hypot(...r) : 1; return [0, 1, 2, 3, 4].map(j => r.reduce((s, ri, i) => s + ri / n * inv[i][j], 0) / n) })
    // K: the largest Σ_r |coef·W_r| over the Bernstein coefficients of
    // each piece split in 16; N: the largest Σ_r |coef·W_r|/b_r (b_r the
    // row's bound: what noise moving each measurement by B moves K by, per
    // B). Plain loops, in the same order of summation. The error on a piece
    // is one quartic: its coefficients on a part are convex combinations of
    // those on the piece, so Σ_k max|coef_k|·Σ_r |W_rk| (and /b_r) over the
    // pieces' own coefficients bound both from above (ESTIMATE_SLACK
    // covering the rounding): where those pass (`passes`), they are
    // returned. Else a coefficient whose own such estimates cannot raise
    // either largest so far is skipped.
    const nw = W.length, w5 = new Float64Array(5 * nw), spread = new Float64Array(5), spreadN = new Float64Array(5)
    for (let r = 0; r < nw; r++) for (let k = 0; k < 5; k++) {
      w5[5 * r + k] = W[r][k]
      spread[k] += Math.abs(W[r][k])
      spreadN[k] += Math.abs(W[r][k]) / weights[r]
    }
    const {points, matrix} = bernstein4(), vals = new Float64Array(75), coef = new Float64Array(75), l = [0, 0, 0]
    // The coefficients (15 × 5, by row) of the error of piece P (its basis
    // patches cs) on its part T.
    const coefficients = (P, cs, T) => {
      for (let t = 0; t < 15; t++) {
        const i = points[3 * t], j = points[3 * t + 1], k = points[3 * t + 2]
        const px = (i * T[0][0] + j * T[1][0] + k * T[2][0]) / 4, py = (i * T[0][1] + j * T[1][1] + k * T[2][1]) / 4
        BezierTriangle.barycentric(P[0][0], P[0][1], P[1][0], P[1][1], P[2][0], P[2][1], px, py, l)
        const m = mono(px, py)
        for (let k5 = 0; k5 < 5; k5++) vals[5 * t + k5] = m[k5] - BezierTriangle.evaluate(cs[k5], l[0], l[1], l[2])
      }
      for (let row = 0; row < 15; row++) for (let k5 = 0; k5 < 5; k5++) {
        let sum = 0
        for (let t = 0; t < 15; t++) sum += matrix[15 * row + t] * vals[5 * t + k5]
        coef[5 * row + k5] = sum
      }
    }
    let upper = 0, upperN = 0
    for (const {P, cs} of mine) {
      coefficients(P, cs, P)
      let estimate = 0, estimateN = 0
      for (let k5 = 0; k5 < 5; k5++) {
        let most = 0
        for (let row = 0; row < 15; row++) most = Math.max(most, Math.abs(coef[5 * row + k5]))
        estimate += most * spread[k5]
        estimateN += most * spreadN[k5]
      }
      upper = Math.max(upper, estimate * ESTIMATE_SLACK)
      upperN = Math.max(upperN, estimateN * ESTIMATE_SLACK)
    }
    if (passes(upper, upperN)) return [upper, upperN]
    let bound = 0, noise = 0
    for (const {P, cs} of mine) {
      let tris = [P.map(p => p.slice())]
      for (let level = 0; level < 2; level++) {
        tris = tris.flatMap(([a, b, c]) => {
          const ab = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], bc = [(b[0] + c[0]) / 2, (b[1] + c[1]) / 2], ca = [(c[0] + a[0]) / 2, (c[1] + a[1]) / 2]
          return [[a, ab, ca], [ab, b, bc], [ca, bc, c], [ab, bc, ca]]
        })
      }
      for (const T of tris) {
        coefficients(P, cs, T)
        for (let row = 0; row < 15; row++) {
          let estimate = 0, estimateN = 0
          for (let k5 = 0; k5 < 5; k5++) {
            const c = Math.abs(coef[5 * row + k5])
            estimate += c * spread[k5]
            estimateN += c * spreadN[k5]
          }
          if (estimate * ESTIMATE_SLACK <= bound && estimateN * ESTIMATE_SLACK <= noise) continue
          let total = 0, totalN = 0
          for (let r = 0; r < nw; r++) {
            let dot = 0
            for (let k5 = 0; k5 < 5; k5++) dot += coef[5 * row + k5] * w5[5 * r + k5]
            const d = Math.abs(dot)
            total += d
            totalN += d / weights[r]
          }
          if (total > bound) bound = total
          if (totalN > noise) noise = totalN
        }
      }
    }
    return [bound, noise]
  }

  // Whether a cell's field is rough: noise at its scale, which no
  // refinement resolves.
  // - Its stencils first (free): their inner and outer differences agree on
  //   a smooth field (gap ~ s²f''', a small part of the field's change over
  //   the cell), not on noise nor on detail finer than their spacing (gap ~
  //   as large as the field varies). Rough there when at least 3/4 of the
  //   vertices' gaps (both axes, as a change over the cell) exceed the
  //   tolerance and an eighth of the spread of their values (a jump or a
  //   singular point spoils only the few vertices whose stencils cross it).
  // - That cannot tell noise from an oscillation a few levels finer (both
  //   alike at spacing size/2, and the oscillation resolvable), so it is
  //   confirmed far below the cell's scale: third differences at the centre,
  //   step STEP_RATIO·size, both axes (6 evaluations): noise when larger
  //   than half the tolerance (σ·√20, as the sampler's noise), where a field
  //   smooth there has them ~ f'''·step³.
  rough(own, x, y, size) {
    const sampler = this.sampler, seen = new Set(), gaps = []
    let lo = Infinity, hi = -Infinity
    for (const {P} of own.patches) for (const p of P) {
      if (!Number.isInteger(p[0]) || !Number.isInteger(p[1])) continue
      const k = sampler.key(p[0], p[1]), v = sampler.slot(p[0], p[1])
      if (seen.has(k) || v < 0 || !finite(sampler.vd[3 * v])) continue
      seen.add(k)
      gaps.push(sampler.vgap[2 * v] * size, sampler.vgap[2 * v + 1] * size)
      lo = Math.min(lo, sampler.vd[3 * v])
      hi = Math.max(hi, sampler.vd[3 * v])
    }
    if (gaps.length < 6) return false
    gaps.sort((a, b) => a - b)
    const q = gaps[Math.floor(gaps.length / 4)]
    if (!(q > this.tolerance && 8 * q > hi - lo)) return false
    const cx = x + size / 2, cy = y + size / 2, f = sampler.value(cx, cy, 'vertex'), d = FieldSampler.STEP_RATIO * size
    if (!finite(f)) return false
    for (const [dx, dy] of [[d, 0], [0, d]]) {
      const g = [1, 2, 3].map(k => sampler.inside(cx + k * dx, cy + k * dy) ? sampler.value(cx + k * dx, cy + k * dy, 'noise') : NaN)
      if (g.every(finite) && Math.abs(g[2] - 3 * g[1] + 3 * g[0] - f) / Math.sqrt(20) > this.tolerance / 2) return true
    }
    return false
  }

  // Whether to split a leaf: its error predicted from its parent's at the
  // leaf's own data points, or seen at the parent's; its boundary from the
  // parent's chords and its own.
  decide(node, x, y, size, depth, parentNode) {
    if (depth < START_DEPTH - 1) return true
    // Outside the field's domain: no surface (inside: no test below it).
    if (this.domainParts) {
      if (parentNode >= 0 && this.flags[parentNode] & INSIDE) this.flags[node] |= INSIDE
      if (depth >= START_DEPTH && !(this.flags[node] & INSIDE) && this.#outsideDomain(node, x, y, size)) {
        this.flags[node] |= OUTSIDE
        this.own = SurfaceBuilder.#empty(this.fan(x, y, size))
        return false
      }
    }
    const ruler = this.ruler(node, x, y, size)
    const parent = this.#recordOf(parentNode), sampler = this.sampler
    // Its forward differences are taken for its parent's local noise.
    sampler.local = depth < START_DEPTH ? 0 : parent?.noise ?? 0
    const own = this.surface(x, y, size, ruler, parent?.chords.filter(c => !c.jump))
    this.own = own
    let surplus = Infinity, seen = 1, errors = [], measured = 0
    const keep = () => {
      this.#record(node, own, errors, surplus, seen, measured, x, y, size, own.chords.length ? null : this.plainPatches(x, y, size))
      // Its ruler is a leaf's only.
      if (this.rulerAt[node] >= 2) {
        const o = this.rulerAt[node] - 2
        this.tensorsFree[this.tensors[o]].push(o)
        this.rulerAt[node] = 0
      }
      // The parent's record serves only its leaf children: once the last of
      // them splits, it is dropped (a fine field holds a million of them).
      if (parentNode >= 0) {
        const first = this.mesh.first(parentNode)
        let leaves = 0
        for (let i = first; i < first + 4; i++) if (i !== node && this.mesh.isLeaf(i)) leaves++
        if (!leaves) this.#dropRecord(parentNode)
      }
      return true
    }
    if (depth < START_DEPTH) return keep()
    // How far its cuts stray from the parent's chords: grid units, ruler units.
    let stray = 0, strayUnits = 0
    for (const chord of own.chords) for (const c of [chord.p, chord.q]) {
      const [d, u] = parent.chords.length ? SurfaceBuilder.distance(c, parent.chords, ruler) : [size, ruler.size(size)]
      stray = Math.max(stray, d)
      strayUnits = Math.max(strayUnits, u)
    }
    // Points near a jump (the parent's chords or the leaf's, as far as they
    // may still move: twice the stray, at least twice the allowance of half
    // a unit or one grid unit) are left to the chords.
    const jumps = [...parent.chords, ...own.chords].filter(c => c.jump)
    const near = jumps.length ? (qx, qy) => {
      const [d, u] = SurfaceBuilder.distance([qx, qy], jumps, ruler)
      return u < Math.max(2, 2 * strayUnits) || d < Math.max(4, 2 * stray)
    } : () => false
    errors = SurfaceBuilder.errors(own, parent, near)
    surplus = SurfaceBuilder.surplus(errors)
    // The rate is trusted once two generations agree on it.
    seen = SurfaceBuilder.seen(surplus, parent, x, y)
    const rate = Math.max(seen, parent.seen)
    // Failing: predicted to, or seen to (a kink: refined to the resolution).
    // Checked at the spokes too when predicted within the model's own
    // uncertainty (a generation's rate) of failing.
    // Predicted on the larger of the surplus on its parent's fan and on the
    // parent's plain fan (PRED_MARGIN; the rate and the record keep the
    // former).
    const gauge = parent.plain ? Math.max(surplus, SurfaceBuilder.surplus(SurfaceBuilder.errors(own, parent.plain, near))) : surplus
    const predicted = PRED_MARGIN * gauge * rate, tol = this.tolerance
    // A leaf none of whose data points shows an error, but where some cannot
    // be compared (undefined in the field or outside the parent's clipped
    // patches; the others the parent's own data, error 0 by construction),
    // has no prediction: failing.
    const blind = own.patches.length > 0 && !(surplus > 0) && errors.some(e => !finite(e[2]))
    // Checked where the prediction cannot see: data it rests on (see
    // checked()); a rate too slow to extrapolate (TRUST_RATE).
    const checked = this.checked(own, parent, x, y, size, near)
    const untrusted = rate > TRUST_RATE && CONVERGENCE * predicted > tol
    // Its roughness B(σ) (see NOISE_LIMIT): σ free from its stencils (an
    // upper estimate: their devs not falling as a smooth field's do, and σ
    // recorded at its vertices), probed far below its scale only where that
    // could change a decision (3 to 6 evaluations, shared by the siblings).
    const {free, recorded, recordedSize} = sampler.suspect(SurfaceBuilder.#corners(own)), lambda = this.lebesgue(own, size)
    const spread = FieldSampler.NOISE_SPREAD, limitK = this.noiseLimit(own, x, y, size)
    const B = sigma => (1 + lambda) * spread * sigma, Bmin = sigma => (1 + LEBESGUE_MIN) * spread * sigma
    let sigma = null, probed = null
    const probe = () => probed ??= this.localNoise(x, y, size)
    const noise = () => sigma ??= measured = Math.max(recorded, probe())
    // Whether an error v (its margin applied) and c·B are within the limit
    // (the global noise's charge, tolerance − limit, where larger: not
    // charged twice), the leaf not noise-limited. A test that passes with
    // the free σ passes; one that fails with it is decided on the probe's.
    const within = (v, c, limit) => {
      // (an error not compared, NaN, as the tests without roughness: passing)
      if (v > limit) return false
      const ok = s => NOISE_LIMIT * B(s) < tol && !(v + Math.max(c * B(s), tol - limit) > tol)
      if (sigma === null && ok(free)) return true
      return ok(noise())
    }
    // Whether within() holds on what is known so far (σ measured, else the
    // free σ), probing nothing: where it does, within() does as well.
    const surely = (v, c, limit) => !(v > limit) && NOISE_LIMIT * B(sigma ?? free) < tol && !(v + Math.max(c * B(sigma ?? free), tol - limit) > tol)
    let failing = blind || !checked || predicted > tol || this.residual(own, parent, x, y, size, near) > tol || CONVERGENCE * predicted > tol && SPOKE_MARGIN * this.spokes(own, x, y, size, near) > tol ||
      untrusted && (ruler.size(size) < 1 || !this.untrustedWithin(own, x, y, size, within, gauge))
    // Accepted on its prediction: the smooth part's error from noisy points,
    // rate·(surplus + B), and the roughness B: predicted + (1 + rate)·B.
    if (!failing && !within(predicted, 1 + rate, tol)) failing = true
    // Clipped by the boundary: its prediction certifies nothing uniformly (a
    // small piece is seen by no check); accepted on its certified bound K.
    // Noise moves each measurement by B at most, so K by N·B, and the error
    // between the points by B: charged (1 + N)·B (see clippedBound()).
    // Where that charge alone fills the tolerance, no K passes, here or (as
    // a rule) in its children, whose pieces are measured as noisily:
    // noise-limited, not split.
    if (!failing && own.chords.length && !own.chords.some(c => c.jump) && !blind) {
      const R = [], SP = [], r = this.residual(own, parent, x, y, size, near, R), sp = this.spokes(own, x, y, size, near, SP)
      const [bound, gain] = this.clippedBound(own, parent, x, y, size, near, surplus, {R, r, SP, sp}, (K, N) => surely(K, 1 + N, tol))
      this.stats.clipChecked++
      if (!within(bound, 1 + gain, tol)) {
        failing = true
        this.stats.clipFailed++
        if (bound === Infinity) this.stats.clipBlind++
        else if ((1 + gain) * B(noise()) >= tol) {
          this.stats.clipNoisy++
          this.flags[node] |= UNRESOLVED | NOISY
          return false
        }
      }
    }
    // The leaf's chords are predicted off by a quarter of their stray from
    // the parent's; a leaf kept on that prediction is checked once.
    const straying = strayUnits / 4 > 1 / 2 && stray / 4 > 1 || !failing && this.cutter.bulges(own.chords, ruler)
    if (!failing && !straying) return false
    // Noise or an erratic field: unresolved, followed no further.
    const rough = failing && ruler.size(size) >= 1 && depth < FLOOR_DEPTH && this.rough(own, x, y, size)
    if (rough) this.stats.rough++
    const splits = ruler.size(size) >= 1 && depth < FLOOR_DEPTH && !rough
    // Noise-limited: no leaf of the smallest Λ with its σ could be accepted.
    // Unresolved (reported), not split; its σ recorded at its vertices (its
    // neighbours' patches rest on the same data: see build()). Probed where
    // the free estimate says so. A leaf failing where its error does not
    // converge (or its data is not checked: noise shows as both) is probed
    // at its worst misfit too (its largest error from the parent's: noise
    // may be confined to a side, as a projection's near its extent's edge):
    // at steps d and d/2, where a smooth field's third differences fall 8
    // times and noise's do not (taken as noise if they fell by less than half).
    const slow = rate > TRUST_RATE || !checked
    let worstNoise = false
    if (failing && slow && limitK * Bmin(probed ?? free) >= tol && limitK * Bmin(probe()) < tol) {
      let worst = null
      for (const e of errors) if (finite(e[2]) && Number.isInteger(e[0]) && Number.isInteger(e[1]) && (!worst || e[2] > worst[2])) worst = e
      if (worst) {
        const a = sampler.localNoise(worst[0], worst[1], FieldSampler.STEP_RATIO * (2 * size)), b = sampler.localNoise(worst[0], worst[1], FieldSampler.STEP_RATIO * size)
        if (b >= a / 2 && Math.min(a, b) > probed) probed = Math.min(a, b), sigma = null, worstNoise = true
      }
    }
    if (failing && limitK * Bmin(probed ?? free) >= tol && limitK * Bmin(probe()) >= tol && (worstNoise || this.noiseConfirmed(x, y, size, probed, limitK))) {
      for (const p of SurfaceBuilder.#corners(own)) if (Number.isInteger(p[0]) && Number.isInteger(p[1])) sampler.recordNoise(p[0], p[1], probed, size)
      this.flags[node] |= UNRESOLVED | NOISY
      return false
    }
    // Resting on a vertex a noise-limited leaf of its size or smaller
    // recorded (σ there failing it): the ring, unresolved, not split (its
    // children next to the vertex would rest on it as well). A larger
    // recording leaf's σ only fails its acceptance: split (its children away
    // from the vertex do not rest on it), down to the resolution.
    if (failing && recorded > 0 && size <= recordedSize && limitK * B(recorded) >= tol) {
      this.flags[node] |= UNRESOLVED | NOISY
      return false
    }
    // The look-ahead veto, where the leaf's samples can be trusted: not
    // missed by more than the field varies over the leaf (a jump, a feature
    // between the points), no boundary or jump, not a noise-limited field,
    // its data checked. Then, by the rate's evidence:
    // - trusted (two generations within TRUST_RATE): the look-ahead (its
    //   margin assumes the quartic term);
    // - this leaf's own generation converging so, the parent's not: the
    //   look-ahead too, whose drop test (its children's error against its
    //   own, LOOK_RATE) is the next generation's rate: two generations
    //   agree, the trust TRUST_RATE asks for, one generation later;
    // - else (no trusted rate, the prediction itself not to be
    //   extrapolated): accepted only on the evidence an untrusted leaf
    //   predicted to pass is (see untrustedAccepted()).
    let lo = Infinity, hi = -Infinity
    for (const q of own.points) if (finite(q[2])) { if (q[2] < lo) lo = q[2]; if (q[2] > hi) hi = q[2] }
    if (splits && failing && checked && !straying && !own.chords.length && !this.stats.noiseLimited && surplus <= (hi - lo) / 2) {
      if (rate <= TRUST_RATE) { if (!this.measuredFailing(own, parent, x, y, size, gauge, within)) return false }
      else if (seen <= TRUST_RATE && !this.measuredFailing(own, parent, x, y, size, gauge, within)) return false
      else if (!blind && this.untrustedAccepted(own, parent, x, y, size, near, predicted, within, gauge)) return false
    }
    if (splits) return keep()
    if (failing) this.flags[node] |= UNRESOLVED
    // Failing where its own roughness leaves no acceptance (below the
    // resolution): reported as noise-limited too.
    if (failing && sigma !== null && limitK * B(sigma) >= tol) this.flags[node] |= NOISY
    return false
  }

  // A leaf's record with no surface (outside the domain).
  static #empty(fan) {
    return {patches: [], triangles: fan.map(T => ({T, D: null, pieces: []}))}
  }

  // The domain's constraints at grid point (x, y) (cached), null where unknown.
  #domainAt(x, y) {
    const N = this.N, e = this.extent, wx = this.periodicX ? ((x % N) + N) % N : x, key = y * (N + 1) + wx
    const cached = this.domainCache.get(key)
    if (cached !== undefined) return cached
    this.stats.domainEvaluations++
    let g
    try { g = this.domainParts([e[0] + wx / N * (e[2] - e[0]), e[1] + y / N * (e[3] - e[1])]) } catch { g = null }
    if (!(Array.isArray(g) && g.length && g.every(finite))) g = null
    this.domainCache.set(key, g)
    return g
  }

  // Whether a leaf is outside the domain: one constraint above twice its
  // curvature (the largest miss of a midpoint from its ends' mean, along the
  // 8 lines of the 9 points) at all 9 points, so (to second order) on the
  // whole leaf. If not, marks it inside where every constraint is below
  // minus twice its curvature at all its known points (a point where the
  // domain is unknown, a failure of the field, is the cutter's: such a leaf
  // is never outside).
  #outsideDomain(node, x, y, size) {
    const h = size / 2, G = []
    for (let j = 0; j <= 2; j++) for (let i = 0; i <= 2; i++) G.push(this.#domainAt(x + i * h, y + j * h))
    const known = G.filter(Boolean)
    if (!known.length) return false
    const K = known[0].length
    if (!known.every(g => g.length === K)) return false
    const curvature = k => {
      let c = 0
      for (const [a, m, b] of DOMAIN_LINES) if (G[a] && G[m] && G[b]) c = Math.max(c, Math.abs(G[m][k] - (G[a][k] + G[b][k]) / 2))
      return c
    }
    if (known.length === 9) for (let k = 0; k < K; k++) if (Math.min(...G.map(g => g[k])) > 2 * curvature(k)) return true
    for (let k = 0; k < K; k++) if (!(Math.max(...known.map(g => g[k])) < -2 * curvature(k))) return false
    this.flags[node] |= INSIDE
    return false
  }

  // A leaf's patches' corners [x, y] (cut and jump points among them).
  static *#corners(own) {
    for (const {P} of own.patches) yield* P
  }

  // A bound on a leaf's patches' Lebesgue constant for value noise (see
  // FieldSampler.LEBESGUE_BASE): from the largest gradient gain of its
  // corners, in half leaf sizes. A cut point's: its forward differences'
  // step; a jump point's: the small step's.
  lebesgue(own, size) {
    const sampler = this.sampler
    let g = 0
    for (const p of SurfaceBuilder.#corners(own)) {
      if (!Number.isInteger(p[0]) || !Number.isInteger(p[1])) {
        const h = this.cutter.cutStepAt(p[0], p[1]), cg = h ? size / h : 1 / sampler.ratio
        if (cg > g) g = cg
        continue
      }
      const v = sampler.slot(p[0], p[1])
      if (v < 0) continue
      for (const axis of [1, 2]) {
        const gi = sampler.gain(v, axis) * size / 2
        if (gi > g) g = gi
      }
    }
    return FieldSampler.LEBESGUE_BASE + FieldSampler.LEBESGUE_SLOPE * g
  }

  // The field's roughness at a leaf (FieldSampler.localNoise()): at its
  // parent's centre (a corner of the leaf, a data point), step STEP_RATIO
  // times the parent's size: the same points for the four siblings.
  localNoise(x, y, size) {
    const p = 2 * size
    return this.sampler.localNoise(x - (x % p) + size, y - (y % p) + size, FieldSampler.STEP_RATIO * p)
  }

  // Whether σ probed at a leaf (localNoise(), step d) is noise, not the
  // smooth part of its third differences (an oscillation a few levels finer
  // has them ~ f'''·d³ as large as noise): probed again at the step h where
  // that smooth part, σ at most (f''' ≤ σ·√20 / d³), falls to SMOOTH_SHARE
  // of the verdict's threshold σ* (noise-limited at the smallest Λ):
  // h = d·(SMOOTH_SHARE·σ* / σ)^(1/3), not below the input-precision floor
  // (FieldSampler.NOISE_STEP). Noise if that draw is above twice the smooth
  // part's bound (σ*/4: f''' may differ by 2 between the two steps' spans).
  // The step is half d at most (σ ≥ σ*); the threshold a quarter of σ*,
  // far below σ, and the draw four third differences (both axes, both ways:
  // a projection's round-off leaves some of them exactly 0 at fine steps),
  // so it rarely turns noise down: a noise leaf turned down splits, its four
  // children facing the same test (more than a quarter of them turned down
  // would cascade to the floor depth, as a ratio test of single draws does).
  noiseConfirmed(x, y, size, sigma, limit = NOISE_LIMIT) {
    const p = 2 * size, threshold = this.tolerance / (limit * (1 + LEBESGUE_MIN) * FieldSampler.NOISE_SPREAD)
    const h = Math.max(FieldSampler.NOISE_STEP * this.N, FieldSampler.STEP_RATIO * p * Math.cbrt(SMOOTH_SHARE * threshold / sigma))
    return this.sampler.localNoise(x - (x % p) + size, y - (y % p) + size, h, true) >= 2 * SMOOTH_SHARE * threshold
  }

  // Whether the data a leaf's patches rest on can be relied on beyond what
  // its prediction sees:
  // - no vertex of theirs is blind (its gradient unknown);
  // - it has a data point the parent's patches can be compared at (defined,
  //   inside them, not one of their own data points): else nothing of it is
  //   predicted; and each patch a defined interior point (but across a
  //   jump): else nothing of the patch is checked;
  // - they miss no sample already taken on their edges' lines (the
  //   bisection for their cuts: a cut point's gradient, a forward difference
  //   at a small step, acts there; free), times EDGE_PEAK, by more than the
  //   tolerance;
  // - a vertex estimated for a finer neighbour with a gradient over its
  //   budget at this leaf's size (its gap, as a change over the leaf, above
  //   tolerance / 8; or a forward difference, but next to a jump): the
  //   leaf's spoke to it misses its midpoint, times EDGE_PEAK, by no more
  //   than the tolerance (one evaluation; a quarter centre's when it is a
  //   corner, sampled for the children anyway).
  checked(own, parent, x, y, size, near) {
    const sampler = this.sampler, vertices = []
    for (const {P} of own.patches) for (const p of P) {
      if (!Number.isInteger(p[0]) || !Number.isInteger(p[1])) continue
      const v = sampler.slot(p[0], p[1])
      if (v >= 0 && sampler.blind(v)) return false
      if (v >= 0) vertices.push([p, v])
    }
    const pts = own.points, [l0, l1, l2] = INTERIOR, data = new Set(), pp = parent.patches
    for (let i = 0; i < pp.length; i += STRIDE) {
      for (let k = 0; k < 3; k++) data.add(`${pp[i + 2 * k]},${pp[i + 2 * k + 1]}`)
      data.add(`${l0 * pp[i] + l1 * pp[i + 2] + l2 * pp[i + 4]},${l0 * pp[i + 1] + l1 * pp[i + 3] + l2 * pp[i + 5]}`)
    }
    let compared = false
    for (let i = 0; i < pts.length; i++) {
      const [qx, qy, f] = pts[i]
      if (near(qx, qy)) compared = true
      else if (i % 4 === 0 && !finite(f) && !finite(sampler.value(qx, qy, 'interior'))) return false
      else if (!compared && finite(f) && !data.has(`${qx},${qy}`) && finite(SurfaceBuilder.recordValue(parent, qx, qy))) compared = true
    }
    if (pts.length && !compared) return false
    const tol = this.tolerance, miss = (qx, qy, f) => {
      if (near(qx, qy) || !finite(f)) return false
      const value = SurfaceBuilder.valueOf(own.patches, qx, qy)
      return finite(value) && EDGE_PEAK * Math.abs(f - value) > tol
    }
    for (const {P} of own.patches) for (let i = 0; i < 3; i++) {
      const a = P[i], b = P[(i + 1) % 3]
      if (!a.every(Number.isInteger) || !b.every(Number.isInteger)) continue
      let missed = false
      this.cutter.samplesBetween(a, b, (u, f) => { if (!missed && miss(a[0] + u * (b[0] - a[0]), a[1] + u * (b[1] - a[1]), f)) missed = true })
      if (missed) return false
    }
    const cx = x + size / 2, cy = y + size / 2, jump = own.chords.some(c => c.jump), budget = tol / 8, done = new Set()
    for (const [p, v] of vertices) {
      const k = `${p}`
      if (done.has(k) || !(sampler.cellSize(v) < size) || !(!jump && (sampler.step(v, 1) || sampler.step(v, 2)) || Math.max(sampler.vgap[2 * v], sampler.vgap[2 * v + 1]) * size > budget)) continue
      done.add(k)
      const mx = (cx + p[0]) / 2, my = (cy + p[1]) / 2
      if (Number.isInteger(mx) && Number.isInteger(my) && finite(SurfaceBuilder.valueOf(own.patches, mx, my)) && miss(mx, my, sampler.value(mx, my, 'vertex'))) return false
    }
    return true
  }

  // Whether a leaf with an untrusted rate, predicted to fail, is accepted on
  // the evidence an untrusted leaf predicted to pass is (decide(): a rate too
  // slow to extrapolate makes the prediction no evidence either way, and the
  // measurement decides): nothing seen failing (its residual, its spokes;
  // their points sampled for the children anyway), and its error measured at
  // its children's points within the limit (untrustedWithin()). Counted as
  // vetoed.
  untrustedAccepted(own, parent, x, y, size, near, predicted, within, surplus) {
    const s = this.stats, before = s.evaluations, tol = this.tolerance
    if (this.residual(own, parent, x, y, size, near) > tol || CONVERGENCE * predicted > tol && SPOKE_MARGIN * this.spokes(own, x, y, size, near) > tol) return false
    // (A fan split by its sibling: SPLIT_LOOK_MARGIN.)
    const ok = this.untrustedWithin(own, x, y, size, within, surplus, this.innerSplit(own, x, y, size) ? SPLIT_LOOK_MARGIN : UNTRUSTED_MARGIN)
    if (ok) { s.vetoed++; s.vetoEvaluations += s.evaluations - before }
    return ok
  }

  // Whether an untrusted leaf's error, measured at its children's points, is
  // within the limit: the smooth part's error up to UNTRUSTED_MARGIN times
  // what is measured, plus its roughness, UNTRUSTED_MARGIN + 1 times B
  // (`within`: decide()'s test).
  untrustedWithin(own, x, y, size, within, surplus, margin = UNTRUSTED_MARGIN) {
    return within(margin * this.measured(own, x, y, size, surplus, margin), margin + 1, this.limit())
  }

  // How many times a leaf's roughness B must fit in the tolerance for the
  // measured acceptance it falls back on to pass on noise alone (see
  // NOISE_LIMIT): 5, or 11.6 on a fan with an inner side split.
  noiseLimit(own, x, y, size) {
    return pureNoise(this.innerSplit(own, x, y, size) ? SPLIT_LOOK_MARGIN : UNTRUSTED_MARGIN)
  }

  // Whether a side the leaf shares with a sibling carries a finer vertex
  // (the sibling split): see SPLIT_LOOK_MARGIN.
  innerSplit(own, x, y, size) {
    const p = 2 * size, sx = x % p ? x : x + size, sy = y % p ? y : y + size
    for (const {P} of own.patches) for (const [qx, qy] of P) {
      if (qx === sx && qy > y && qy < y + size || qy === sy && qx > x && qx < x + size) return true
    }
    return false
  }

  // A cell's plain fan (its centre and corners, whatever its neighbours),
  // packed for its record ({corners: 5 × [x, y, f, ∂x, ∂y], c: 4 centre
  // controls}); null where its data is undefined. Its children's surplus is
  // measured on it too (see PRED_MARGIN): its interior points are the
  // children's inner side midpoints, which residual() samples anyway.
  plainPatches(x, y, size) {
    const sampler = this.sampler, step = this.cutter.noiseStep(size, sampler.local)
    const k = [[x + size / 2, y + size / 2], [x, y], [x + size, y], [x + size, y + size], [x, y + size]], c = []
    const D = k.map(p => sampler.vertex(p[0], p[1], size, step))
    for (let i = 0; i < 4; i++) {
      const j = [0, 1 + i, 1 + (i + 1) % 4], PD = j.map(m => D[m])
      if (!PD.every(d => finite(d[0]))) return null
      c.push(this.patch({P: j.map(m => k[m]), D: PD, J: 0}).c[9])
    }
    return {corners: k.map((p, m) => [p[0], p[1], D[m][0], D[m][1], D[m][2]]), c}
  }

  // The tolerance less the noise (for a leaf's error measured at points).
  limit() {
    return this.tolerance - this.stats.noise * (1 + 1 / (3 * this.sampler.ratio))
  }

  // A leaf's error measured at its children's data points (Infinity where
  // one is undefined): their vertices, then their interior points unless the
  // vertices' error is within the limit with the margin doubled (8 points,
  // none inside the children's patches).
  measured(own, x, y, size, surplus = 0, margin = UNTRUSTED_MARGIN) {
    const a = this.lookahead(own, x, y, size, false)
    if (a === null) return Infinity
    // (The vertices alone are blind to xy(x² − y²): not where their error
    // fell LOOK_DROP below the surplus, docs/bezier-surface-constants.md
    // §3.5.)
    if (2 * margin * a <= this.limit() && !(a < LOOK_DROP * surplus)) return a
    const b = this.lookahead(own, x, y, size, true)
    return b === null ? Infinity : Math.max(a, b)
  }

  // The largest error of a leaf's patches at its children's points: the 4
  // child edge midpoints and 4 child centres (vertices), then (interior) the
  // 16 child interior points. Values only, sampled for the children anyway.
  // null where undefined.
  lookahead(own, x, y, size, interior) {
    const h = size / 2, q = h / 4, points = []
    for (const [i, j] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      const cx = x + h / 2 + i * h, cy = y + h / 2 + j * h
      if (interior) points.push([cx + q, cy], [cx - q, cy], [cx, cy + q], [cx, cy - q])
      else points.push([cx, cy], [[x + h, y], [x, y + h], [x + size, y + h], [x + h, y + size]][i + 2 * j])
    }
    let error = 0
    for (const [px, py] of points) {
      const f = this.sampler.value(px, py, interior ? 'interior' : 'vertex'), a = SurfaceBuilder.valueOf(own.patches, px, py)
      if (!finite(f) || !finite(a)) return null
      if (Math.abs(f - a) > error) error = Math.abs(f - a)
    }
    return error
  }

  // Whether a leaf predicted to fail does, measured at its children's points
  // (with the margin for the error between them, and for the noise and its
  // roughness: `within`, decide()'s test).
  measuredFailing(own, parent, x, y, size, surplus, within) {
    const s = this.stats, before = s.evaluations, limit = this.limit(), split = this.innerSplit(own, x, y, size)
    let error = this.lookahead(own, x, y, size, false)
    if (error !== null && LOOK_MARGIN * error <= limit && (split || error < LOOK_DROP * surplus || VERTEX_MARGIN * error > limit)) {
      const inner = this.lookahead(own, x, y, size, true)
      error = inner === null ? null : Math.max(error, inner)
    }
    // The margin holds where the leaf's residual is its leading (quartic)
    // term's: then it shrank from the parent's by about 1/16 (LOOK_RATE).
    // A fan split by its sibling: SPLIT_LOOK_MARGIN, and its residual.
    const margin = split ? SPLIT_LOOK_MARGIN : LOOK_MARGIN
    const failing = error === null || error > LOOK_RATE * surplus || !within(margin * error, margin + 1, limit) ||
      split && this.residual(own, parent, x, y, size, () => false) > this.tolerance
    if (!failing) { s.vetoed++; s.vetoEvaluations += s.evaluations - before }
    return failing
  }

  /**
   * Refinement passes, top down. A leaf is decided on its fan as it is
   * then; a neighbour split later adds vertices to its sides (and so new
   * edges, cuts and data points: sampled for the surface anyway), which may
   * show it more of the domain than it saw (all of it, when it saw none). A
   * leaf whose fan has changed since it was decided is decided again, until
   * a pass splits nothing. So is one whose corner data a neighbour's split
   * has re-estimated (finer gradients, at a smaller cell's spacing): its
   * patches are built on that data, not on what it was decided with. Once a
   * pass splits nothing, a leaf resting on σ a noise-limited neighbour
   * recorded is decided again, once.
   * Returns the surface's data (BezierSurface's constructor takes it).
   */
  build() {
    const mesh = this.mesh, stats = this.stats, sampler = this.sampler, flags = this.flags
    for (let splits = 1; splits; stats.passes++) {
      splits = 0
      mesh.refine((node, x, y, size, depth, parent) => {
        if (!mesh.isLeaf(node)) return false
        if (node >= this.nodeCapacity) this.#growNodes()
        if (depth > stats.maxDepth) stats.maxDepth = depth
        const signature = this.#signature(this.fan(x, y, size))
        if (this.signature[node] === signature) return false
        flags[node] &= ~(UNRESOLVED | NOISY | OUTSIDE)
        if (this.decide(node, x, y, size, depth, parent)) {
          this.outCount[node] = 0
          return ++splits
        }
        // The fan as decided on: its own surface has estimated its vertices
        // for its size (taken before, every new leaf would be decided again).
        this.signature[node] = this.#signature(this.fan(x, y, size))
        this.#output(node, x, y, size, this.own)
        return false
      })
      // A leaf accepted before a neighbour sharing a vertex was found
      // noise-limited rests on its data (σ recorded there): decided again
      // (its acceptance fails; split, or unresolved below the resolution).
      // Once: its clipped patches may not rest on the vertex after all.
      if (!splits) mesh.walk((node, x, y, size) => {
        if (!mesh.isLeaf(node)) return true
        if (flags[node] & (UNRESOLVED | AGAIN | OUTSIDE) || !this.signature[node]) return true
        const own = {patches: this.fan(x, y, size).map(P => ({P}))}, {recorded} = sampler.suspect(SurfaceBuilder.#corners(own))
        if (recorded > 0 && this.noiseLimit(own, x, y, size) * (1 + this.lebesgue(own, size)) * FieldSampler.NOISE_SPREAD * recorded >= this.tolerance) {
          this.signature[node] = 0
          flags[node] |= AGAIN
          stats.noisyRing++
          splits++
        }
        return true
      })
    }
    this.recordChords = null
    // Leaves written again below take their forward differences for the
    // global noise alone.
    sampler.local = 0
    this.own = null
    // A jump check that changed vertex data after the leaves around it were
    // kept: they are written again from the data as it ends up; so is a
    // leaf whose fan changed after it was decided in the last pass.
    const steadied = sampler.steadied
    for (let i = 0; i < steadied.length; i += 2) this.#leavesAt(steadied[i], steadied[i + 1], node => { flags[node] |= STALE })
    let unresolved = 0, area = 0, noisy = 0, noisyArea = 0
    mesh.walk((node, x, y, size) => {
      if (!mesh.isLeaf(node)) return true
      const signature = this.#signature(this.fan(x, y, size))
      if (flags[node] & STALE || signature !== this.signature[node]) {
        this.signature[node] = signature
        const fan = flags[node] & OUTSIDE ? null : this.surface(x, y, size, this.ruler(node, x, y, size))
        this.#output(node, x, y, size, fan ?? SurfaceBuilder.#empty(this.fan(x, y, size)))
      }
      if (flags[node] & UNRESOLVED) {
        unresolved++
        // Their area, in units² (each leaf's size squared).
        const a = this.ruler(node, x, y, size).size(size) ** 2
        if (finite(a)) area += a
        // Noise-limited leaves (unresolved too), and their area.
        if (flags[node] & NOISY) {
          noisy++
          if (finite(a)) noisyArea += a
        }
      }
      return true
    })
    stats.unresolved = unresolved
    stats.unresolvedArea = area
    stats.noisy = noisy
    stats.noisyArea = noisyArea
    stats.nodes = mesh.nodes
    // What the packing does not read is given back first, the rest after
    // it: the surface is decoded next.
    this.sampler.dropCaches()
    this.cutter.release()
    release(this.tensors, this.rulerAt, this.signature, this.recordAt, this.records, this.recordPatches)
    this.cutter = this.tensors = this.rulerAt = this.signature = this.recordAt = this.records = this.recordPatches = null
    const data = this.#pack()
    this.sampler.release()
    release(this.flags, this.outFirst, this.outCount, this.mesh.children)
    this.sampler = this.flags = this.outFirst = this.outCount = this.mesh = null
    return data
  }

  #growNodes() {
    const n = Math.max(1 << 12, Math.ceil(this.mesh.nodes * 1.25))
    for (const a of [this.flags, this.signature, this.outFirst, this.outCount, this.recordAt]) ensure(a, n)
    if (!this.plain) ensure(this.rulerAt, n)
    this.nodeCapacity = n
  }

  // A fan's signature: its length and its side points' vertex cell sizes
  // (each a power of two: its exponent), hashed to 53 bits, never 0.
  #signature(fan) {
    const sampler = this.sampler
    let h1 = 0x811c9dc5 ^ fan.length, h2 = Math.imul(fan.length + 1, 0x9e3779b1)
    for (const T of fan) {
      const v = sampler.slot(T[1][0], T[1][1]), c = v < 0 ? 0 : sampler.vsize[v] + 1
      h1 = Math.imul(h1 ^ c, 16777619)
      h2 = Math.imul(h2 ^ (c + 0x5bd1e995), 0x85ebca6b) ^ (h2 >>> 13)
    }
    return (h1 >>> 0) * 2097152 + ((h2 >>> 0) & 0x1fffff) + 1
  }

  // Calls visit(node) for each leaf whose closed cell holds grid point (x,
  // y) (across the periodic seam too).
  #leavesAt(x, y, visit) {
    const mesh = this.mesh, N = this.N
    const walk = (node, cx, cy, s) => {
      if (x < cx || x > cx + s || y < cy || y > cy + s) return
      if (mesh.isLeaf(node)) { visit(node); return }
      const c = mesh.first(node), h = s / 2
      walk(c, cx, cy, h); walk(c + 1, cx + h, cy, h); walk(c + 2, cx, cy + h, h); walk(c + 3, cx + h, cy + h, h)
    }
    if (this.periodicX) x = ((x % N) + N) % N
    walk(0, 0, 0, N)
    if (this.periodicX && x === 0) walk(0, -N, 0, N)
  }

  // A kept leaf's surface as a record in the output pool (in its old place
  // when it fits), Float32 throughout: its fan's length, its piece count,
  // its off-grid point count; per fan triangle its kind (WHOLE, else its
  // piece count); per piece of a clipped triangle its corners (0…2:
  // the triangle's, its vertex data; 3 + i: off-grid point i); per piece
  // its centre control; per off-grid point its position relative to the
  // leaf (in leaf sizes, as BezierSurface reads it) and data [f, ∂x, ∂y].
  #output(node, x, y, size, {triangles, patches}) {
    const record = [triangles.length, patches.length, 0], refs = [], off = [], offIndex = new Map()
    for (const {T, D, pieces} of triangles) {
      if (pieces.length === 1 && pieces[0].P === T && pieces[0].D === D) { record.push(WHOLE); continue }
      if (pieces.length >= WHOLE) throw Error('SurfaceBuilder: too many pieces')
      record.push(pieces.length)
      for (const {P, D: PD} of pieces) for (let i = 0; i < 3; i++) {
        const k = T.indexOf(P[i])
        if (k >= 0 && PD[i] === D[k]) { refs.push(k); continue }
        const point = [(P[i][0] - x) / size, (P[i][1] - y) / size, PD[i][0], PD[i][1], PD[i][2]], key = point.join()
        let j = offIndex.get(key)
        if (j === undefined) { offIndex.set(key, j = offIndex.size); off.push(...point) }
        refs.push(3 + j)
      }
    }
    if (offIndex.size > 65532) throw Error('SurfaceBuilder: too many off-grid points in a leaf')
    record[2] = offIndex.size
    record.push(...refs)
    for (const {c} of patches) record.push(c[9])
    record.push(...off)
    const n = record.length
    let first = this.outFirst[node]
    if (this.outCount[node] < n) {
      first = this.poolLength
      this.poolLength += n
      ensure(this.pool, this.poolLength)
    }
    this.pool.set(record, first)
    this.outFirst[node] = first
    this.outCount[node] = n
  }

  // The surface's data (BezierSurface's, which see): the tree; the leaves'
  // records in leaf order, their vertices' data once per grid point.
  #pack() {
    const mesh = this.mesh, flags = this.flags, pool = this.pool, sampler = this.sampler, vd = sampler.vd
    const kinds = growable(Uint8Array, 2 ** 32), refs = growable(Uint16Array, 2 ** 31), points = growable(Float32Array, 2 ** 31)
    const centres = growable(Float32Array, 2 ** 31), vertices = growable(Float32Array, 2 ** 31), slots = sampler.vertices
    let nk = 0, nr = 0, np = 0, nc = 0, nv = 0, leaf = 0
    // With a domain: per leaf (a bit, in leaf order) whether it is clipped at the query.
    const crossed = this.domainParts ? growable(Uint8Array, 2 ** 28) : null
    const vertex = p => {
      const k = sampler.key(p[0], p[1])
      // The sampler's slot table marks a vertex packed (−1 − its index):
      // nothing reads it after.
      const v = slots.get(k)
      if (v < 0) return
      slots.set(k, 0, -1 - nv)
      ensure(vertices, 3 * nv + 3)
      vertices[3 * nv] = vd[3 * v]; vertices[3 * nv + 1] = vd[3 * v + 1]; vertices[3 * nv + 2] = vd[3 * v + 2]
      nv++
    }
    mesh.walk((node, x, y, size) => {
      if (!mesh.isLeaf(node)) return true
      const fan = this.fan(x, y, size)
      if (!this.outCount[node]) throw Error('SurfaceBuilder: a leaf was never kept')
      let o = this.outFirst[node]
      const length = pool[o], pieces = pool[o + 1], offCount = pool[o + 2]
      if (length !== fan.length) throw Error('SurfaceBuilder: a leaf record does not match its fan')
      if (crossed) {
        ensure(crossed, (leaf >> 3) + 1)
        if (!(flags[node] & (INSIDE | OUTSIDE))) crossed[leaf >> 3] |= 1 << (leaf & 7), this.stats.crossedLeaves++
        else if (flags[node] & OUTSIDE) this.stats.outsideLeaves++
        leaf++
      }
      o += 3
      ensure(kinds, nk + length)
      let r = o + length
      for (const T of fan) {
        const kind = pool[o++]
        kinds[nk++] = kind
        if (kind === WHOLE) { for (const p of T) vertex(p); continue }
        ensure(refs, nr + 3 * kind)
        for (let i = 0; i < 3 * kind; i++) {
          const ref = pool[r++]
          refs[nr++] = ref
          if (ref < 3) vertex(T[ref])
        }
      }
      ensure(centres, nc + pieces)
      if (flags[node] & UNRESOLVED) centres.fill(NaN, nc, nc += pieces)
      else for (let i = 0; i < pieces; i++) centres[nc++] = pool[r++]
      if (flags[node] & UNRESOLVED) r += pieces
      ensure(points, np + 5 * offCount)
      for (let i = 0; i < 5 * offCount; i++) points[np++] = pool[r++]
      return true
    })
    release(this.pool)
    this.pool = null
    const fixed = (array, length) => new array.constructor(array.buffer.transferToFixedLength(length * array.BYTES_PER_ELEMENT))
    const stats = this.stats
    stats.patches = nc
    return {
      extent: this.extent, periodicX: this.periodicX, visibility: this.field.visibility ?? null, tolerance: this.tolerance, resolution: this.resolution,
      depth: FLOOR_DEPTH + 3, children: mesh.children.slice(0, mesh.nodes),
      vertices: fixed(vertices, 3 * nv), kinds: fixed(kinds, nk), refs: fixed(refs, nr), points: fixed(points, np), centres: fixed(centres, nc), stats,
      ...crossed ? {crossed: fixed(crossed, (leaf + 7) >> 3), domain: this.field} : {},
    }
  }
}

// The inverse of a small square matrix (Gauss-Jordan, partial pivoting), or
// null where it is singular relative to its scale (PIVOT).
const invert = M => {
  const n = M.length, A = M.map((r, i) => [...r, ...M.map((_, j) => +(i === j))])
  const scale = Math.max(...M.map(r => Math.max(...r.map(Math.abs))))
  if (!(scale > 0)) return null
  for (let c = 0; c < n; c++) {
    let p = c
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r
    if (!(Math.abs(A[p][c]) > PIVOT * scale)) return null
    ;[A[c], A[p]] = [A[p], A[c]]
    const d = A[c][c]
    for (let j = 0; j < 2 * n; j++) A[c][j] /= d
    for (let r = 0; r < n; r++) if (r !== c && A[r][c]) { const f = A[r][c]; for (let j = 0; j < 2 * n; j++) A[r][j] -= f * A[c][j] }
  }
  return A.map(r => r.slice(n))
}

// Degree-4 Bernstein on a triangle: its 15 domain points (i, j, k), i + j +
// k = 4 (flat), and the matrix taking values there to coefficients (15 × 15,
// by rows; made once).
let B4 = null
const bernstein4 = () => {
  if (B4) return B4
  const points = [], fact = n => n < 2 ? 1 : n * fact(n - 1)
  for (let i = 0; i <= 4; i++) for (let j = 0; i + j <= 4; j++) points.push([i, j, 4 - i - j])
  const M = points.map(([i, j, k]) => points.map(([a, b, c]) => fact(4) / (fact(a) * fact(b) * fact(c)) * (i / 4) ** a * (j / 4) ** b * (k / 4) ** c))
  const inverse = invert(M)
  return B4 = {points: points.flat(), matrix: Float64Array.from(inverse.flat())}
}

// A leaf's metric, in resolution units per grid unit: symmetric tensors
// [a, b, c] (none: zero, no detail needed; one not finite: unknown, as
// infinitely fine). A grid step's length is the largest among them.
class Ruler {
  // Its tensors: t[o] of them, [a, b, c] each from t[o + 1].
  constructor(t, o) {
    this.t = t
    this.o = o
    this.end = o + 1 + 3 * t[o]
    let infinite = false
    for (let i = o + 1; i < this.end; i++) if (!finite(t[i])) infinite = true
    this.infinite = infinite
  }

  // The length of grid step (dx, dy), in units.
  units(dx, dy) {
    if (!dx && !dy) return 0
    if (this.infinite) return Infinity
    const t = this.t
    let m = 0
    for (let i = this.o + 1; i < this.end; i += 3) {
      const a = t[i], b = t[i + 1], c = t[i + 2], q = a * dx * dx + 2 * b * dx * dy + c * dy * dy
      if (q > m) m = q
    }
    return Math.sqrt(m)
  }

  // The grid length along (dx, dy) that is u units long, at least one grid
  // unit (Infinity where that direction needs no detail).
  span(dx, dy, u) {
    return Math.max(u * Math.sqrt(dx * dx + dy * dy) / this.units(dx, dy), 1)
  }

  // A cell's size (side `size`, grid units) in units: the square root of
  // its image's area (a sliver is small however long it is), the largest
  // among the tensors.
  size(size) {
    if (this.infinite) return Infinity
    let m = 0
    const t = this.t
    for (let i = this.o + 1; i < this.end; i += 3) m = Math.max(m, Math.sqrt(Math.max(0, t[i] * t[i + 2] - t[i + 1] * t[i + 1])))
    return size * Math.sqrt(m)
  }
}
