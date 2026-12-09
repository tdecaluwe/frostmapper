import {BezierTriangle} from './bezier_triangle.js'
import {EdgeCutter} from './edge_cutter.js'
import {FieldSampler} from './field_sampler.js'
import {KdMesh} from './kd_mesh.js'
import {ResolutionMetric} from './resolution_metric.js'
import {Smoothness, sardBound, taylorBound} from './smoothness.js'
import {BoundaryCurves} from './boundary_curves.js'

const finite = Number.isFinite
// Refinement starts from a 2^START_DEPTH grid of cells: a feature smaller
// than its data points' spacing (1/64 of the extent) can be missed.
const START_DEPTH = 4
// Fit acceptance where the smoothness is given (fitBound()): the points
// (leaf units from its centre), the monomials u^a v^b (the quartics last,
// u^(4−k) v^k), and each quartic's sup error on a unit leaf's fan, any
// side split to quarters (docs/proofs/smooth/mono.py, the worst over 81
// side configurations, + 2 %).
const FIT_POINTS = [[0, 0], [-.5, -.5], [.5, -.5], [.5, .5], [-.5, .5], [-.5, 0], [.5, 0], [0, -.5], [0, .5], [-1, 0], [1, 0], [0, -1], [0, 1],
  [0, -.25], [0, .25], [-.25, 0], [.25, 0], [-1, -.5], [1, -.5], [-1, .5], [1, .5], [-.5, -1], [.5, -1], [-.5, 1], [.5, 1],
  [-1.5, -.5], [1.5, -.5], [-1.5, .5], [1.5, .5], [-.5, -1.5], [.5, -1.5], [-.5, 1.5], [.5, 1.5]]
const FIT_TERMS = [[0, 0], [1, 0], [0, 1], [2, 0], [1, 1], [0, 2], [3, 0], [2, 1], [1, 2], [0, 3], [4, 0], [3, 1], [2, 2], [1, 3], [0, 4]]
const FIT_SUP = [.0638, .00455, .00399, .00455, .0638]
// The reach of what fitBound() reads, in sides from the leaf's centre per
// axis: FIT_POINTS (3/2), its vertices' stencil nodes (1/2 + 2·SPACING).
const FIT_REACH = 1.5
// fitBound()'s weights per set of known points (a bit mask of FIT_POINTS).
const FITS = new Map()
// Cardinal patches per triangle shape (#cards()).
const CARDS = new Map()
// Per cardinal patches (#cards()), per part T (by its corners less the
// piece's first): the Bernstein coefficients' magnitudes of each on T
// (#partSard()). Exact: they read differences alone.
const PART_COEFS = new WeakMap()
// clippedBound()'s pieces per shape in the leaf's own units (corners less
// its centre, over its sides; the interior point): each basis quartic's
// patch, the error's Bernstein coefficients on the piece and on its parts
// split in 16. Exact: the leaf's dyadic coordinates make the units exact,
// and the patches read differences alone.
const CLIP_PIECES = new Map()
// A run-time leaf's certificate data where it surely fails (#surelyFails()).
const SURE = Object.freeze({sure: true})
const BINOMIAL5 = [1, 5, 10, 10, 5, 1]
// The true error's remainder share in the tables' model, per stencil
// (FieldSampler's: c0, c1, c2, one-sided), a proven sup per K·L⁵ over each
// piece of the 81 fans (docs/proofs/k_clip/sard_t_sup.py; one-sided in any
// orientation, by symmetry). SARD_DELTA.T is the largest.
const MODEL_T = [.0023, .0018, .0018, .0043]
// The models #tailOf() compares a leaf with: per axis the stencil (x, y)
// and its MODEL_T, the same stencil at every vertex at SPACING times the
// leaf's sides.
const MODELS = [[0, 0, 0], [1, 1, 1], [2, 2, 2], [3, 3, 3], [3, 4, 3], [4, 3, 3], [4, 4, 3]]
const MODEL_SPACING = 1 / 2
// Grid coordinates are integers 0…N, N = 2^(FLOOR_DEPTH + 3), so that every
// data point of a cell (eighths of it) is a grid point; keys y·(N+1) + x are
// exact while N² < 2^53. Cells stop at 2^-FLOOR_DEPTH of the extent.
const FLOOR_DEPTH = 23
// The interior point each triangle's centre goes through (barycentric, from
// the leaf's centre): halfway from the centre to the side's midpoint, a
// grid point two levels down.
const INTERIOR = [.5, .25, .25]
// Under the smoothness given, the interior points a piece tries next where
// INTERIOR's value is undefined (see patch()).
const INTERIOR_MORE = [[1 / 3, 1 / 3, 1 / 3], [.25, .5, .25], [.25, .25, .5]]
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
// Splits in one axis (see decide(), axes()). A child of a one-axis split
// is a w × h rectangle whose parent is 2w × h (or w × 2h): by the diagonal
// affine map (x, y) → (x/w, y/h), under which the quartics are invariant
// and the Hermite patches covariant, its constants are those of its
// normalized configuration, whatever its aspect (docs/proofs/aniso/). Its
// prediction certifies nothing (case B up to 33 τ, case A unbounded:
// docs/proofs/aniso/out_x.jsonl), so it is accepted on measurement only.
// With its own 24 lattice points (measured()), its residual and spokes:
// the least margins with the quartic part's sup ≤ τ over the 54 one-axis
// configurations are 2.784 without a finer vertex on its inner side, 5.27
// with one once every side's segment midpoints are read too
// (docs/proofs/aniso/m_x_R_SP_RA.jsonl).
const ONE_AXIS_MARGIN = 2.8
const ONE_AXIS_SPLIT_MARGIN = SPLIT_LOOK_MARGIN
// The cheap set (cheapMeasured()): the points of a one-axis child, in its
// frame (u across the split: 0 at the parent's side, 1 at the sibling's;
// v along it), mostly sampled already: its parent's 24-point lattice in it
// (11, read by the parent's axes(); its spokes and its outer side's
// midpoint among them), its other side midpoints (3), and 4 points by its
// sides across the split, which see the mode the others miss (u³v − uv³
// in kind; docs/proofs/aniso/pl_lib.py).
const CHEAP_POINTS = [[.5, .25], [.75, .25], [.25, .25], [.5, .375], [.5, .125], [0, .5], [.5, .75], [.75, .75], [.25, .75], [.5, .875], [.5, .625],
  [.5, 0], [.5, 1], [1, .5],
  [.125, .25], [.125, .75], [.875, .25], [.875, .75]]
// Its margin per configuration: the least M with the quartic part's sup ≤
// τ given the cheap set's errors ≤ τ/M, the residual and every side
// segment midpoint (EDGE_PEAK) ≤ τ (docs/proofs/aniso/cheap_margin.json,
// rounded up). A configuration: per side in the child's frame (v = 0, u =
// 1, v = 1, u = 0) its finer vertices (0: none, 1: the midpoint, 2: the
// quarters), up to the mirror v → 1 − v. Tabled: the 46 of the 54 at most
// 3.4; the other 8 (quartered sides across the split: 4.25 to 11.22), and
// any configuration not tabled, are measured on the 24 points instead.
const CHEAP_MARGINS = new Map(Object.entries({
  '0000': 2.53, '0001': 2.53, '0002': 2.53, '0010': 2.53, '0011': 2.53, '0012': 2.53, '0020': 2.53, '0021': 2.53, '0022': 2.53,
  '0100': 2.53, '0101': 3.35, '0102': 3.35, '0110': 2.53, '0111': 3.35, '0112': 3.35, '0120': 2.53, '0121': 3.35, '0122': 3.35,
  '0200': 2.53, '0201': 3.35, '0210': 2.53, '0211': 3.35, '0220': 2.53, '0221': 3.35,
  '1010': 1.68, '1011': 1.65, '1012': 2.59, '1020': 1.68, '1021': 1.65, '1022': 2.59,
  '1110': 1.65, '1111': 1.52, '1112': 2.48, '1120': 1.65, '1121': 2.38, '1122': 2.48,
  '1210': 2.59, '1211': 2.48, '1220': 2.59, '1221': 2.48,
  '2020': 2.79, '2021': 2.35, '2120': 2.35, '2121': 3.29, '2122': 3.29, '2221': 3.29,
}))
// The axis choice (axes()): a least-squares quartic q = Σ c_k u^(4−k) v^k
// fit to a failing leaf's errors at its 24 lattice points; with s_k the sup
// of monomial k's error on a plain fan (u⁴, u³v, u²v², uv³, v⁴, the leaf's
// own units; docs/proofs/aniso/mono_sup.py), its error is E = Σ s_k|c_k|,
// and a split in x takes c_k to c_k/2^(4−k), in y to c_k/2^k.
const MONO_SUP = [.0625, .00447, .00391, .00447, .0625]
// The pure terms must explain at least this share of the leaf's error (the
// fit's misfit at most half the largest error), or both axes are split (a
// feature, a singular point).
const AXIS_EXPLAINED = 1 / 2
// Halving an axis divides its pure term by CONVERGENCE; cells of least
// count at a given error have the two pure terms equal (w⁴·a = h⁴·b,
// Lagrange): a pure term is halved alone while it exceeds the others by
// √CONVERGENCE (the balance factor).
const AXIS_RATIO = Math.sqrt(CONVERGENCE)
// The cost model (cheapest()): field evaluations per child of a split in
// both axes and of a split in one, fit over whole builds of the stress set
// (docs/proofs/aniso/costs.md): a one-axis child's own checks are mostly
// cache hits, its cheap set about 6.5 new evaluations.
const COST_QUAD = 11.56, COST_ONE = 13.45
// The cost model's depth bound per axis (splits beyond: not considered).
const AXIS_DEPTH = 12

// Parent records: per patch its three corners, then 10 controls.
const STRIDE = 16
// A stored record's header: patch count, node, x, y, surplus, seen, local × 4, corner count, σ, plain fan (1) or none (0).
const RECORD = 13
// A record's plain fan: its 5 corners [x, y, f, ∂x, ∂y] (centre, then the
// cell's corners), its 4 patches' centre controls.
const PLAIN = 5 * 5 + 4
// A fan triangle's kind in the output, unclipped (else its piece count: 0 none).
const WHOLE = 255
// Storage (format v5, #storageCharge(), #pack()). A leaf whose charge with
// its vertices' gradients in Float32 would exceed this share of the
// tolerance has them stored fine (a Float32 pair each, as values always are).
const FINE_SHARE = 2 ** -6
// at()'s test that a point is in a stored piece (BezierTriangle.SELECT),
// and its looser fallback (where no piece holds the point; the extensions'
// fan triangles too).
const SELECT = BezierTriangle.SELECT, LOOSE = 1e-6
// A cubic's gradient control net: per degree-2 index α, the indices of its
// controls at α + e0, α + e1, α + e2 (BezierTriangle's order).
const GRAD_NET = [[0, 3, 4], [5, 1, 6], [7, 8, 2], [3, 5, 9], [4, 9, 7], [9, 6, 8]]
// Its edge controls: [control, from corner, to corner].
const EDGE_CONTROLS = [[3, 0, 1], [4, 0, 2], [5, 1, 0], [6, 1, 2], [7, 2, 0], [8, 2, 1]]
const U = 2 ** -53
// A cubic's controls over a triangle (BezierTriangle's order) by index
// (i, j, k), and its blossom at barycentric arguments u, v, w (de Casteljau
// with three arguments): its controls over another triangle are its blossom
// at that one's corners (i, j, k times each).
const CUBIC = [[3, 0, 0], [0, 3, 0], [0, 0, 3], [2, 1, 0], [2, 0, 1], [1, 2, 0], [0, 2, 1], [1, 0, 2], [0, 1, 2], [1, 1, 1]]
const QUADRATIC = [[2, 0, 0], [1, 1, 0], [1, 0, 1], [0, 2, 0], [0, 1, 1], [0, 0, 2]]
const net = rows => (i, j) => rows.findIndex(r => r[0] === i && r[1] === j)
const at3 = net(CUBIC), at2 = net(QUADRATIC)
const UP3 = QUADRATIC.map(([i, j]) => [at3(i + 1, j), at3(i, j + 1), at3(i, j)])
const UP2 = [[1, 0], [0, 1], [0, 0]].map(([i, j]) => [at2(i + 1, j), at2(i, j + 1), at2(i, j)])
const blossom = (b, u, v, w) => {
  const d2 = UP3.map(([p, q, r]) => u[0] * b[p] + u[1] * b[q] + u[2] * b[r])
  const d1 = UP2.map(([p, q, r]) => v[0] * d2[p] + v[1] * d2[q] + v[2] * d2[r])
  return w[0] * d1[0] + w[1] * d1[1] + w[2] * d1[2]
}
// The controls over triangle Q (barycentrics of its corners in b's triangle).
const reexpress = (b, Q) => CUBIC.map(([i, j, k]) => {
  const args = [...Array(i).fill(Q[0]), ...Array(j).fill(Q[1]), ...Array(k).fill(Q[2])]
  return blossom(b, args[0], args[1], args[2])
})
// x as stored: a Float32, or (fine) a Float32 pair (their sum, exact).
const stored = (x, fine) => { const hi = Math.fround(x); return fine ? hi + Math.fround(x - hi) : hi }
// Per-node flags: unresolved; to be written again; noise-limited (unresolved
// too); decided again once for a neighbour's noise (see build()).
const UNRESOLVED = 1, STALE = 2, NOISY = 4, AGAIN = 8
// A field's domain (see SurfaceBuilder): a leaf wholly outside it (no
// surface), wholly inside it (no clip; so are its children).
const OUTSIDE = 16, INSIDE = 32
// A leaf a supplied boundary curve crosses (clipped by the curves at the query).
const CURVE_LEAF = 64
// A leaf accepted on a certificate under the smoothness given (stats.certified).
const CERTIFIED = 128
// The supplied curves' allowance: this many resolution units, in every direction.
const CURVE_ALLOWANCE = 1 / 4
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
// A set of points (x, y) compared as their strings `${x},${y}` were (each
// coordinate by SameValueZero: −0 is 0, NaN is NaN), with no strings: a
// short list scanned (strings of numbers are kept by the engine's number
// string cache long enough to reach the old generation, as garbage).
class PointSet {
  xs = new Float64Array(64)
  ys = new Float64Array(64)
  size = 0
  clear() { this.size = 0; return this }
  has(x, y) {
    const xs = this.xs, ys = this.ys
    for (let i = 0; i < this.size; i++) {
      const a = xs[i], b = ys[i]
      if ((a === x || a !== a && x !== x) && (b === y || b !== b && y !== y)) return true
    }
    return false
  }
  add(x, y) {
    if (this.has(x, y)) return
    if (this.size === this.xs.length) {
      const xs = new Float64Array(2 * this.size), ys = new Float64Array(2 * this.size)
      xs.set(this.xs); ys.set(this.ys)
      this.xs = xs; this.ys = ys
    }
    this.xs[this.size] = x; this.ys[this.size++] = y
  }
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
 *
 * A field may also declare itself anisotropic (field.anisotropic === true):
 * its fifth derivatives along its fronts are small against those across
 * them (the class A_θ of docs/bezier-surface.md §5.7), which no sample can
 * check. Its failing leaves may then be split in one axis (see axes()),
 * into long cells the assumption covers; without it, in both axes always,
 * so a leaf's sides stay within the isotropic K5 assumption's reach.
 * Under a smoothness given per partial (smoothness.js), the bound itself
 * says so, hint or not: a leaf whose K is per partial may be split in one
 * axis, and every leaf that is not a square, or a one-axis split's child,
 * is certified at run time with each partial's own bound (§3.13). Under a
 * single K, splits are in both axes always.
 */
export class SurfaceBuilder {
  static START_DEPTH = START_DEPTH
  static FLOOR_DEPTH = FLOOR_DEPTH
  static INTERIOR = INTERIOR
  // Tests only: true or false overrides the field's anisotropic hint.
  static ANISOTROPIC = null
  // Tests only: false decides clipped leaves under the smoothness given as
  // without it (uncertified, as before).
  static CLIP_SMOOTH = true

  N = 2 ** (FLOOR_DEPTH + 3)
  // Per node its ruler (a metric field: only those not constant): 0 none
  // yet, 1 zero, else 2 + its offset in `tensors` (a count, then the
  // tensors); a split node's is dropped, its block reused by a ruler of as
  // many tensors (tensorsFree[n]).
  rulerAt = growable(Uint8Array, 2 ** 28)
  // (2: the value its metric is taken at, in rulerValue: the tensors are
  // taken again from it, the same doubles, where it is asked for again.)
  rulerValue = growable(Float64Array, 2 ** 28)
  // Split nodes with leaf children: their records (see #record()), in
  // `records` (per node its offset + 1, 0 none; compacted once a quarter of it
  // is dropped records), their chords where they have any.
  recordAt = growable(Uint32Array, 2 ** 28)
  // (One buffer, words of 8 bytes; viewed as doubles, int32s and uint16s.)
  records = growable(Float64Array, 2 ** 31)
  recordInts = new Int32Array(this.records.buffer)
  recordShorts = new Uint16Array(this.records.buffer)
  recordsLength = 0
  // Records made so far (a record's time: see FieldSampler.steady()).
  recordClock = 0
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
  // Scratch point sets (see PointSet): checked()'s two, residual()'s.
  pointSets = [new PointSet(), new PointSet(), new PointSet()]
  // (fitBound()'s known values, reused.)
  fitValues = new Float64Array(FIT_POINTS.length)
  // #fitTail()'s value per K·L⁵, per leaf layout (#layoutKey()) and weights.
  tails = new Map()
  // A piece's data functionals' Sard bounds per its layout in the leaf
  // (#pieceEps()) and weights (#clipData()).
  pieceEps = new Map()
  // #cornerFunctionals() per vertex slot (its data fixed but by steady()).
  cornerFs = new Map()
  // #rowSard() per piece layout (#pieceEps()) and point in the leaf.
  rowEps = new Map()
  // #ownBox() per layout.
  boxes = new Map()
  // #surelyFails()'s share per K·L⁵, per layout, sides and weights.
  owns = new Map()
  // The output pool: a record per kept leaf (see #output()), Float64: the
  // data as certified, rounded only when packed.
  pool = growable(Float64Array, 2 ** 31)
  poolLength = 0
  // The stored values' offset (#storageCharge(): set at the first leaf with
  // data), and per vertex slot whether its data is stored fine.
  offset = null
  fineSlots = growable(Uint8Array, 2 ** 28)

  /**
   * @param field at(point) → number | null (may throw), extent, periodicX,
   *   visibility (kept); optionally domainParts(point) and unclipped(point),
   *   and anisotropic (see above)
   * @param options.tolerance, options.resolution, options.metric see above
   * @param options.smoothness K, [K50, K41, K32, K23, K14, K05] (per
   *   partial), or box → either | null (smoothness.js); default
   *   field.smoothness
   */
  constructor(field, {tolerance, resolution, metric = null, smoothness = null}) {
    metric ??= ResolutionMetric.plain(field.extent)
    Object.assign(this, {field, tolerance, resolution, metric})
    // The tolerance; this.tolerance is a leaf's own while it is decided
    // (less its remainder, where the smoothness is given).
    this.tau = tolerance
    this.startDepth = START_DEPTH
    // The field's smoothness, given (smoothness.js): the option, else the
    // field's own. With it, every leaf where it is known (and no cut
    // crosses) is accepted on a certificate with no remainder assumption.
    // Splits are in both axes where K is a single bound (a one-axis leaf's
    // remainder follows its longer side: it cannot pay, docs/bezier-
    // surface.md §3.13); where it is per partial, a leaf may be split in
    // one axis (#oneAxis()), hint or not.
    smoothness ??= field.smoothness ?? null
    if (smoothness !== null) this.smooth = new Smoothness(smoothness, field.extent, this.N, !!field.periodicX)
    this.anisotropic = this.smooth ? SurfaceBuilder.ANISOTROPIC !== false : SurfaceBuilder.ANISOTROPIC ?? field.anisotropic === true
    if (typeof field.domainParts === 'function') {
      if (typeof field.unclipped !== 'function') throw Error('SurfaceBuilder: a field with domainParts() needs unclipped()')
      this.domainParts = p => field.domainParts(p)
      this.domainCache = new Map()
    }
    this.extent = field.extent.slice()
    this.periodicX = !!field.periodicX
    this.stats = {evaluations: 0, byKind: {vertex: 0, gradient: 0, interior: 0, boundary: 0, jump: 0, noise: 0, sliver: 0}, noise: 0, stepRatio: 0, noiseLimited: false, vertices: 0, cuts: 0, jumps: 0, unresolved: 0, rough: 0, maxDepth: 0, passes: 0, vetoed: 0, vetoEvaluations: 0, noiseProbes: 0, noisy: 0, noisyRing: 0, noisyArea: 0, clipChecked: 0, clipFailed: 0, clipBlind: 0, sliverLeaves: 0, sliverSamples: 0, clipNoisy: 0, splits: [0, 0, 0, 0], axisFits: 0, aspect: 1, leaves: 0}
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
    if (this.smooth) {
      this.startDepth = this.stats.startDepth = this.smooth.startDepth(tolerance, START_DEPTH)
      this.sampler.smoothNear = (x, y, reach) => this.smooth.near(x, y, reach)
      this.stats.fitted = 0
      // Clipped leaves certified too (clippedBound() with kc): their cut points
      // take stencils exact on quartics where K is known around them.
      this.clipSmooth = SurfaceBuilder.CLIP_SMOOTH
      Object.assign(this.stats, {certified: 0, accepted: 0, clipCertified: 0, clipUncertified: 0, clipInexact: 0, clipUnknown: 0})
      if (this.clipSmooth) {
        this.cutter.exact = (p, size) => this.smooth.near(p[0], p[1], size / 4)
        Object.assign(this.stats, {exactCuts: 0, exactCutsForward: 0})
      }
    }
    // The domain's boundary curves the field supplies (field.boundary()):
    // sampled once, before any leaf is decided (boundary_curves.js).
    if (typeof field.boundary === 'function') this.#supplyCurves(field)
  }

  #supplyCurves(field) {
    let list = null
    try { list = field.boundary() } catch { list = null }
    if (!Array.isArray(list) || !list.length) return
    const e = this.extent, N = this.N, W = e[2] - e[0], H = e[3] - e[1]
    const curves = new BoundaryCurves(this.sampler, (x, y) => this.#allowance(x, y))
    curves.supply(list, p => [(p[0] - e[0]) / W * N, (p[1] - e[1]) / H * N], Math.max(N / W, N / H))
    this.stats.curves = curves.stats
    if (!curves.components.length) return
    this.curves = this.cutter.curves = curves
    Object.assign(this.stats, {curveLeaves: 0, curveLeavesUncertified: 0, curveExtensions: 0, curveCoverageFails: 0, curveInteriorFails: 0, curveJumpLeaves: 0, curveCuts: 0, curveCutsForward: 0})
  }

  // The allowance of a supplied curve's chords at grid point (x, y): a
  // quarter unit in every direction of the metric there (no field value is
  // known on the curve: the metric at an infinite one, the finest), at least
  // one grid unit.
  #allowance(x, y) {
    if (this.plain) return this.plain.minSpan(CURVE_ALLOWANCE)
    const N = this.N, e = this.extent, sx = (e[2] - e[0]) / N, sy = (e[3] - e[1]) / N, k = 1 / (this.resolution * this.resolution)
    let M
    try { M = this.metric([e[0] + x * sx, e[1] + y * sy], Infinity) } catch { M = null }
    if (!M || !M.every(finite)) return 1
    return new Ruler([1, M[0] * sx * sx * k, M[1] * sx * sy * k, M[2] * sy * sy * k], 0).minSpan(CURVE_ALLOWANCE)
  }

  // Per fan triangle a supplied curve crosses, the part of the domain its
  // pieces do not cover. Beyond a boundary chord (the piece with two corners
  // off the triangle T) that is within the slab T ∩ {0 ≤ s ≤ d}, s the
  // distance beyond the chord's line and d the furthest of: the curves'
  // points in T (their vertices and crossings of T's sides) and T's corners
  // at() takes as inside (insideAt(): the region at() keeps is a polygon with
  // those vertices, so d bounds it). The chord piece's polynomial covers the
  // slab (its triangles, `ext`). A triangle with no pieces that the curves
  // enter deeper than half a unit fails the leaf (`fail`).
  #extensions(own, segs, ruler, x, y, w, h) {
    const ext = []
    let fail = false, k = 0
    const lens = Math.min(ruler.span(1, 0, 1 / 2), ruler.span(0, 1, 1 / 2))
    for (const {T, pieces} of own.triangles) {
      const first = k
      k += pieces.length
      const pts = []
      for (const sg of segs) clipTriangle(sg, T, pts)
      if (!pts.length) continue
      if (!pieces.length) {
        let depth = 0
        for (const p of pts) depth = Math.max(depth, Math.min(...[0, 1, 2].map(i => lineDist(p, T[i], T[(i + 1) % 3]))))
        if (depth > lens) fail = true
        continue
      }
      let chord = -1, cuts = null
      pieces.forEach((pc, i) => { const off = pc.P.filter(p => !T.includes(p)); if (off.length === 2) chord = i, cuts = off })
      if (chord < 0) continue
      const inside = T.find(p => pieces.some(pc => pc.P.includes(p)))
      const [c1, c2] = cuts, dx = c2[0] - c1[0], dy = c2[1] - c1[1], l = Math.hypot(dx, dy)
      if (!(l > 0)) continue
      let nx = -dy / l, ny = dx / l
      if (nx * (inside[0] - c1[0]) + ny * (inside[1] - c1[1]) > 0) nx = -nx, ny = -ny
      let d = 0
      for (const p of pts) d = Math.max(d, (p[0] - c1[0]) * nx + (p[1] - c1[1]) * ny)
      for (const v of T) if (!pieces.some(pc => pc.P.includes(v)) && this.curves.insideAt(segs, x, y, x + w, y + h, v[0], v[1])) d = Math.max(d, (v[0] - c1[0]) * nx + (v[1] - c1[1]) * ny)
      if (!(d > 1e-9 * l)) continue
      let poly = T.map(p => [p[0], p[1]])
      poly = clipHalf(poly, p => (p[0] - c1[0]) * nx + (p[1] - c1[1]) * ny)
      poly = clipHalf(poly, p => d - ((p[0] - c1[0]) * nx + (p[1] - c1[1]) * ny))
      const tris = []
      for (let i = 1; i + 1 < poly.length; i++) tris.push([poly[0], poly[i], poly[i + 1]])
      if (tris.length) ext.push({k: first + chord, tris})
    }
    return {fail, ext}
  }

  // --- The surface over a leaf -------------------------------------------

  // A leaf's conforming triangles [centre, p, q] (grid points).
  fan(x, y, w, h) {
    const c = [x + w / 2, y + h / 2], out = []
    for (let side = 0; side < 4; side++) {
      const edge = this.mesh.gridEdgePoints(x, y, w, h, side)
      for (let j = 0; j < edge.length - 1; j++) out.push([c, edge[j], edge[j + 1]])
    }
    return out
  }

  // A piece's control points, its centre through the field at INTERIOR,
  // unless (next to a jump of size J) that point is across the jump: off
  // the edges' surface by half the jump (then not one of its data points).
  // Under the smoothness given (clipSmooth), a clipped piece whose interior
  // point is undefined (beyond a concave boundary), K known on it, takes the first defined of
  // INTERIOR_MORE instead (any interior point keeps it exact on cubics, as
  // its certificate needs: clippedBound()); l: the point's barycentrics.
  patch({P, D, J}) {
    // (A plain array: a typed one would allocate a buffer per patch, freed
    // only when collected.)
    const c = BezierTriangle.controls(P, D, Array(10).fill(0))
    let l = INTERIOR, [l0, l1, l2] = l
    let f = this.sampler.value(l0 * P[0][0] + l1 * P[1][0] + l2 * P[2][0], l0 * P[0][1] + l1 * P[1][1] + l2 * P[2][1], 'interior')
    if (!finite(f) && this.clipSmooth && !(J > 0) && P.some(p => !Number.isInteger(p[0]) || !Number.isInteger(p[1])) && this.#knownOn(P)) for (const m of INTERIOR_MORE) {
      const g = this.sampler.value(m[0] * P[0][0] + m[1] * P[1][0] + m[2] * P[2][0], m[0] * P[0][1] + m[1] * P[1][1] + m[2] * P[2][1], 'interior')
      if (finite(g)) { f = g, l = m, [l0, l1, l2] = m; break }
    }
    const across = J > 0 && Math.abs(f - BezierTriangle.evaluate(c, l0, l1, l2)) > J / 2
    if (finite(f) && !across) BezierTriangle.through(c, l0, l1, l2, f)
    return {c, f: across ? NaN : f, l}
  }

  // Whether K is known on triangle P's bounding box.
  #knownOn(P) {
    const xs = P.map(p => p[0]), ys = P.map(p => p[1])
    return this.smooth.bound(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)) !== null
  }

  // A leaf's surface: patches [{P, c}], its data points [x, y, f] (per
  // piece: its interior point, then its vertices), its boundary as chords
  // (ruler: the leaf's; guide: chords the boundary is near, the parent's)
  // and its fan's triangles [{T, D, pieces}] (the patches are their pieces'
  // in order).
  surface(x, y, w, h, ruler, guide = null) {
    const patches = [], points = [], chords = [], triangles = [], sampler = this.sampler, size = Math.min(w, h)
    // (A corner's data as a reference: its vertex slot's own (≥ 0), a cut
    // point's in the cutter's cutData (−2 − its offset), else -1.)
    const vd = sampler.vd, cd = this.cutter.cutData, slotOf = d => d.buffer === vd.buffer ? d.byteOffset / 24 : d.buffer === cd.buffer ? -2 - d.byteOffset / 8 : -1
    for (const T of this.fan(x, y, w, h)) {
      const D = T.map(p => sampler.vertex(p[0], p[1], w, h, this.cutter.noiseStep(size, sampler.local)))
      const clipped = this.cutter.clip(T, D, size, ruler, guide)
      triangles.push({T, D, pieces: clipped.pieces})
      chords.push(...clipped.chords)
      for (const piece of clipped.pieces) {
        const {c, f, l} = this.patch(piece), [l0, l1, l2] = l, P = piece.P, D = piece.D
        const q = [l0 * P[0][0] + l1 * P[1][0] + l2 * P[2][0], l0 * P[0][1] + l1 * P[1][1] + l2 * P[2][1]]
        // (Its corners' data as the controls were made from: a record keeps
        // these, not the controls.)
        patches.push({P, c, data: [D[0][0], D[0][1], D[0][2], D[1][0], D[1][1], D[1][2], D[2][0], D[2][1], D[2][2]], slots: [slotOf(D[0]), slotOf(D[1]), slotOf(D[2])], l})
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
  ruler(node, x, y, w, h) {
    if (this.plain) return this.plain
    const at = this.rulerAt[node]
    if (at === 1) return this.zero
    const metric = this.metric, sampler = this.sampler
    if (at === 2) return this.#tensors(this.rulerValue[node], x, y, w, h)
    let top = -Infinity, bottom = Infinity
    const visit = v => { if (v > top) top = v; if (v < bottom) bottom = v }
    visit(sampler.value(x + w / 2, y + h / 2, 'vertex'))
    for (let side = 0; side < 4; side++) for (const [qx, qy] of this.mesh.gridEdgePoints(x, y, w, h, side)) visit(sampler.value(qx, qy, 'vertex'))
    if (top === -Infinity) return this.zero
    const tol = this.tolerance, levels = metric.levels
    let value = top + tol
    if (levels && (bottom - tol > levels[1] || top + tol < levels[0])) {
      this.rulerAt[node] = 1
      return this.zero
    }
    if (levels) value = Math.min(value, levels[1])
    this.rulerAt[node] = 2
    this.rulerValue[node] = value
    return this.#tensors(value, x, y, w, h)
  }

  // A ruler from the metric at the leaf's centre and corners, taken at `value`.
  #tensors(value, x, y, w, h) {
    const metric = this.metric, N = this.N, e = this.extent, sx = (e[2] - e[0]) / N, sy = (e[3] - e[1]) / N, k = 1 / (this.resolution * this.resolution)
    const q = []
    let n = 0
    for (const [qx, qy] of [[x + w / 2, y + h / 2], [x, y], [x + w, y], [x, y + h], [x + w, y + h]]) {
      let M
      try { M = metric([e[0] + qx * sx, e[1] + qy * sy], value) } catch { M = null }
      if (!M || !M.every(finite)) { n = 1; q[0] = Infinity; q[1] = 0; q[2] = Infinity; break }
      if (!(M[0] || M[1] || M[2])) continue
      q[3 * n] = M[0] * sx * sx * k
      q[1 + 3 * n] = M[1] * sx * sy * k
      q[2 + 3 * n] = M[2] * sy * sy * k
      n++
    }
    const t = [n]
    for (let i = 0; i < 3 * n; i++) t.push(q[i])
    return new Ruler(t, 0)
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
  // patches, its chords, whether it has a surplus (no: no history), its
  // largest error in each quadrant (what seen() reads), its rate, its local
  // noise σ (if measured: its children's forward differences' σ), its plain
  // fan. Its m distinct corners are kept as references where they can be:
  // a grid point whose data is its vertex slot's (as it was when the record
  // was made: FieldSampler.steady() logs what it changes later), a cut point
  // whose data is the cutter's (cutData: never changed), else explicitly
  // [x, y, f, ∂x, ∂y]; per patch its corners' indices and centre control:
  // the other controls are made again from the corners as they were made
  // (BezierTriangle.controls(), the same doubles). Its chords: their ends
  // (and a jump's sides' data) as corners where they are, else explicit.
  //
  // Layout (in 8-byte words from o): ints [n, node, m, flags (1: surplus,
  // 2: plain), extra (doubles), length (words), time, k (chords)]; doubles
  // [seen, local × 4, σ]; ints [x, y, w, h]; doubles: centre controls (n,
  // then 4 of the plain fan's), extra doubles (cut points' [x, y], explicit
  // corners, explicit chords); ints: per corner [ref, a, b] (a slot: ref ≥
  // 0, a, b its x, y; else ref −1 − its extra offset, a the cutData offset
  // and b 1 for a cut point's [x, y], b 0 for an explicit corner), the plain
  // fan's 5 corners' ref (a slot, else −1 − an explicit corner's extra
  // offset), per chord its kind (0: boundary, 1: jump, as corners: p, q,
  // inside and, for a jump, each mark's near and far corner; 2, 3: the same
  // explicit, at an extra offset: 7 or 23 doubles); uint16: per patch its 3
  // corner indices.
  #record(node, own, errors, surplus, seen, noise, x, y, w, h, plain, axes = 3) {
    if (this.recordsDropped > this.recordsLength / 4 && this.recordsLength > 1 << 16) this.#compactRecords()
    const n = own.patches.length, corners = [], index = [], vd = this.sampler.vd, cd = this.cutter.cutData
    const same = (P, f, dx, dy, ref) => ref >= 0 ? Number.isInteger(P[0]) && Number.isInteger(P[1]) && Math.abs(P[0]) < 2 ** 30 && Math.abs(P[1]) < 2 ** 30 &&
      Object.is(vd[3 * ref], f) && Object.is(vd[3 * ref + 1], dx) && Object.is(vd[3 * ref + 2], dy)
      : ref <= -2 && Object.is(cd[-2 - ref], f) && Object.is(cd[-1 - ref], dx) && Object.is(cd[-ref], dy)
    // Corners [x, y, f, ∂x, ∂y, ref (slot ≥ 0, cut ≤ −2, −1 explicit), extra offset].
    let extra = 0
    for (const {P, data, slots} of own.patches) for (let k = 0; k < 3; k++) {
      const point = [P[k][0], P[k][1], data[3 * k], data[3 * k + 1], data[3 * k + 2]]
      let j = 0
      while (j < corners.length && !point.every((v, i) => Object.is(v, corners[j][i]))) j++
      if (j === corners.length) {
        const ref = same(P[k], point[2], point[3], point[4], slots[k]) ? slots[k] : -1
        point.push(ref, ref >= 0 ? -1 : extra)
        if (ref < 0) extra += ref === -1 ? 5 : 2
        corners.push(point)
      }
      index.push(j)
    }
    if (corners.length > 65535) throw Error('SurfaceBuilder: too many corners in a record')
    const m = corners.length
    let plainRefs = null
    if (plain) plainRefs = plain.corners.map(([px, py, f, dx, dy], k) => {
      if (plain.slots[k] >= 0 && same([px, py], f, dx, dy, plain.slots[k])) return plain.slots[k]
      const r = -1 - extra
      extra += 5
      return r
    })
    // Chords: each as corners (by position; a jump's marks by position and data), else explicit.
    const at = (p, d) => corners.findIndex(c => Object.is(c[0], p[0]) && Object.is(c[1], p[1]) && (!d || Object.is(c[2], d[0]) && Object.is(c[3], d[1]) && Object.is(c[4], d[2])))
    const chordInts = []
    for (const c of own.chords) {
      const ends = [at(c.p), at(c.q), at(c.inside)]
      if (c.jump) for (const {p, d: [near, far]} of c.jump) ends.push(at(p, near), at(p, far))
      if (ends.every(i => i >= 0)) chordInts.push(c.jump ? 1 : 0, ...ends)
      else { chordInts.push(c.jump ? 3 : 2, extra); extra += c.jump ? 23 : 7 }
    }
    const k = own.chords.length
    const doubles = 6 + n + (plain ? 4 : 0) + extra, ints = 4 + 3 * m + (plain ? 5 : 0) + chordInts.length
    const length = 4 + doubles + Math.ceil(ints / 2) + Math.ceil(3 * n / 4)
    const o = this.recordsLength
    this.recordsLength += length
    ensure(this.records, this.recordsLength)
    const r = this.records, I = this.recordInts, U = this.recordShorts
    I[2 * o] = n; I[2 * o + 1] = node; I[2 * o + 2] = m; I[2 * o + 3] = (surplus === Infinity ? 1 : 0) | (plain ? 2 : 0); I[2 * o + 4] = extra; I[2 * o + 5] = length
    I[2 * o + 6] = this.recordClock; I[2 * o + 7] = k
    const d = o + 4
    r[d] = seen; r[d + 5] = noise
    own.patches.forEach(({c}, i) => { r[d + 6 + i] = c[9] })
    if (plain) for (let i = 0; i < 4; i++) r[d + 6 + n + i] = plain.c[i]
    const ex = d + 6 + n + (plain ? 4 : 0)
    let ip = 2 * (d + doubles)
    I[ip] = x; I[ip + 1] = y; I[ip + 2] = w; I[ip + 3] = h
    ip += 4
    for (const point of corners) {
      const ref = point[5], e = point[6]
      if (ref >= 0) { I[ip] = ref; I[ip + 1] = point[0]; I[ip + 2] = point[1] }
      else if (ref <= -2) { I[ip] = -1 - e; I[ip + 1] = -2 - ref; I[ip + 2] = 1; r[ex + e] = point[0]; r[ex + e + 1] = point[1] }
      else { I[ip] = -1 - e; I[ip + 1] = 0; I[ip + 2] = 0; for (let i = 0; i < 5; i++) r[ex + e + i] = point[i] }
      ip += 3
    }
    if (plain) plainRefs.forEach((ref, j) => {
      I[ip++] = ref
      if (ref < 0) for (let i = 0; i < 5; i++) r[ex - 1 - ref + i] = plain.corners[j][i]
    })
    let ci = 0
    for (const c of own.chords) {
      const kind = chordInts[ci]
      if (kind >= 2) {
        let a = ex + chordInts[ci + 1]
        r[a] = c.p[0]; r[a + 1] = c.p[1]; r[a + 2] = c.q[0]; r[a + 3] = c.q[1]; r[a + 4] = c.inside[0]; r[a + 5] = c.inside[1]; r[a + 6] = 0
        a += 7
        if (c.jump) for (const {p: mp, d: [near, far]} of c.jump) {
          r[a] = mp[0]; r[a + 1] = mp[1]; r[a + 2] = near[0]; r[a + 3] = near[1]; r[a + 4] = near[2]; r[a + 5] = far[0]; r[a + 6] = far[1]; r[a + 7] = far[2]
          a += 8
        }
      }
      const count = kind >= 2 ? 2 : kind === 1 ? 8 : 4
      for (let i = 0; i < count; i++) I[ip++] = chordInts[ci + i]
      ci += count
    }
    const us = 4 * (o + 4 + doubles + Math.ceil(ints / 2))
    for (let i = 0; i < 3 * n; i++) U[us + i] = index[i]
    let q = 0
    for (const [, qx, qy, qw, qh] of KdMesh.kids(axes, x, y, w, h)) {
      let er = 0
      for (const [ex2, ey, error] of errors) if (ex2 >= qx && ex2 <= qx + qw && ey >= qy && ey <= qy + qh && error > er) er = error
      r[d + 1 + q++] = er
    }
    this.recordAt[node] = o + 1
    this.sampler.clock = ++this.recordClock
  }

  // A node's record as {x, y, patches, chords, surplus, local, seen, noise,
  // plain, l}, or undefined; its patches (and its plain fan's, else plain
  // null) unpacked into buffers the next call reuses.
  #recordOf(node) {
    const o = node >= 0 ? this.recordAt[node] - 1 : -1
    if (o < 0) return undefined
    const r = this.records, I = this.recordInts, U = this.recordShorts, sampler = this.sampler, cd = this.cutter.cutData
    const n = I[2 * o], m = I[2 * o + 2], flags = I[2 * o + 3], extra = I[2 * o + 4], length = I[2 * o + 5], time = I[2 * o + 6], k = I[2 * o + 7], plainOn = flags & 2
    const d = o + 4, ex = d + 6 + n + (plainOn ? 4 : 0), doubles = 6 + n + (plainOn ? 4 : 0) + extra
    let ip = 2 * (d + doubles)
    const x = I[ip], y = I[ip + 1], w = I[ip + 2], h = I[ip + 3]
    ip += 4
    const cornerAt = ip
    // Corner j's position into P[k] and data into D[k].
    const corner = (j, Pk, Dk) => {
      const a = cornerAt + 3 * j, ref = I[a]
      if (ref >= 0) { Pk[0] = I[a + 1]; Pk[1] = I[a + 2]; sampler.dataAt(ref, time, Dk); return }
      const e = ex - 1 - ref
      Pk[0] = r[e]; Pk[1] = r[e + 1]
      if (I[a + 2]) { const c = I[a + 1]; Dk[0] = cd[c]; Dk[1] = cd[c + 1]; Dk[2] = cd[c + 2] }
      else { Dk[0] = r[e + 2]; Dk[1] = r[e + 3]; Dk[2] = r[e + 4] }
    }
    const p = this.recordPatches, P = [[0, 0], [0, 0], [0, 0]], D = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]
    const us = 4 * (o + 4 + doubles + Math.ceil((4 + 3 * m + (plainOn ? 5 : 0) + this.#chordInts(I, cornerAt + 3 * m + (plainOn ? 5 : 0), k)) / 2))
    ensure(p, STRIDE * n)
    for (let i = 0; i < n; i++) {
      const c = p.subarray(STRIDE * i + 6, STRIDE * i + 16)
      for (let kk = 0; kk < 3; kk++) {
        corner(U[us + 3 * i + kk], P[kk], D[kk])
        p[STRIDE * i + 2 * kk] = P[kk][0]
        p[STRIDE * i + 2 * kk + 1] = P[kk][1]
      }
      BezierTriangle.controls(P, D, c)
      c[9] = r[d + 6 + i]
    }
    ip = cornerAt + 3 * m
    let plain = null
    if (plainOn) {
      const q = this.recordPlain, pts = [[x + w / 2, y + h / 2], [x, y], [x + w, y], [x + w, y + h], [x, y + h]], pp = ip
      for (let i = 0; i < 4; i++) {
        const c = q.subarray(STRIDE * i + 6, STRIDE * i + 16)
        for (const [kk, j] of [[0, 0], [1, 1 + i], [2, 1 + (i + 1) % 4]]) {
          const ref = I[pp + j]
          if (ref >= 0) { P[kk][0] = pts[j][0]; P[kk][1] = pts[j][1]; sampler.dataAt(ref, time, D[kk]) }
          else { const e = ex - 1 - ref; P[kk][0] = r[e]; P[kk][1] = r[e + 1]; D[kk][0] = r[e + 2]; D[kk][1] = r[e + 3]; D[kk][2] = r[e + 4] }
          q[STRIDE * i + 2 * kk] = P[kk][0]
          q[STRIDE * i + 2 * kk + 1] = P[kk][1]
        }
        BezierTriangle.controls(P, D, c)
        c[9] = r[d + 6 + n + i]
      }
      plain = {patches: q, l: [0, 0, 0]}
      ip += 5
    }
    const chords = []
    for (let i = 0; i < k; i++) {
      const kind = I[ip]
      if (kind >= 2) {
        let a = ex + I[ip + 1]
        const c = {p: [r[a], r[a + 1]], q: [r[a + 2], r[a + 3]], inside: [r[a + 4], r[a + 5]], jump: null}
        a += 7
        if (kind === 3) {
          c.jump = []
          for (let j = 0; j < 2; j++, a += 8) c.jump.push({p: [r[a], r[a + 1]], d: [[r[a + 2], r[a + 3], r[a + 4]], [r[a + 5], r[a + 6], r[a + 7]]]})
        }
        chords.push(c)
        ip += 2
        continue
      }
      const pos = j => { const Pk = [0, 0]; corner(j, Pk, [0, 0, 0]); return Pk }
      const c = {p: pos(I[ip + 1]), q: pos(I[ip + 2]), inside: pos(I[ip + 3]), jump: null}
      if (kind === 1) {
        c.jump = []
        for (let j = 0; j < 2; j++) {
          const pk = [0, 0], near = [0, 0, 0], far = [0, 0, 0]
          corner(I[ip + 4 + 2 * j], pk, near)
          corner(I[ip + 5 + 2 * j], [0, 0], far)
          c.jump.push({p: pk, d: [near, far]})
        }
      }
      chords.push(c)
      ip += kind === 1 ? 8 : 4
    }
    return {x, y, patches: p.subarray(0, STRIDE * n), chords, surplus: flags & 1 ? Infinity : 0, local: r.subarray(d + 1, d + 5), seen: r[d], noise: r[d + 5], plain, l: [0, 0, 0]}
  }

  // A node's record's patch corners as references (per patch 3, as
  // surface()'s slots: a vertex slot ≥ 0, a cut point's data −2 − its offset
  // in cutData, −1 explicit data), in #recordOf()'s order.
  #recordRefs(node) {
    const o = this.recordAt[node] - 1, I = this.recordInts, U = this.recordShorts
    const n = I[2 * o], m = I[2 * o + 2], flags = I[2 * o + 3], extra = I[2 * o + 4], k = I[2 * o + 7], plainOn = flags & 2
    const doubles = 6 + n + (plainOn ? 4 : 0) + extra, cornerAt = 2 * (o + 4 + doubles) + 4
    const us = 4 * (o + 4 + doubles + Math.ceil((4 + 3 * m + (plainOn ? 5 : 0) + this.#chordInts(I, cornerAt + 3 * m + (plainOn ? 5 : 0), k)) / 2))
    const out = new Int32Array(3 * n)
    for (let i = 0; i < 3 * n; i++) {
      const a = cornerAt + 3 * U[us + i], ref = I[a]
      out[i] = ref >= 0 ? ref : I[a + 2] ? -2 - I[a + 1] : -1
    }
    return out
  }

  // --- Clipped leaves under the smoothness given (clippedBound(), kc) ---------

  // A corner's data [f, ∂x, ∂y] at p (its reference ref, as #recordRefs())
  // as functionals of f: per item its nodes {x, y, w} (grid units; the value
  // Σ w·f(x, y)), or null where an item is not exact on quartics (a forward
  // difference, a copy, data steady() changed, explicit data).
  #cornerFunctionals(p, ref) {
    const sampler = this.sampler, axes = []
    if (ref >= 0) {
      if (sampler.steadyLog.has(ref)) return null
      const kept = this.cornerFs.get(ref)
      if (kept !== undefined && kept.x === p[0] && kept.y === p[1]) return kept.fs
    }
    const fs = this.#cornerFunctionalsOf(p, ref, axes)
    if (ref >= 0) {
      if (this.cornerFs.size >= 1 << 17) this.cornerFs.clear()
      this.cornerFs.set(ref, {x: p[0], y: p[1], fs})
    }
    return fs
  }

  #cornerFunctionalsOf(p, ref, axes) {
    const sampler = this.sampler
    if (ref >= 0) {
      for (const axis of [1, 2]) {
        const s = sampler.stencil(ref, axis)
        if (!s) return null
        axes.push(s)
      }
    } else if (ref <= -2) {
      const used = this.cutter.stencilsAt(-2 - ref)
      if (!used) return null
      for (let i = 0; i < 2; i++) axes.push({...FieldSampler.stencilShape(used[2 * i]), s: used[2 * i + 1]})
    } else return null
    const out = [{x: [p[0]], y: [p[1]], w: [1]}]
    axes.forEach(({t, w, s}, i) => out.push({x: t.map(k => p[0] + (i ? 0 : k * s)), y: t.map(k => p[1] + (i ? k * s : 0)), w: w.map(c => c / s)}))
    return out
  }

  // A piece over triangle P (its corners' references refs, its interior
  // value exact or not): its 10 data functionals (the corners' [f, ∂x, ∂y],
  // then the interior value), each piece's cardinal patches (controls of the
  // patch of data e_j: the patch is Σ_j d_j·card_j) and each functional's
  // Sard bound (leaf units, see #sard()); null where not all are exact.
  // (corners: the corners' functionals so far, by point and reference;
  // shared, so is each one's Sard bound.)
  #pieceFunctionals(P, refs, interior, corners, l = INTERIOR) {
    if (!interior) return null
    const fs = []
    for (let i = 0; i < 3; i++) {
      // (A vertex slot's are kept with it: #cornerFunctionals().)
      const key = refs[i] >= 0 ? null : P[i][0] + ',' + P[i][1] + ',' + refs[i]
      let c = key === null ? this.#cornerFunctionals(P[i], refs[i]) : corners.get(key)
      if (c === undefined) corners.set(key, c = this.#cornerFunctionals(P[i], refs[i]))
      if (!c) return null
      fs.push(...c)
    }
    const [l0, l1, l2] = l
    fs.push({x: [l0 * P[0][0] + l1 * P[1][0] + l2 * P[2][0]], y: [l0 * P[0][1] + l1 * P[1][1] + l2 * P[2][1]], w: [1]})
    return {P, fs, card: SurfaceBuilder.#cards(P, l), eps: null, key: null}
  }

  // A triangle's cardinal patches through its interior point l: they read
  // its corners' differences alone (controls(), through()), so are kept by
  // them, exactly.
  static #cards(P, l) {
    const key = (P[1][0] - P[0][0]) + ',' + (P[1][1] - P[0][1]) + ',' + (P[2][0] - P[0][0]) + ',' + (P[2][1] - P[0][1]) + ',' + (P[2][0] - P[1][0]) + ',' + (P[2][1] - P[1][1]) + ',' + l.join(',')
    let card = CARDS.get(key)
    if (card) return card
    const [l0, l1, l2] = l, D = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]
    card = []
    for (let j = 0; j < 10; j++) {
      for (let i = 0; i < 9; i++) D[i / 3 | 0][i % 3] = i === j ? 1 : 0
      card.push(BezierTriangle.through(BezierTriangle.controls(P, D), l0, l1, l2, j === 9 ? 1 : 0))
    }
    if (CARDS.size >= 4096) CARDS.clear()
    CARDS.set(key, card)
    return card
  }

  // Sard's bound for nodes (grid units) about (cx, cy), lengths in units of
  // L (the leaf's longer side, in coordinates): |Σ w·R| ≤ K·L⁵·this.
  #sard(xs, ys, ws, cx, cy, L, kappa = null) {
    const sx = this.smooth.sx / L, sy = this.smooth.sy / L
    return sardBound(xs.map(X => (X - cx) * sx), ys.map(Y => (Y - cy) * sy), ws, ws.length, kappa)
  }

  // The clipped leaf's data functionals and remainder (r = K·L⁵), or null
  // (no certificate): its own pieces' (all exact on quartics, else null)
  // and its parent's (per piece, null where not exact: rows through it are
  // dropped). K is over the box of every node the functionals take and the
  // leaf (Sard's kernels, x then y or y then x from the centre, stay in
  // it); unknown there, over the leaf's own alone (no parent rows); unknown
  // there too, null.
  #clipData(own, parent, parentNode, x, y, w, h) {
    const cx = x + w / 2, cy = y + h / 2, L = Math.max(w * this.smooth.sx, h * this.smooth.sy)
    const corners = new Map(), mine = own.patches.map(({P, slots, l}, i) => this.#pieceFunctionals(P, slots, finite(own.points[4 * i][2]), corners, l))
    // (Why not, for stats: clipMiss 1, a piece's data not exact; 2, K
    // unknown, around the leaf or over its functionals' box.)
    if (!mine.length || mine.some(m => !m)) {
      this.clipMiss = this.smooth.bound(x - w, y - h, x + 2 * w, y + 2 * h) === null ? 2 : 1
      return null
    }
    const refs = this.#recordRefs(parentNode), pp = parent.patches, [l0, l1, l2] = INTERIOR
    let theirs = []
    for (let i = 0, n = pp.length / STRIDE; i < n; i++) {
      const o = STRIDE * i, P = [[pp[o], pp[o + 1]], [pp[o + 2], pp[o + 3]], [pp[o + 4], pp[o + 5]]]
      // (Its interior value as sampled: the patch through it.)
      const f = this.sampler.peek(l0 * P[0][0] + l1 * P[1][0] + l2 * P[2][0], l0 * P[0][1] + l1 * P[1][1] + l2 * P[2][1])
      const through = finite(f) && Math.abs(BezierTriangle.evaluate(pp, l0, l1, l2, o + 6) - f) <= 1e-9 * (1 + Math.abs(f))
      theirs.push(this.#pieceFunctionals(P, refs.subarray(3 * i, 3 * i + 3), through, corners))
    }
    const box = pieces => {
      const b = [x, y, x + w, y + h]
      for (const piece of pieces) if (piece) for (const f of piece.fs) for (let k = 0; k < f.x.length; k++) {
        b[0] = Math.min(b[0], f.x[k]); b[1] = Math.min(b[1], f.y[k]); b[2] = Math.max(b[2], f.x[k]); b[3] = Math.max(b[3], f.y[k])
      }
      return this.smooth.partials(...b)
    }
    let k = box([...mine, ...theirs])
    if (k === null) k = box(mine), theirs = theirs.map(() => null)
    this.clipMiss = 2
    if (k === null) return null
    // (Each data functional's Sard bound, with the box's per-partial weights.)
    const eps = new Map(), sard = f => {
      let e = eps.get(f)
      if (e === undefined) eps.set(f, e = this.#sard(f.x, f.y, f.w, cx, cy, L, k.kappa))
      return e
    }
    // (The gradients' bounds are in grid units: w as well as the aspect.)
    const tail = '|' + w + ',' + h + (k.kappa ? '|' + k.kappa.join(',') : '')
    mine.forEach((piece, i) => this.#pieceEps(piece, own.patches[i].slots, own.patches[i].l, cx, cy, w, h, tail, sard))
    theirs.forEach((piece, i) => piece && this.#pieceEps(piece, refs.subarray(3 * i, 3 * i + 3), null, cx, cy, w, h, tail))
    return {mine, theirs, cx, cy, L, r: k.K * L ** 5, kappa: k.kappa}
  }

  // Sard's bound for a row: f(px, py) less the patch of piece `piece` there.
  #rowSard(kc, piece, px, py) {
    if (!piece) return null
    // (Kept per the piece's layout, the leaf's sides and weights with it,
    // and the point's place in the leaf.)
    const key = piece.key ? piece.key + '@' + (px - kc.cx) + ',' + (py - kc.cy) : null
    let e = key === null ? undefined : this.rowEps.get(key)
    if (e === undefined) {
      e = this.#rowSardOf(kc, piece, px, py)
      if (key !== null) {
        if (this.rowEps.size >= 1 << 17) this.rowEps.clear()
        this.rowEps.set(key, e)
      }
    }
    return e
  }

  #rowSardOf(kc, piece, px, py) {
    const {P, fs, card} = piece, l = BezierTriangle.barycentric(P[0][0], P[0][1], P[1][0], P[1][1], P[2][0], P[2][1], px, py)
    const xs = [px], ys = [py], ws = [1]
    for (let j = 0; j < 10; j++) {
      const b = BezierTriangle.evaluate(card[j], l[0], l[1], l[2])
      if (b === 0) continue
      const f = fs[j]
      for (let k = 0; k < f.w.length; k++) xs.push(f.x[k]), ys.push(f.y[k]), ws.push(-b * f.w[k])
    }
    return this.#sard(xs, ys, ws, kc.cx, kc.cy, kc.L, kc.kappa)
  }

  // The remainder's share of the error of piece `piece` on its part T, per
  // K·L⁵: sup_T |R| (|R(p)| ≤ K·|p − c|₁⁵/120, convex: at T's corners) plus
  // sup_T Σ_j |card_j|·ε_j (each card_j's Bernstein coefficients on T bound
  // it: the largest of Σ_j ε_j·|b_jm| over m).
  #partSard(kc, piece, T) {
    const {P, card, eps} = piece, sx = this.smooth.sx / kc.L, sy = this.smooth.sy / kc.L
    let top = 0
    if (kc.kappa) {
      // (Per partial: |dx|^a·|dy|^b is not convex, so its sup over T is
      // bounded by the largest |dx| and |dy| at T's corners, each convex.)
      let dx = 0, dy = 0
      for (const p of T) dx = Math.max(dx, Math.abs((p[0] - kc.cx) * sx)), dy = Math.max(dy, Math.abs((p[1] - kc.cy) * sy))
      top = taylorBound(dx, dy, kc.kappa)
    } else for (const p of T) top = Math.max(top, (Math.abs((p[0] - kc.cx) * sx) + Math.abs((p[1] - kc.cy) * sy)) ** 5 / 120)
    const B = SurfaceBuilder.#partCoefs(P, card, T)
    let most = 0
    for (let row = 0; row < 15; row++) {
      let s = 0
      for (let j = 0; j < 10; j++) if (eps[j] > 0) s += eps[j] * B[15 * j + row]
      if (s > most) most = s
    }
    return top + most
  }

  // Each cardinal patch's Bernstein coefficients on T, magnitudes (15 per
  // patch, 10 patches), kept per patches and T's shape (PART_COEFS).
  static #partCoefs(P, card, T) {
    let byPart = PART_COEFS.get(card)
    if (!byPart) PART_COEFS.set(card, byPart = new Map())
    const x0 = P[0][0], y0 = P[0][1]
    const key = (T[0][0] - x0) + ',' + (T[0][1] - y0) + ',' + (T[1][0] - x0) + ',' + (T[1][1] - y0) + ',' + (T[2][0] - x0) + ',' + (T[2][1] - y0)
    let B = byPart.get(key)
    if (B) return B
    const {points, matrix} = bernstein4(), vals = new Float64Array(15), l = [0, 0, 0]
    B = new Float64Array(150)
    for (let j = 0; j < 10; j++) {
      for (let t = 0; t < 15; t++) {
        const i = points[3 * t], jj = points[3 * t + 1], k = points[3 * t + 2]
        BezierTriangle.barycentric(P[0][0], P[0][1], P[1][0], P[1][1], P[2][0], P[2][1], (i * T[0][0] + jj * T[1][0] + k * T[2][0]) / 4, (i * T[0][1] + jj * T[1][1] + k * T[2][1]) / 4, l)
        vals[t] = BezierTriangle.evaluate(card[j], l[0], l[1], l[2])
      }
      for (let row = 0; row < 15; row++) {
        let s = 0
        for (let t = 0; t < 15; t++) s += matrix[15 * row + t] * vals[t]
        B[15 * j + row] = Math.abs(s)
      }
    }
    if (byPart.size >= 64) byPart.clear()
    byPart.set(key, B)
    return B
  }

  // A run-time leaf's certificate (clippedBound() with kc) bounds each of
  // its pieces by its share of the remainder (#partSard() times r) and
  // more: the largest share, a lower bound on it.
  #ownRemainder(kc) {
    let e = 0
    for (const piece of kc.mine) e = Math.max(e, this.#partSard(kc, piece, piece.P) * kc.r)
    return e
  }

  // Whether #ownRemainder() of the leaf's #clipData() is surely above tol,
  // without the parent's pieces (#clipData()'s cost): the same share with K
  // over the box of the leaf's own functionals' nodes (b: #ownBox()), which
  // #clipData()'s box holds (or is, where K is unknown over the parent's).
  // Each K_ab there is at most #clipData()'s, and the share grows with each,
  // so it is at most #ownRemainder(); a margin of 2⁻²⁰ covers the weights'
  // rounding. Where this holds, #clipData() is not null (its pieces are
  // exact, K known over b) and its certificate fails (`sure`). Kept per
  // layout (in the leaf's units), sides and weights.
  #surelyFails(own, x, y, w, h, b, layout, tol) {
    const k = b && layout !== null ? this.smooth.partials(...b) : null
    if (k === null) return false
    const L = Math.max(w * this.smooth.sx, h * this.smooth.sy)
    const tail = '|' + w + ',' + h + (k.kappa ? '|' + k.kappa.join(',') : '')
    let u = this.owns.get(layout + tail)
    if (u === undefined) {
      const cx = x + w / 2, cy = y + h / 2, corners = new Map(), eps = new Map()
      const mine = own.patches.map(({P, slots, l}, i) => this.#pieceFunctionals(P, slots, finite(own.points[4 * i][2]), corners, l))
      u = -1
      if (mine.length && mine.every(m => m)) {
        const sard = f => {
          let e = eps.get(f)
          if (e === undefined) eps.set(f, e = this.#sard(f.x, f.y, f.w, cx, cy, L, k.kappa))
          return e
        }
        mine.forEach((piece, i) => this.#pieceEps(piece, own.patches[i].slots, own.patches[i].l, cx, cy, w, h, tail, sard))
        const kc = {mine, cx, cy, L, kappa: k.kappa}
        u = 0
        for (const piece of mine) u = Math.max(u, this.#partSard(kc, piece, piece.P))
      }
      if (this.owns.size >= 65536) this.owns.clear()
      this.owns.set(layout + tail, u)
    }
    return u >= 0 && u * (k.K * L ** 5) > tol * (1 + 2 ** -20)
  }

  // Whether a run-time leaf's certificate surely fails before its data
  // functionals are computed: its pieces exact on quartics (else there is
  // no certificate) and the Taylor share of #ownRemainder() above `tol`,
  // with K over the box of its own functionals' nodes (b: #ownBox(), null
  // where there is no certificate; #clipData() takes K over a box holding
  // that one, at least as large).
  #hopeless(own, x, y, w, h, tol, b) {
    const k = b ? this.smooth.partials(...b) : null
    if (k === null) return false
    const cx = x + w / 2, cy = y + h / 2, L = Math.max(w * this.smooth.sx, h * this.smooth.sy), sx = this.smooth.sx / L, sy = this.smooth.sy / L
    let top = 0
    for (const {P} of own.patches) {
      if (k.kappa) {
        let dx = 0, dy = 0
        for (const p of P) dx = Math.max(dx, Math.abs((p[0] - cx) * sx)), dy = Math.max(dy, Math.abs((p[1] - cy) * sy))
        top = Math.max(top, taylorBound(dx, dy, k.kappa))
      } else for (const p of P) top = Math.max(top, (Math.abs((p[0] - cx) * sx) + Math.abs((p[1] - cy) * sy)) ** 5 / 120)
    }
    return top * (k.K * L ** 5) > tol
  }

  // A run-time leaf's fit bound's share of the remainder in its true error
  // (fitBound()'s tail, for δ_T·r): #tailOf() times K·L⁵, K over the fit's
  // box (FIT_REACH), which holds its nodes and the models'. At run time, not
  // δ_T: the tabled δ_T is for stencils alike at every vertex, and one-sided
  // stencils at mixed spacings exceed it (docs/proofs/aniso_k/unit_fit.py).
  // Kept per layout (#layoutKey(), null: not kept), the models inside the
  // extent and the weights.
  #fitTail(own, x, y, w, h, layout) {
    const cx = x + w / 2, cy = y + h / 2, L = Math.max(w * this.smooth.sx, h * this.smooth.sy)
    const k = this.smooth.partials(cx - FIT_REACH * w, cy - FIT_REACH * h, cx + FIT_REACH * w, cy + FIT_REACH * h)
    if (k === null) return Infinity
    // (Which models are inside the extent: their nodes reach a side
    // beyond the leaf's vertices, one-sided ones on one side.)
    const N = this.smooth.N, px = this.smooth.periodicX, inX = (a, b) => px || x - a * w >= 0 && x + w + b * w <= N, inY = (a, b) => y - a * h >= 0 && y + h + b * h <= N
    let mask = 0
    for (let m = 0; m < MODELS.length; m++) {
      const reach = [[1, 1], [.5, .5], [.5, .5], [0, 1], [1, 0]], [ax, ay] = MODELS[m]
      if (inX(...reach[ax]) && inY(...reach[ay])) mask |= 1 << m
    }
    const key = layout === null ? null : layout + '|' + mask + (k.kappa ? '|' + k.kappa.join(',') : '')
    let top = key === null ? undefined : this.tails.get(key)
    if (top === undefined) {
      top = this.#tailOf(own, x, y, w, h, L, k.kappa, mask)
      if (key !== null) {
        if (this.tails.size >= 65536) this.tails.clear()
        this.tails.set(key, top)
      }
    }
    return top === Infinity ? top : top * (k.K * L ** 5)
  }

  // #fitTail() per K·L⁵ (Infinity where a piece's data is not exact): the
  // less of two bounds.
  // - Each piece's own share (#partSard()).
  // - A model's (MODELS, those inside the extent: `mask`): the error's
  //   remainder share at q is R(q) − Σ_j card_j(q)·d_j(R) = [R(q) −
  //   Σ_j card_j(q)·m_j(R)] + Σ_j card_j(q)·(m_j − d_j)(R), m_j the model's
  //   datum (d_j's but its stencil: the model's, at MODEL_SPACING times the
  //   leaf's side). The first is the model's, within MODEL_T·K·L⁵; each
  //   m_j − d_j is exact on quartics, within its Sard bound (small: both
  //   estimate the same derivative), weighted by card_j's Bernstein
  //   coefficients on the piece.
  #tailOf(own, x, y, w, h, L, kappa, mask) {
    const cx = x + w / 2, cy = y + h / 2, corners = new Map(), eps = new Map(), kc = {cx, cy, L, kappa}, pieces = []
    let top = 0
    for (let i = 0; i < own.patches.length; i++) {
      const {P, slots, l} = own.patches[i], piece = this.#pieceFunctionals(P, slots, finite(own.points[4 * i][2]), corners, l)
      if (!piece) return Infinity
      piece.eps = piece.fs.map(f => {
        let e = eps.get(f)
        if (e === undefined) eps.set(f, e = this.#sard(f.x, f.y, f.w, cx, cy, L, kappa))
        return e
      })
      top = Math.max(top, this.#partSard(kc, piece, P))
      pieces.push(piece)
    }
    for (let m = 0; m < MODELS.length; m++) {
      if (!(mask & 1 << m)) continue
      const [mx, my, t] = MODELS[m], diff = new Map()
      let most = 0
      for (const piece of pieces) {
        const d = new Float64Array(10)
        for (let i = 0; i < 3; i++) for (let a = 1; a <= 2; a++) {
          const f = piece.fs[3 * i + a]
          let e = diff.get(f)
          if (e === undefined) {
            const {t: ts, w: ws} = FieldSampler.stencilShape(a === 1 ? mx : my), s = MODEL_SPACING * (a === 1 ? w : h), p = piece.P[i]
            const X = [...f.x], Y = [...f.y], W = f.w.map(c => -c)
            for (let k = 0; k < ts.length; k++) X.push(p[0] + (a === 1 ? ts[k] * s : 0)), Y.push(p[1] + (a === 1 ? 0 : ts[k] * s)), W.push(ws[k] / s)
            diff.set(f, e = this.#sard(X, Y, W, cx, cy, L, kappa))
          }
          d[3 * i + a] = e
        }
        const B = SurfaceBuilder.#partCoefs(piece.P, piece.card, piece.P)
        for (let row = 0; row < 15; row++) {
          let sum = 0
          for (let j = 0; j < 10; j++) if (d[j] > 0) sum += d[j] * B[15 * j + row]
          if (sum > most) most = sum
        }
      }
      top = Math.min(top, MODEL_T[t] + most)
    }
    return top
  }

  // A piece's layout key (#layoutKey()'s, the piece's alone, and `tail`:
  // the leaf's sides and weights; null where it has none) and, given sard,
  // its data functionals' Sard bounds (sard(f) each), kept per that key. (A
  // parent's piece needs none: only its rows' bounds, #rowSard().)
  #pieceEps(piece, refs, l, cx, cy, w, h, tail, sard = null) {
    const P = piece.P, lw = Math.log2(w), lh = Math.log2(h)
    let key = l ? l.join(',') : ''
    for (let j = 0; j < 3 && key !== null; j++) {
      const c = this.#cornerKey(P[j], refs[j], cx, cy, w, h, lw, lh)
      key = c === null ? null : key + c
    }
    if (key === null) return void (piece.eps = sard && piece.fs.map(sard), piece.key = null)
    piece.key = key += tail
    if (!sard) return
    let eps = this.pieceEps.get(key)
    if (!eps) {
      eps = piece.fs.map(sard)
      if (this.pieceEps.size >= 65536) this.pieceEps.clear()
      this.pieceEps.set(key, eps)
    }
    piece.eps = eps
  }

  // A leaf's layout, what its pieces' data functionals and their Sard
  // bounds (in its own units: #sard()) depend on: per piece its corners
  // less its centre over its sides, its interior point, and per corner each
  // axis's stencil and spacing over the leaf's side; null where one is not
  // a stencil's (a forward difference, steady() data, a cut point, explicit
  // data) or a piece's interior value is not exact. The same layout at
  // another place or scale (a power of 2) gives the same bounds bit for bit:
  // the units are exact on the dyadic grid, and the bounds scale exactly.
  #layoutKey(own, x, y, w, h) {
    const cx = x + w / 2, cy = y + h / 2, lw = Math.log2(w), lh = Math.log2(h)
    let key = h / w + ''
    for (let i = 0; i < own.patches.length; i++) {
      if (!finite(own.points[4 * i][2])) return null
      const {P, slots, l} = own.patches[i]
      key += ';' + (l ? l.join(',') : '')
      for (let j = 0; j < 3; j++) {
        const c = this.#cornerKey(P[j], slots[j], cx, cy, w, h, lw, lh)
        if (c === null) return null
        key += c
      }
    }
    return key
  }

  // A corner's part of a layout (#layoutKey()): its place less the leaf's
  // centre over its sides, each axis's stencil and its cell's side over the
  // leaf's, as 6 characters; null where its data is not a stencil's or its
  // place not on a 1/1024 lattice of the sides within 32 of them.
  #cornerKey(p, ref, cx, cy, w, h, lw, lh) {
    const sampler = this.sampler
    if (ref < 0 || sampler.steadyLog.has(ref) || sampler.step(ref, 1) || sampler.step(ref, 2)) return null
    const ax = sampler.vstencil[2 * ref], ay = sampler.vstencil[2 * ref + 1], u = (p[0] - cx) / w * 1024, v = (p[1] - cy) / h * 1024
    if (!ax || !ay || !Number.isInteger(u) || !Number.isInteger(v) || Math.abs(u) >= 32768 || Math.abs(v) >= 32768) return null
    return String.fromCharCode(u + 32768, v + 32768, ax, ay, sampler.vsize[2 * ref] - lw + 128, sampler.vsize[2 * ref + 1] - lh + 128)
  }

  // Whether a square leaf's data is the remainder tables' model
  // (docs/proofs/k_clip/sard_fixed.py): every vertex of its fan and of its
  // parent's (as recorded), along both axes, estimated by one stencil, the
  // same at every one, at SPACING times its own cell's side, not halved, its
  // data not changed since. Then no finer cell uses its vertices, so its
  // fan and its parent's are not split on their sides. The tables do not
  // hold for other data: stencils at mixed spacings (a finer neighbour, a
  // halving), one-sided ones in particular, exceed SARD_DELTA (up to 2.15
  // times δ_T on squares; docs/proofs/aniso_k/unit_fit.py (b)).
  #tabled(own, parentNode, w) {
    const sampler = this.sampler
    let kind = -1
    const model = (ref, size) => {
      if (ref < 0 || sampler.steadyLog.has(ref)) return false
      for (const axis of [1, 2]) {
        const code = sampler.vstencil[2 * ref + axis - 1]
        if (!code || sampler.step(ref, axis) || (code - 1) & 3 || sampler.cellSize(ref, axis) !== size) return false
        if (kind < 0) kind = (code - 1) >> 2
        else if ((code - 1) >> 2 !== kind) return false
      }
      return true
    }
    for (const {slots} of own.patches) for (let i = 0; i < 3; i++) if (!model(slots[i], w)) return false
    if (!own.patches.length || parentNode < 0 || !this.recordAt[parentNode]) return false
    for (const ref of this.#recordRefs(parentNode)) if (!model(ref, 2 * w)) return false
    return true
  }

  // The box of the nodes a leaf's own data functionals read (and the
  // leaf), or null where one is not exact on quartics (#clipData()'s
  // test) or it has no piece. Kept per layout (#layoutKey(), null: none)
  // in the leaf's units.
  #ownBox(own, x, y, w, h, layout = null) {
    let u = layout === null ? undefined : this.boxes.get(layout)
    if (u === undefined) {
      const b = this.#ownBoxOf(own, x, y, w, h)
      u = b && [(b[0] - x) / w, (b[1] - y) / h, (b[2] - x) / w, (b[3] - y) / h]
      if (layout !== null) {
        if (this.boxes.size >= 65536) this.boxes.clear()
        this.boxes.set(layout, u)
      }
    }
    return u && [x + u[0] * w, y + u[1] * h, x + u[2] * w, y + u[3] * h]
  }

  #ownBoxOf(own, x, y, w, h) {
    const b = [x, y, x + w, y + h]
    for (let i = 0; i < own.patches.length; i++) {
      if (!finite(own.points[4 * i][2])) return null
      const {P, slots} = own.patches[i]
      for (let j = 0; j < 3; j++) {
        const c = this.#cornerFunctionals(P[j], slots[j])
        if (!c) return null
        for (const f of c) for (let k = 0; k < f.x.length; k++) {
          b[0] = Math.min(b[0], f.x[k]); b[1] = Math.min(b[1], f.y[k]); b[2] = Math.max(b[2], f.x[k]); b[3] = Math.max(b[3], f.y[k])
        }
      }
    }
    return own.patches.length ? b : null
  }

  // The int32s a record's k chords take from ints offset a.
  #chordInts(I, a, k) {
    let n = 0
    for (let i = 0; i < k; i++) { const kind = I[a + n]; n += kind >= 2 ? 2 : kind === 1 ? 8 : 4 }
    return n
  }

  #dropRecord(node) {
    const o = this.recordAt[node] - 1
    this.recordsDropped += this.recordInts[2 * o + 5]
    this.recordAt[node] = 0
  }

  // The records kept, moved down over the dropped ones (none is in use:
  // records are made last in a decision); the buffer shrunk to them.
  #compactRecords() {
    const r = this.records, I = this.recordInts, at = this.recordAt
    let w = 0
    for (let o = 0; o < this.recordsLength;) {
      const length = I[2 * o + 5], node = I[2 * o + 1]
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
  static seen(surplus, parent, x, y, axes = 3) {
    if (parent.surplus === Infinity) return 1
    const ix = x === parent.x ? 0 : 1, iy = y === parent.y ? 0 : 1
    const local = parent.local[axes === 3 ? ix + 2 * iy : axes === 1 ? ix : iy]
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
  residual(own, parent, x, y, w, h, pr, near, points = null) {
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
      if (qx >= x && qx <= x + w && qy >= y && qy <= y + h) check(qx, qy, sampler.value(qx, qy, 'interior'))
    }
    const inner = this.pointSets[2].clear()
    for (let i = 0; i < pp.length; i += STRIDE) inner.add(l0 * pp[i] + l1 * pp[i + 2] + l2 * pp[i + 4], l0 * pp[i + 1] + l1 * pp[i + 3] + l2 * pp[i + 5])
    // A one-axis split's child (pr[4] 1 or 2) also at its parent's plain
    // fan's interior points in it (on its inner side, at its quarters, and
    // its centre): what the plain-parent gauge's certificate for that
    // family reads (docs/proofs/aniso).
    const plain = parent.plain?.patches
    if (pr[4] !== 3 && plain) for (let i = 0; i < 4 * STRIDE; i += STRIDE) {
      const qx = l0 * plain[i] + l1 * plain[i + 2] + l2 * plain[i + 4], qy = l0 * plain[i + 1] + l1 * plain[i + 3] + l2 * plain[i + 5]
      if (qx >= x && qx <= x + w && qy >= y && qy <= y + h && !inner.has(qx, qy)) check(qx, qy, sampler.value(qx, qy, 'interior'))
    }
    const sides = []
    if (pr[4] & 2) sides.push(y > pr[1] ? 0 : 2)
    if (pr[4] & 1) sides.push(x > pr[0] ? 3 : 1)
    for (const side of sides) {
      const edge = this.mesh.gridEdgePoints(x, y, w, h, side)
      for (let j = 0; j + 1 < edge.length; j++) {
        const mx = (edge[j][0] + edge[j + 1][0]) / 2, my = (edge[j][1] + edge[j + 1][1]) / 2
        if (!inner.has(mx, my) && finite(SurfaceBuilder.valueOf(own.patches, mx, my))) check(mx, my, sampler.value(mx, my, 'vertex'))
      }
    }
    // (Not where the smoothness is known: they guard the start grid's blind
    // spots, which K bounds, and the certificate does not read them.)
    const grid = this.N / 2 ** (this.startDepth - 1)
    if (!this.leafSmooth) for (let side = 0; side < 4; side++) {
      const edge = this.mesh.gridEdgePoints(x, y, w, h, side), [ax, ay] = edge[0], [bx, by] = edge[edge.length - 1]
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
  spokes(own, x, y, w, h, near, points = null) {
    let residual = 0
    for (const [qx, qy] of [[x + w / 4, y + h / 4], [x + 3 * w / 4, y + h / 4], [x + w / 4, y + 3 * h / 4], [x + 3 * w / 4, y + 3 * h / 4]]) {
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
   *
   * Under the smoothness given (kc, #clipData(): the pieces' data
   * functionals, all exact on quartics, and r = K·L⁵), the same bound with
   * no leading-order assumption (docs/proofs/k_clip/clipped.py): f = T4 + R
   * about the leaf's centre, each row l_i(f) = A_i·q + l_i(R), |l_i(R)| ≤
   * ε_i·r (Sard, sardBound() of the row's nodes: its point and its piece's
   * data's, weighted by the piece's cardinal patches there), so the row's
   * bound is b_i + ε_i·r; a row through a parent piece whose data is not
   * exact is dropped. On each part T (a piece, a slab) the error is c·q +
   * R − Σ_j card_j·d_j(R): within the bound on c·q plus ε_T·r (#partSard()).
   */
  clippedBound(own, parent, x, y, w, h, near, surplus, checks, passes = () => false, ext = [], kc = null) {
    // (Quartics in the leaf's own units per axis: the bound is the same
    // linear-algebra certificate whatever the scaling, and this one keeps a
    // rectangle as well conditioned as a square.)
    const floor = this.tolerance * BOUND_FLOOR, cx = x + w / 2, cy = y + h / 2
    const mono = (px, py) => { const u = (px - cx) / w, v = (py - cy) / h; return [u ** 4, u ** 3 * v, u * u * v * v, u * v ** 3, v ** 4] }
    const grad = (px, py) => {
      const u = (px - cx) / w, v = (py - cy) / h, s = w, t = h
      return [[4 * u ** 3 / s, 3 * u * u * v / s, 2 * u * v * v / s, v ** 3 / s, 0], [0, u ** 3 / t, 2 * u * u * v / t, 3 * u * v * v / t, 4 * v ** 3 / t]]
    }
    // Per piece, the patches each basis quartic gets ({P, cs: 5 controls}).
    // (ls: each piece's interior point, INTERIOR where not given.)
    const fit = (triangles, ls = []) => triangles.map((P, i) => {
      const key = (P[0][0] - cx) / w + ',' + (P[0][1] - cy) / h + ',' + (P[1][0] - cx) / w + ',' + (P[1][1] - cy) / h + ',' + (P[2][0] - cx) / w + ',' + (P[2][1] - cy) / h + ',' + (ls[i] ?? INTERIOR).join(',')
      let piece = CLIP_PIECES.get(key)
      if (piece) return {P, cs: piece.cs, piece}
      const cs = [0, 1, 2, 3, 4].map(k => {
        const D = P.map(p => { const m = mono(...p), g = grad(...p); return [m[k], g[0][k], g[1][k]] })
        const c = BezierTriangle.controls(P, D), [l0, l1, l2] = ls[i] ?? INTERIOR
        BezierTriangle.through(c, l0, l1, l2, mono(l0 * P[0][0] + l1 * P[1][0] + l2 * P[2][0], l0 * P[0][1] + l1 * P[1][1] + l2 * P[2][1])[k])
        return c
      })
      if (CLIP_PIECES.size >= 16384) CLIP_PIECES.clear()
      CLIP_PIECES.set(key, piece = {cs, own: null, parts: null})
      return {P, cs, piece}
    })
    // (where: the piece's index into where[0].)
    const at = (fan, px, py, where = null) => {
      const l = [0, 0, 0]
      for (let i = 0; i < fan.length; i++) {
        const {P, cs} = fan[i]
        BezierTriangle.barycentric(P[0][0], P[0][1], P[1][0], P[1][1], P[2][0], P[2][1], px, py, l)
        if (l[0] >= -1e-9 && l[1] >= -1e-9 && l[2] >= -1e-9) {
          if (where) where[0] = i
          return cs.map(c => BezierTriangle.evaluate(c, l[0], l[1], l[2]))
        }
      }
      return null
    }
    const pp = parent.patches, parentTriangles = []
    for (let i = 0; i < pp.length; i += STRIDE) parentTriangles.push([[pp[i], pp[i + 1]], [pp[i + 2], pp[i + 3]], [pp[i + 4], pp[i + 5]]])
    const mine = fit(own.patches.map(({P}) => P), own.patches.map(({l}) => l)), theirs = fit(parentTriangles), rows = [], weights = []
    // (Under the smoothness given (kc): the row's own remainder ε·K·L⁵ added
    // to its bound; a row through a piece whose data is not exact dropped.)
    const where = [0]
    const add = (px, py, fan, bound) => {
      const v = at(fan, px, py, where)
      if (!v) return
      let b = Math.max(bound, floor)
      if (kc) {
        const e = this.#rowSard(kc, (fan === mine ? kc.mine : kc.theirs)[where[0]], px, py)
        if (e === null) return
        b = Math.max(bound + e * kc.r, floor)
      }
      const m = mono(px, py), r = m.map((mk, k) => (mk - v[k]) / b)
      if (Math.hypot(...r) * b > PIVOT) rows.push(r), weights.push(b)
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
      for (const step of [4, 8]) for (let i = 1; i < step; i++) for (let j = 1; j < step; j++) candidates.push([x + i * w / step, y + j * h / step])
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
    // (Under the smoothness given, each part's remainder ε_T·K·L⁵ added.)
    const extra = (k, T) => kc ? this.#partSard(kc, kc.mine[k], T) * kc.r : 0
    let upper = 0, upperN = 0
    for (let k = 0; k < mine.length; k++) {
      const {P, cs, piece} = mine[k], e = extra(k, P)
      if (!piece.own) coefficients(P, cs, P), piece.own = coef.slice()
      const onPiece = piece.own
      let estimate = 0, estimateN = 0
      for (let k5 = 0; k5 < 5; k5++) {
        let most = 0
        for (let row = 0; row < 15; row++) most = Math.max(most, Math.abs(onPiece[5 * row + k5]))
        estimate += most * spread[k5]
        estimateN += most * spreadN[k5]
      }
      upper = Math.max(upper, estimate * ESTIMATE_SLACK + e)
      upperN = Math.max(upperN, estimateN * ESTIMATE_SLACK)
    }
    // The slabs beyond boundary chords where a supplied curve clips the leaf
    // (#extensions()): the chord piece's polynomial over each slab triangle.
    for (const {k, tris} of ext) for (const T of tris) {
      const {P, cs} = mine[k], e = extra(k, T)
      coefficients(P, cs, T)
      let estimate = 0, estimateN = 0
      for (let k5 = 0; k5 < 5; k5++) {
        let most = 0
        for (let row = 0; row < 15; row++) most = Math.max(most, Math.abs(coef[5 * row + k5]))
        estimate += most * spread[k5]
        estimateN += most * spreadN[k5]
      }
      upper = Math.max(upper, estimate * ESTIMATE_SLACK + e)
      upperN = Math.max(upperN, estimateN * ESTIMATE_SLACK)
    }
    if (passes(upper, upperN)) return [upper, upperN]
    let bound = 0, noise = 0
    const parts = ext.length || kc ? mine.map(({P, cs, piece}, k) => ({P, cs, piece, part: P, e: extra(k, P)})) : mine
    for (const {k, tris} of ext) for (const T of tris) parts.push({P: mine[k].P, cs: mine[k].cs, piece: null, part: T, e: extra(k, T)})
    const split = part => {
      let tris = [part.map(p => p.slice())]
      for (let level = 0; level < 2; level++) {
        tris = tris.flatMap(([a, b, c]) => {
          const ab = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], bc = [(b[0] + c[0]) / 2, (b[1] + c[1]) / 2], ca = [(c[0] + a[0]) / 2, (c[1] + a[1]) / 2]
          return [[a, ab, ca], [ab, b, bc], [ca, bc, c], [ab, bc, ca]]
        })
      }
      return tris
    }
    for (const {P, cs, piece = null, part = P, e = 0} of parts) {
      // (A piece's own parts: their coefficients kept with its shape.)
      let all = piece?.parts
      if (!all) {
        const tris = split(part)
        all = new Float64Array(75 * tris.length)
        tris.forEach((T, t) => { coefficients(P, cs, T); all.set(coef, 75 * t) })
        if (piece) piece.parts = all
      }
      for (let o = 0; o < all.length; o += 75) {
        const coef = all.subarray(o, o + 75)
        for (let row = 0; row < 15; row++) {
          let estimate = 0, estimateN = 0
          for (let k5 = 0; k5 < 5; k5++) {
            const c = Math.abs(coef[5 * row + k5])
            estimate += c * spread[k5]
            estimateN += c * spreadN[k5]
          }
          if (estimate * ESTIMATE_SLACK + e <= bound && estimateN * ESTIMATE_SLACK <= noise) continue
          let total = 0, totalN = 0
          for (let r = 0; r < nw; r++) {
            let dot = 0
            for (let k5 = 0; k5 < 5; k5++) dot += coef[5 * row + k5] * w5[5 * r + k5]
            const d = Math.abs(dot)
            total += d
            totalN += d / weights[r]
          }
          if (total + e > bound) bound = total + e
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
  rough(own, x, y, w, h) {
    const sampler = this.sampler, seen = new Set(), gaps = []
    let lo = Infinity, hi = -Infinity
    for (const {P} of own.patches) for (const p of P) {
      if (!Number.isInteger(p[0]) || !Number.isInteger(p[1])) continue
      const k = sampler.key(p[0], p[1]), v = sampler.slot(p[0], p[1])
      if (seen.has(k) || v < 0 || !finite(sampler.vd[3 * v])) continue
      seen.add(k)
      gaps.push(sampler.gap(v, 0) * w, sampler.gap(v, 1) * h)
      lo = Math.min(lo, sampler.vd[3 * v])
      hi = Math.max(hi, sampler.vd[3 * v])
    }
    if (gaps.length < 6) return false
    gaps.sort((a, b) => a - b)
    const q = gaps[Math.floor(gaps.length / 4)]
    if (!(q > this.tau && 8 * q > hi - lo)) return false
    const cx = x + w / 2, cy = y + h / 2, f = sampler.value(cx, cy, 'vertex')
    if (!finite(f)) return false
    for (const [dx, dy] of [[FieldSampler.STEP_RATIO * w, 0], [0, FieldSampler.STEP_RATIO * h]]) {
      const g = [1, 2, 3].map(k => sampler.inside(cx + k * dx, cy + k * dy) ? sampler.value(cx + k * dx, cy + k * dy, 'noise') : NaN)
      if (g.every(finite) && Math.abs(g[2] - 3 * g[1] + 3 * g[0] - f) / Math.sqrt(20) > this.tau / 2) return true
    }
    return false
  }

  // Whether to split a leaf: its error predicted from its parent's at the
  // leaf's own data points, or seen at the parent's; its boundary from the
  // parent's chords and its own.
  decide(node, x, y, w, h, depth, parentNode) {
    // (#decide() lowers both by the leaf's storage charge.)
    const tau = this.tau, tolerance = this.tolerance
    try { return this.#decide(node, x, y, w, h, depth, parentNode) } finally { this.tau = tau; this.tolerance = tolerance; this.leafSmooth = false }
  }

  #decide(node, x, y, w, h, depth, parentNode) {
    const START_DEPTH = this.startDepth
    if (depth < START_DEPTH - 1) return 3
    // Outside the field's domain: no surface (inside: no test below it).
    if (this.domainParts) {
      if (parentNode >= 0 && this.flags[parentNode] & INSIDE) this.flags[node] |= INSIDE
      if (depth >= START_DEPTH && !(this.flags[node] & INSIDE) && this.#outsideDomain(node, x, y, w, h)) {
        this.flags[node] |= OUTSIDE
        this.own = SurfaceBuilder.#empty(this.fan(x, y, w, h))
        return 0
      }
    }
    const ruler = this.ruler(node, x, y, w, h), size = Math.min(w, h), pr = this.parentRect(node, x, y, w, h, parentNode)
    // A child of a split in one axis (pr[4] 1 or 2).
    const one = pr[4] !== 3
    const parent = this.#recordOf(parentNode), sampler = this.sampler
    // Its forward differences are taken for its parent's local noise.
    sampler.local = depth < START_DEPTH ? 0 : parent?.noise ?? 0
    const own = this.surface(x, y, w, h, ruler, parent?.chords.filter(c => !c.jump))
    this.own = own
    let surplus = Infinity, seen = 1, errors = [], measured = 0
    const keep = (axes = 3) => {
      this.#record(node, own, errors, surplus, seen, measured, x, y, w, h, own.chords.length ? null : this.plainPatches(x, y, w, h), axes)
      // Its ruler is a leaf's only.
      if (this.rulerAt[node] === 2) this.rulerAt[node] = 0
      // The parent's record serves only its leaf children: once the last of
      // them splits, it is dropped (a fine field holds a million of them).
      if (parentNode >= 0) {
        const first = this.mesh.first(parentNode), count = this.mesh.count(parentNode)
        let leaves = 0
        for (let i = first; i < first + count; i++) if (i !== node && this.mesh.isLeaf(i)) leaves++
        if (!leaves) this.#dropRecord(parentNode)
      }
      this.stats.splits[axes]++
      return axes
    }
    if (depth < START_DEPTH) return keep()
    // A supplied boundary curve over it (no jump): the curves clip it at the
    // query; accepted on its clipped bound, the slabs beyond its chords
    // included; not split to follow the boundary.
    const segs = this.curves ? this.curves.segmentsInRect(x, y, x + w, y + h) : NO_SEGMENTS
    const curveLeaf = segs.length > 0 && !own.chords.some(c => c.jump) && !parent.chords.some(c => c.jump)
    if (segs.length && !curveLeaf) this.stats.curveJumpLeaves++
    const extension = curveLeaf ? this.#extensions(own, segs, ruler, x, y, w, h) : null
    // What is stored is certified: the tolerance less the storage charge ρ
    // (#storageCharge(): the packed surface's distance from the one tested
    // here, and at()'s own rounding), for every test below.
    const charge = this.#storageCharge(own, x, y, w, h, curveLeaf, extension?.ext)
    own.fine = charge.fine
    // (stats.storageCharge: the largest, as a share of the tolerance.)
    this.stats.storageCharge = Math.max(this.stats.storageCharge ?? 0, charge.rho / this.tau)
    this.tau -= charge.rho
    this.tolerance -= charge.rho
    // How far its cuts stray from the parent's chords: grid units, ruler units.
    let stray = 0, strayUnits = 0
    for (const chord of own.chords) for (const c of [chord.p, chord.q]) {
      const [d, u] = parent.chords.length ? SurfaceBuilder.distance(c, parent.chords, ruler) : [Math.max(w, h), ruler.size(Math.max(w, h))]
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
    seen = SurfaceBuilder.seen(surplus, parent, x, y, pr[4])
    const rate = Math.max(seen, parent.seen)
    // Failing: predicted to, or seen to (a kink: refined to the resolution).
    // Checked at the spokes too when predicted within the model's own
    // uncertainty (a generation's rate) of failing.
    // Predicted on the larger of the surplus on its parent's fan and on the
    // parent's plain fan (PRED_MARGIN; the rate and the record keep the
    // former).
    const gauge = parent.plain ? Math.max(surplus, SurfaceBuilder.surplus(SurfaceBuilder.errors(own, parent.plain, near))) : surplus
    // The smoothness known on its support (and no cut): its tolerance less
    // its remainder (smoothness.js), no rule E (its prediction and the
    // look-ahead are certified at any rate), the spokes read where the
    // unread path's slack is used up.
    // A leaf not a square, or a one-axis split's child (only where K is per
    // partial), is certified at run time (its functionals' own Sard bounds,
    // each partial's K: the tables are for squares); so is a square whose
    // data is not the tables' model (#tabled()) where the tables would
    // certify it (K known around it, remainder()); one where K is not known
    // there is decided as without it, as before.
    const runtime = this.smooth && (one || w !== h || !this.#tabled(own, parentNode, w) && this.smooth.remainder(x, y, w, h) !== null)
    const r = this.smooth && !own.chords.length && !parent.chords.length && !curveLeaf && !runtime ? this.smooth.remainder(x, y, w, h) : null, smooth = r !== null
    // Clipped (its own chords, its parent's, a curve's; no jump), the
    // smoothness known on its support: accepted on its clipped bound with
    // the remainder (clippedBound() with kc), certified where its pieces' data
    // is exact on quartics (kc); no rule E nor look-ahead veto then.
    const clipped = this.clipSmooth && !smooth && (own.chords.length || curveLeaf || parent.chords.length || runtime) && !own.chords.some(c => c.jump) && !parent.chords.some(c => c.jump)
    // Unclipped, at run time (per partial, or a square not in the tables'
    // model under either K), its fan's sides split to quarters at most:
    // first its fit bound (fitBound()) on the leaf mapped to a unit square
    // (Smoothness.unit(): FIT_SUP and δ_T hold there, docs/proofs/aniso_k/
    // unit_fit.py), the run-time certificate only where that fails. K over
    // the box of what the fit reads: FIT_POINTS and the stencils' nodes of
    // its vertices, within 3/2 sides of its centre per axis (Taylor's
    // segments and Sard's lines from the centre stay in it).
    // (Its data exact on quartics, as δ_T is for, its nodes in that box.)
    const plainRuntime = runtime && !own.chords.length && !parent.chords.length && !curveLeaf && SurfaceBuilder.#quarterFan(own.patches, w, h)
    const layout = plainRuntime ? this.#layoutKey(own, x, y, w, h) : null
    const ownBox = plainRuntime ? this.#ownBox(own, x, y, w, h, layout) : null, cx = x + w / 2, cy = y + h / 2
    const unit = ownBox && ownBox[0] >= cx - FIT_REACH * w && ownBox[1] >= cy - FIT_REACH * h && ownBox[2] <= cx + FIT_REACH * w && ownBox[3] <= cy + FIT_REACH * h ? this.smooth.unit(x, y, w, h, FIT_REACH) : null
    const fitR = unit
    let readSpokes = false
    if (smooth) {
      const t = this.smooth.tolerance(this.tau, rate, r)
      this.tolerance = t.tolerance
      readSpokes = t.spokes
      this.leafSmooth = true
    }
    const predicted = PRED_MARGIN * gauge * rate, tol = this.tolerance
    // A leaf none of whose data points shows an error, but where some cannot
    // be compared (undefined in the field or outside the parent's clipped
    // patches; the others the parent's own data, error 0 by construction),
    // has no prediction: failing.
    const blind = own.patches.length > 0 && !(surplus > 0) && errors.some(e => !finite(e[2]))
    // Checked where the prediction cannot see: data it rests on (see
    // checked()); a rate too slow to extrapolate (TRUST_RATE).
    const checked = this.checked(own, parent, x, y, w, h, near)
    const untrusted = rate > TRUST_RATE && CONVERGENCE * predicted > tol
    // Its roughness B(σ) (see NOISE_LIMIT): σ free from its stencils (an
    // upper estimate: their devs not falling as a smooth field's do, and σ
    // recorded at its vertices), probed far below its scale only where that
    // could change a decision (3 to 6 evaluations, shared by the siblings).
    const {free, recorded, recordedSize} = sampler.suspect(SurfaceBuilder.#corners(own)), lambda = this.lebesgue(own, w, h)
    const spread = FieldSampler.NOISE_SPREAD, limitK = this.noiseLimit(own, x, y, w, h, pr)
    const B = sigma => (1 + lambda) * spread * sigma, Bmin = sigma => (1 + LEBESGUE_MIN) * spread * sigma
    let sigma = null, probed = null
    const probe = () => probed ??= this.localNoise(pr)
    const noise = () => sigma ??= measured = Math.max(recorded, probe())
    // Whether an error v (its margin applied) and c·B are within the limit
    // (the global noise's charge, tolerance − limit, where larger: not
    // charged twice), the leaf not noise-limited. A test that passes with
    // the free σ passes; one that fails with it is decided on the probe's.
    const within = (v, c, limit) => {
      // (an error not compared, NaN, as the tests without roughness: passing)
      if (v > limit) return 0
      const ok = s => NOISE_LIMIT * B(s) < tol && !(v + Math.max(c * B(s), tol - limit) > tol)
      if (sigma === null && ok(free)) return true
      return ok(noise())
    }
    // Whether within() holds on what is known so far (σ measured, else the
    // free σ), probing nothing: where it does, within() does as well.
    const surely = (v, c, limit) => !(v > limit) && NOISE_LIMIT * B(sigma ?? free) < tol && !(v + Math.max(c * B(sigma ?? free), tol - limit) > tol)
    let failing, oneMeasured = null
    // Where the smoothness is known: accepted with no further sample on the
    // bound its known values give (fitBound()), if that passes.
    const fit = (smooth || fitR !== null) && checked && !blind && !this.stats.noiseLimited && (smooth ? this.fitBound(x, y, w, h, r, B(free)) : this.fitBound(x, y, w, h, fitR.r, B(free), fitR.kappa, () => this.#fitTail(own, x, y, w, h, layout)))
    // Not fitted, a run-time leaf whose remainder alone is over the
    // tolerance fails its certificate whatever its data (#hopeless()): its
    // data functionals are not computed, nor (#clipData(), the pieces' own
    // share of the remainder over it) the certificate.
    const hopeless = clipped && !fit && fitR !== null && this.#hopeless(own, x, y, w, h, this.tolerance, ownBox)
    // (Where its certificate surely fails on its own share of the
    // remainder, its data is not gathered: kc is SURE.)
    const kc = clipped && !fit && !hopeless ? fitR !== null && this.#surelyFails(own, x, y, w, h, ownBox, layout, this.tolerance) ? SURE : this.#clipData(own, parent, parentNode, x, y, w, h) : null
    if (fit) failing = false, this.stats.fitted++
    else if (!one || own.chords.length) {
      failing = blind || !checked || !(tol > 0) || predicted > tol || this.residual(own, parent, x, y, w, h, pr, near) > tol || (readSpokes || CONVERGENCE * predicted > tol) && SPOKE_MARGIN * this.spokes(own, x, y, w, h, near) > tol ||
        !smooth && !kc && !hopeless && untrusted && (ruler.area(w, h) < 1 || !this.untrustedWithin(own, x, y, w, h, within, gauge))
      // Accepted on its prediction: the smooth part's error from noisy points,
      // rate·(surplus + B), and the roughness B: predicted + (1 + rate)·B.
      if (!failing && !within(predicted, 1 + rate, tol)) failing = true
      // A one-axis child with a jump: no certificate (neither family's
      // margins, nor the clipped bound): failing.
      if (one && own.chords.some(c => c.jump)) failing = true
    } else {
      // A one-axis child, unclipped. Its prediction certifies nothing over
      // the one-axis family (docs/proofs/aniso: case B up to 33 τ, case A
      // unbounded), so it is accepted on measurement only, its residual and
      // its spokes (always read) within the tolerance, and:
      // - the cheap set (cheapMeasured()) with its configuration's margin
      //   (CHEAP_MARGINS) and all its side segment midpoints (EDGE_PEAK)
      //   within the tolerance;
      // - else (a configuration not tabled) its error at
      //   its children's 24 lattice points with ONE_AXIS_MARGIN
      //   (ONE_AXIS_SPLIT_MARGIN, and its side midpoints, on a fan whose
      //   inner side carries a finer vertex).
      failing = blind || !checked || this.residual(own, parent, x, y, w, h, pr, near) > tol || SPOKE_MARGIN * this.spokes(own, x, y, w, h, near) > tol
      const split = !failing && this.innerSplit(own, x, y, w, h, pr)
      const cheap = failing ? 0 : this.cheapMargin(x, y, w, h, pr)
      if ((split || cheap) && this.sideMidpoints(own, x, y, w, h, near) > tol) failing = true
      if (!failing && cheap) {
        oneMeasured = this.cheapMeasured(own, x, y, w, h, pr, near)
        failing = !within(cheap * oneMeasured, cheap + 1, this.limit())
      } else if (!failing) {
        const margin = split ? ONE_AXIS_SPLIT_MARGIN : ONE_AXIS_MARGIN
        oneMeasured = this.measured(own, x, y, w, h, Infinity, margin)
        failing = !within(margin * oneMeasured, margin + 1, this.limit())
      }
    }
    // Clipped by the boundary: its prediction certifies nothing uniformly (a
    // small piece is seen by no check); accepted on its certified bound K.
    // Noise moves each measurement by B at most, so K by N·B, and the error
    // between the points by B: charged (1 + N)·B (see clippedBound()).
    // Where that charge alone fills the tolerance, no K passes, here or (as
    // a rule) in its children, whose pieces are measured as noisily:
    // noise-limited, not split.
    // A curve leaf fails where its pieces cannot cover the domain (a lens in
    // a triangle with none), or a boundary piece's data point is undefined.
    if (curveLeaf && !failing && ruler.area(w, h) >= 1) {
      if (extension.fail) failing = true, this.stats.curveCoverageFails++
      else if (own.patches.some((pc, i) => !finite(sampler.peek(own.points[4 * i][0], own.points[4 * i][1])) && pc.P.some(p => !Number.isInteger(p[0]) || !Number.isInteger(p[1])))) failing = true, this.stats.curveInteriorFails++
    }
    if (!failing && (own.chords.length || curveLeaf || kc || hopeless) && !own.chords.some(c => c.jump) && !blind) {
      const R = [], SP = [], r = this.residual(own, parent, x, y, w, h, pr, near, R), sp = this.spokes(own, x, y, w, h, near, SP)
      // (Over the tolerance on its remainder alone (hopeless, or its pieces'
      // own share, which the certificate adds to each: #ownRemainder()), it
      // fails: its noise gain, not computed, taken as 0.)
      const sure = hopeless || fitR !== null && kc !== null && (kc === SURE || this.#ownRemainder(kc) > tol)
      const [bound, gain] = sure ? [Infinity, 0] : this.clippedBound(own, parent, x, y, w, h, near, surplus, {R, r, SP, sp}, (K, N) => surely(K, 1 + N, tol), curveLeaf ? extension.ext : undefined, kc)
      this.stats.clipChecked++
      if (!within(bound, 1 + gain, tol)) {
        failing = true
        this.stats.clipFailed++
        if (bound === Infinity && !sure) this.stats.clipBlind++
        else if ((1 + gain) * B(noise()) >= tol) {
          this.stats.clipNoisy++
          this.flags[node] |= UNRESOLVED | NOISY
          return 0
        }
      }
    }
    // The leaf's chords are predicted off by a quarter of their stray from
    // the parent's; a leaf kept on that prediction is checked once.
    const straying = !curveLeaf && (strayUnits / 4 > 1 / 2 && stray / 4 > 1 || !failing && this.cutter.bulges(own.chords, ruler))
    if (!failing && !straying) {
      // (A clipped leaf with no piece, all of it beyond the boundary, claims
      // no value: certified as it stands.)
      if (smooth || fit || kc || clipped && !own.patches.length) this.flags[node] |= CERTIFIED
      else if (clipped) this.stats.clipUncertified++, this.stats[this.clipMiss === 1 ? 'clipInexact' : 'clipUnknown']++
      if (kc) this.stats.clipCertified++
      if (curveLeaf) {
        this.flags[node] |= CURVE_LEAF
        this.stats.curveLeaves++
        if (extension.ext.length) this.stats.curveExtensions++
        if (segs.some(sg => !this.curves.components[sg.c].certified)) this.stats.curveLeavesUncertified++
      }
      return 0
    }
    // Noise or an erratic field: unresolved, followed no further.
    // The axes the grid floor lets it split (both, for a square, or none).
    const floor = this.N / 2 ** FLOOR_DEPTH, allowed = (w > floor ? 1 : 0) | (h > floor ? 2 : 0)
    const rough = failing && ruler.area(w, h) >= 1 && allowed && this.rough(own, x, y, w, h)
    if (rough) this.stats.rough++
    const splits = ruler.area(w, h) >= 1 && allowed && !rough
    // Noise-limited: no leaf of the smallest Λ with its σ could be accepted.
    // Unresolved (reported), not split; its σ recorded at its vertices (its
    // neighbours' patches rest on the same data: see build()). Probed where
    // the free estimate says so. A leaf failing where its error does not
    // converge (or its data is not checked: noise shows as both) is probed
    // at its worst misfit too (its largest error from the parent's: noise
    // may be confined to a side, as a projection's near its extent's edge):
    // at steps d and d/2, where a smooth field's third differences fall 8
    // times and noise's do not (taken as noise if they fell by less than half).
    const slow = rate > TRUST_RATE || !checked, tau = this.tau
    let worstNoise = false
    if (failing && slow && limitK * Bmin(probed ?? free) >= tau && limitK * Bmin(probe()) < tau) {
      let worst = null
      for (const e of errors) if (finite(e[2]) && Number.isInteger(e[0]) && Number.isInteger(e[1]) && (!worst || e[2] > worst[2])) worst = e
      if (worst) {
        const a = sampler.localNoise(worst[0], worst[1], FieldSampler.STEP_RATIO * Math.min(pr[2], pr[3])), b = sampler.localNoise(worst[0], worst[1], FieldSampler.STEP_RATIO * size)
        if (b >= a / 2 && Math.min(a, b) > probed) probed = Math.min(a, b), sigma = null, worstNoise = true
      }
    }
    if (failing && limitK * Bmin(probed ?? free) >= tau && limitK * Bmin(probe()) >= tau && (worstNoise || this.noiseConfirmed(pr, probed, limitK))) {
      for (const p of SurfaceBuilder.#corners(own)) if (Number.isInteger(p[0]) && Number.isInteger(p[1])) sampler.recordNoise(p[0], p[1], probed, size)
      this.flags[node] |= UNRESOLVED | NOISY
      return 0
    }
    // Resting on a vertex a noise-limited leaf of its size or smaller
    // recorded (σ there failing it): the ring, unresolved, not split (its
    // children next to the vertex would rest on it as well). A larger
    // recording leaf's σ only fails its acceptance: split (its children away
    // from the vertex do not rest on it), down to the resolution.
    if (failing && recorded > 0 && size <= recordedSize && limitK * B(recorded) >= tau) {
      this.flags[node] |= UNRESOLVED | NOISY
      return 0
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
    if (!one && splits && failing && checked && !straying && !own.chords.length && !curveLeaf && !kc && !hopeless && !this.stats.noiseLimited && surplus <= (hi - lo) / 2) {
      // (Under the smoothness given, each certified: smoothness.js.)
      const accepted = () => { if (smooth) this.flags[node] |= CERTIFIED; return 0 }
      if (rate <= TRUST_RATE) { if (!this.measuredFailing(own, parent, x, y, w, h, pr, gauge, within)) return accepted() }
      else if (seen <= TRUST_RATE && !this.measuredFailing(own, parent, x, y, w, h, pr, gauge, within)) return accepted()
      else if (smooth && !this.measuredFailing(own, parent, x, y, w, h, pr, gauge, within)) return accepted()
      else if (!blind && this.untrustedAccepted(own, parent, x, y, w, h, pr, near, predicted, within, gauge)) return accepted()
    }
    if (splits) {
      // The axes, of those allowed, its error needs (axes()); any choice is
      // safe: every child's acceptance is certified for its family. Both
      // where a chord or roughness make the quartic model moot.
      // Under the smoothness given, per partial: then the split that
      // leaves the children the least remainder where the one asked for
      // would leave them less than half the tolerance (#remainderAxes()).
      let axes = 3
      const oneAxis = this.anisotropic && this.#oneAxis(x, y, w, h)
      if (oneAxis && failing && !straying && !own.chords.length && !parent.chords.length && !curveLeaf && !rough && !blind) axes = this.axes(x, y, w, h, own, untrusted, pr[4])
      if (oneAxis && this.smooth) axes = this.#remainderAxes(x, y, w, h, axes)
      axes &= allowed
      return keep(axes || allowed)
    }
    if (failing) this.flags[node] |= UNRESOLVED
    // Failing where its own roughness leaves no acceptance (below the
    // resolution): reported as noise-limited too.
    if (failing && sigma !== null && limitK * B(sigma) >= tau) this.flags[node] |= NOISY
    return 0
  }

  // Whether a leaf may be split in one axis: always without the smoothness
  // given; with it, where its K (over its support, as remainder()'s) is per
  // partial.
  #oneAxis(x, y, w, h) {
    if (!this.smooth) return true
    const cx = x + w / 2, cy = y + h / 2
    return !!this.smooth.partials(cx - 5 * w, cy - 5 * h, cx + 5 * w, cy + 5 * h)?.kappa
  }

  // Under the smoothness given, the cost model's tolerance after i splits in
  // x and j in y: τ less the remainder K_ab·w^a·h^b (its largest term, K
  // over the leaf's support), as smoothness.js's tolerance() takes it.
  #axisTolerance() {
    const [x, y, w, h] = this.axisRect, cx = x + w / 2, cy = y + h / 2, sm = this.smooth
    const k = sm.partials(cx - 5 * w, cy - 5 * h, cx + 5 * w, cy + 5 * h)
    if (k === null) return null
    const W = w * sm.sx, H = h * sm.sy, kappa = k.kappa ?? [1, 1, 1, 1, 1, 1]
    return (i, j) => {
      const a = W / 2 ** i, b = H / 2 ** j
      let r = 0
      for (let n = 0; n <= 5; n++) r = Math.max(r, kappa[5 - n] * a ** n * b ** (5 - n))
      return sm.tolerance(this.tau, 1, k.K * r).tolerance
    }
  }

  // Under the smoothness given, the axes to split a leaf in, given those
  // its error asks for (axes()). A child's remainder is K_ab·w^a·h^b over
  // its partials (smoothness.js remainderParts()): a split that leaves its
  // largest term as it is cannot make it small, and splitting on would not
  // end (to the floor, exponentially many leaves). Where the children of
  // the split asked for would keep less than half the tolerance (their
  // remainder with the certificate's constants, at rate 1), the split that
  // leaves them the least remainder, one axis before both on a tie. K
  // unknown there: as asked.
  #remainderAxes(x, y, w, h, axes) {
    // (The children's remainder after a split in `a`: the larger of the two
    // outer children's, null where K is unknown.)
    const rest = a => {
      const cw = a & 1 ? w / 2 : w, ch = a & 2 ? h / 2 : h
      let top = 0
      for (const [kx, ky] of [[x, y], [x + w - cw, y + h - ch]]) {
        const r = this.smooth.remainderParts(kx, ky, cw, ch)
        if (r === null) return null
        top = Math.max(top, r)
      }
      return top
    }
    const tau = this.tau, r = rest(axes)
    if (r === null || this.smooth.tolerance(tau, 1, r).tolerance >= tau / 2) return axes
    let best = axes, least = Infinity
    for (const a of [1, 2, 3]) {
      const ra = rest(a)
      if (ra !== null && ra < least) best = a, least = ra
    }
    return best
  }

  // A leaf's error bound from the values already known around it (no
  // evaluation), where the smoothness is given (r = K·L⁵): the least-squares
  // quartic over up to 33 points (FIT_POINTS: its centre, corners, side
  // midpoints and interior points, and its vertices' stencil nodes; leaf
  // units u, v ∈ [−½, ½]). Its quartic coefficients ĉ_k = W_k·f are exact on
  // quartics, so within β_k·K·L⁵ of the Taylor quartic's (β_k = Σ_i |W_ki|·
  // |x_i|₁⁵/120: f = T4 + R, |R| ≤ K·|x|₁⁵/120); the fan's error on
  // u^(4−k)v^k is at most FIT_SUP[k], and on R within δ_T·K·L⁵, so
  //   e ≤ Σ s_k·(|ĉ_k| + β_k·K·L⁵) + δ_T·K·L⁵ + (1 + G)·B, G = Σ s_k‖W_k‖₁,
  // B the roughness (A1). (The fan's patches are exact on cubics: its
  // error is its quartic part's, plus the remainder's.)
  fitBound(x, y, w, h, r, B, kappa = null, tail = null) {
    const cx = x + w / 2, cy = y + h / 2, sampler = this.sampler, F = this.fitValues
    // (Which points are known: the fit's weights depend on that alone, kept
    // per set.)
    let mask = 0, n = 0
    for (let k = 0; k < FIT_POINTS.length; k++) {
      const [u, v] = FIT_POINTS[k], f = sampler.peek(cx + u * w, cy + v * h)
      if (f !== undefined && finite(f)) mask += 2 ** k, F[n++] = f
    }
    if (n < FIT_TERMS.length) return false
    let fit = FITS.get(mask)
    if (fit === undefined) FITS.set(mask, fit = SurfaceBuilder.#fitWeights(mask, n))
    if (fit === null) return false
    const {W, beta, g, parts} = fit
    let e = 0, G = 0
    for (let q = 0; q < 5; q++) {
      let c = 0
      for (let k = 0; k < n; k++) c += W[q * n + k] * F[k]
      let b = beta[q]
      if (kappa) {
        b = 0
        for (let a = 0; a <= 5; a++) b += parts[6 * q + a] * kappa[5 - a]
      }
      e += FIT_SUP[q] * (Math.abs(c) + b * r)
      G += FIT_SUP[q] * g[q]
    }
    // (tail: the remainder's share of the true error, at run time, else δ_T·r.)
    if (tail) {
      e += (1 + G) * B
      return e <= this.tau && e + tail() <= this.tau
    }
    e += this.smooth.delta.T * r + (1 + G) * B
    return e <= this.tau
  }

  // fitBound()'s weights for the points in `mask` (n of them): the quartic
  // coefficients' rows W (5 × n), β_k and ‖W_k‖₁, and β_k per partial
  // (parts: Σ_i |W_ki|·C(5, a)·|u_i|^a·|v_i|^(5−a)/120, a = 0…5); null
  // where the normal equations are singular.
  static #fitWeights(mask, n) {
    const U = []
    for (let k = 0; k < FIT_POINTS.length; k++) if (Math.floor(mask / 2 ** k) % 2) U.push(FIT_POINTS[k])
    // The normal equations (15 × 15).
    const A = U.map(([u, v]) => FIT_TERMS.map(([a, b]) => u ** a * v ** b))
    const M = FIT_TERMS.map((_, i) => FIT_TERMS.map((_, j) => { let t = 0; for (let k = 0; k < n; k++) t += A[k][i] * A[k][j]; return t }))
    const inv = SurfaceBuilder.#invert(M)
    if (!inv) return null
    const W = new Float64Array(5 * n), beta = new Float64Array(5), g = new Float64Array(5), parts = new Float64Array(30)
    for (let q = 0; q < 5; q++) {
      const i = 10 + q
      for (let k = 0; k < n; k++) {
        let wk = 0
        for (let j = 0; j < 15; j++) wk += inv[i][j] * A[k][j]
        W[q * n + k] = wk
        const du = Math.abs(U[k][0]), dv = Math.abs(U[k][1])
        beta[q] += Math.abs(wk) * (du + dv) ** 5 / 120
        g[q] += Math.abs(wk)
        for (let a = 0; a <= 5; a++) parts[6 * q + a] += Math.abs(wk) * BINOMIAL5[a] * du ** a * dv ** (5 - a) / 120
      }
    }
    return {W, beta, g, parts}
  }

  // Whether a leaf's fan (its pieces P, the centre first) has each side
  // split into 1, 2 or 4 equal segments: the fans FIT_SUP and SARD_DELTA
  // are over.
  static #quarterFan(patches, w, h) {
    for (const {P} of patches) {
      const dx = Math.abs(P[2][0] - P[1][0]), dy = Math.abs(P[2][1] - P[1][1]), l = dx ? dx / w : dy / h
      if (l !== 1 && l !== .5 && l !== .25) return false
    }
    return true
  }

  // The inverse of a symmetric positive matrix (Gauss–Jordan), or null if
  // it is singular to rounding.
  static #invert(M) {
    const n = M.length, a = M.map((row, i) => [...row, ...row.map((_, j) => +(i === j))])
    for (let c = 0; c < n; c++) {
      let p = c
      for (let q = c + 1; q < n; q++) if (Math.abs(a[q][c]) > Math.abs(a[p][c])) p = q
      if (!(Math.abs(a[p][c]) > 1e-12 * Math.abs(a[0][0]))) return null
      ;[a[c], a[p]] = [a[p], a[c]]
      const d = a[c][c]
      for (let j = 0; j < 2 * n; j++) a[c][j] /= d
      for (let q = 0; q < n; q++) if (q !== c && a[q][c]) { const f = a[q][c]; for (let j = 0; j < 2 * n; j++) a[q][j] -= f * a[c][j] }
    }
    return a.map(row => row.slice(n))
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

  // Whether a leaf w × h is outside the domain: one constraint above twice
  // its curvature (the largest miss of a midpoint from its ends' mean, along
  // the 8 lines of the 9 points: corners, side midpoints, centre) at all 9
  // points, so (to second order) on the whole leaf. If not, marks it inside
  // where every constraint is below minus twice its curvature at all its
  // known points (a point where the domain is unknown, a failure of the
  // field, is the cutter's: such a leaf is never outside).
  #outsideDomain(node, x, y, w, h) {
    const G = []
    for (let j = 0; j <= 2; j++) for (let i = 0; i <= 2; i++) G.push(this.#domainAt(x + i * w / 2, y + j * h / 2))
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

  // What a leaf's own patches get wrong at the midpoints of its sides'
  // segments, times EDGE_PEAK (Hermite edges).
  sideMidpoints(own, x, y, w, h, near) {
    let residual = 0
    for (let side = 0; side < 4; side++) {
      const edge = this.mesh.gridEdgePoints(x, y, w, h, side)
      for (let j = 0; j + 1 < edge.length; j++) {
        const mx = (edge[j][0] + edge[j + 1][0]) / 2, my = (edge[j][1] + edge[j + 1][1]) / 2
        if (near(mx, my)) continue
        const value = SurfaceBuilder.valueOf(own.patches, mx, my), f = this.sampler.value(mx, my, 'vertex')
        if (finite(value) && finite(f)) residual = Math.max(residual, EDGE_PEAK * Math.abs(f - value))
      }
    }
    return residual
  }

  // A leaf's parent's rectangle and split axes [x, y, w, h, axes] (the
  // start grid's root: the leaf itself, both).
  parentRect(node, x, y, w, h, parentNode) {
    if (parentNode < 0) return [x, y, w, h, 3]
    const axes = this.mesh.axes(parentNode), i = node - this.mesh.first(parentNode)
    if (axes === 3) return [i & 1 ? x - w : x, i & 2 ? y - h : y, 2 * w, 2 * h, 3]
    if (axes === 1) return [i ? x - w : x, y, 2 * w, h, 1]
    return [x, i ? y - h : y, w, 2 * h, 2]
  }

  // Which axes to split a failing leaf in (1: x, 2: y, 3: both); from: the
  // axes of the split that made it. Its error at its 24 lattice points (as
  // lookahead()'s: its children's centres, side points and the centres'
  // neighbours at a quarter of a child), signed, and the same for each
  // quartic monomial in its own units u = (x − cx)/w, v = (y − cy)/h: the
  // least-squares quartic q = Σ c_k u^(4−k) v^k, its error E = Σ s_k|c_k|
  // (MONO_SUP), E_x and E_y after a split in x (c_k/2^(4−k)) or in y
  // (c_k/2^k). Both where q explains less than AXIS_EXPLAINED of the errors
  // (a feature, a singular point). Then (axesFrom()):
  // - a trusted rate (the quartic regime): the split of least predicted
  //   cost (cheapest()), one axis only where its pure term also exceeds the
  //   others by AXIS_RATIO (near a singular point the cross terms mislead
  //   the model);
  // - else (the fit's scaling not to be extrapolated): one axis where the
  //   field itself is 1-D at this scale up to a term linear in the other
  //   axis (its mixed difference across the quarters and its curvature
  //   along the other axis, ×16 from the quarter's h/8 step to h/2, both ≤
  //   τ/PRED_MARGIN: a split in the other axis would save no child) and the
  //   children would still fail; or on a chain: one axis where its pure term
  //   exceeds the others by CONVERGENCE (by AXIS_RATIO where the parent was
  //   split in that axis alone) and, starting, its children would still
  //   fail.
  axes(x, y, w, h, own, untrusted, from) {
    const sampler = this.sampler, cx = x + w / 2, cy = y + h / 2, hw = w / 2, hh = h / 2, qx = hw / 4, qy = hh / 4, points = []
    for (const [i, j] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      const px = x + hw / 2 + i * hw, py = y + hh / 2 + j * hh
      points.push([px, py], [[x + hw, y], [x, y + hh], [x + w, y + hh], [x + hw, y + h]][i + 2 * j], [px + qx, py], [px - qx, py], [px, py + qy], [px, py - qy])
    }
    const e = [], fv = []
    for (const [px, py] of points) {
      const f = sampler.value(px, py, 'interior'), a = SurfaceBuilder.valueOf(own.patches, px, py)
      fv.push(f)
      if (!finite(f) || !finite(a)) return 3
      e.push(f - a)
    }
    // The monomials' rows and their normal matrix's inverse depend on the
    // fan's shape in its own units only: kept per shape (most are plain).
    const shape = own.patches.map(({P}) => P.map(([px, py]) => (px - x) / w + ',' + (py - y) / h).join(';')).join('|')
    let fit = SurfaceBuilder.#fits.get(shape)
    if (!fit) {
      fit = SurfaceBuilder.#monomialFit(own, points, x, y, w, h)
      if (!fit) return 3
      if (SurfaceBuilder.#fits.size < 4096) SurfaceBuilder.#fits.set(shape, fit)
    }
    // (The leaf's rectangle, for the cost model's tolerance under K.)
    this.axisRect = [x, y, w, h]
    return this.axesFrom(fit.rows, fit.inv, e, fv, untrusted, from)
  }

  static #fits = new Map()

  // Each quartic monomial's error on a fan (its own patches through the
  // monomial's Hermite data) at the points: rows, and the inverse of their
  // normal matrix (null where singular); null if a point is on no patch.
  static #monomialFit(own, points, x, y, w, h) {
    const cx = x + w / 2, cy = y + h / 2
    const mono = (px, py) => { const u = (px - cx) / w, v = (py - cy) / h; return [u ** 4, u ** 3 * v, u * u * v * v, u * v ** 3, v ** 4] }
    const grad = (px, py) => {
      const u = (px - cx) / w, v = (py - cy) / h
      return [[4 * u ** 3 / w, 3 * u * u * v / w, 2 * u * v * v / w, v ** 3 / w, 0], [0, u ** 3 / h, 2 * u * u * v / h, 3 * u * v * v / h, 4 * v ** 3 / h]]
    }
    const fan = own.patches.map(({P}) => ({P, cs: [0, 1, 2, 3, 4].map(k => {
      const D = P.map(p => { const m = mono(...p), g = grad(...p); return [m[k], g[0][k], g[1][k]] })
      const c = BezierTriangle.controls(P, D), [l0, l1, l2] = INTERIOR
      BezierTriangle.through(c, l0, l1, l2, mono(l0 * P[0][0] + l1 * P[1][0] + l2 * P[2][0], l0 * P[0][1] + l1 * P[1][1] + l2 * P[2][1])[k])
      return c
    })}))
    const rows = [], l = [0, 0, 0]
    for (const [px, py] of points) {
      let row = null
      for (const {P, cs} of fan) {
        BezierTriangle.barycentric(P[0][0], P[0][1], P[1][0], P[1][1], P[2][0], P[2][1], px, py, l)
        if (l[0] >= -1e-9 && l[1] >= -1e-9 && l[2] >= -1e-9) { const m = mono(px, py); row = cs.map((c, k) => m[k] - BezierTriangle.evaluate(c, l[0], l[1], l[2])); break }
      }
      if (!row) return null
      rows.push(row)
    }
    return {rows, inv: invert([0, 1, 2, 3, 4].map(i => [0, 1, 2, 3, 4].map(j => rows.reduce((t, r) => t + r[i] * r[j], 0))))}
  }

  // The axis choice (see axes()) from the fit's rows, their normal matrix's
  // inverse, the lattice errors e and the field's values fv there.
  axesFrom(rows, inv, e, fv, untrusted, from) {
    if (!inv) return 3
    const b = [0, 1, 2, 3, 4].map(i => rows.reduce((t, r, n) => t + r[i] * e[n], 0)), c = [0, 1, 2, 3, 4].map(i => inv[i].reduce((t, m, j) => t + m * b[j], 0))
    let misfit = 0, size = 0
    rows.forEach((r, n) => { misfit = Math.max(misfit, Math.abs(r.reduce((t, rk, k) => t + rk * c[k], 0) - e[n])); size = Math.max(size, Math.abs(e[n])) })
    this.stats.axisFits++
    let E = 0, Ex = 0, Ey = 0
    for (let k = 0; k < 5; k++) { const a = MONO_SUP[k] * Math.abs(c[k]); E += a; Ex += a / 2 ** (4 - k); Ey += a / 2 ** k }
    if (!(misfit <= AXIS_EXPLAINED * size)) return 3
    const a0 = MONO_SUP[0] * Math.abs(c[0]), a4 = MONO_SUP[4] * Math.abs(c[4]), tol = this.smooth ? this.tau : this.tolerance
    if (!untrusted) {
      const k = SurfaceBuilder.cheapest(c, tol, this.smooth ? this.#axisTolerance() : null)
      return k === 1 && AXIS_RATIO * (E - a0) <= a0 || k === 2 && AXIS_RATIO * (E - a4) <= a4 ? k : 3
    }
    // The quarters' centres are fv[6q] (q = i + 2j), their neighbours along
    // x fv[6q + 2, 3], along y fv[6q + 4, 5].
    const t = tol / PRED_MARGIN, mixed = Math.abs(fv[18] - fv[12] - fv[6] + fv[0])
    let curveX = 0, curveY = 0
    for (let n = 0; n < 24; n += 6) {
      curveY = Math.max(curveY, Math.abs(fv[n + 4] - 2 * fv[n] + fv[n + 5]))
      curveX = Math.max(curveX, Math.abs(fv[n + 2] - 2 * fv[n] + fv[n + 3]))
    }
    if (mixed <= t && 16 * curveY <= t && a0 >= a4 && tol < ONE_AXIS_MARGIN * Ex) return 1
    if (mixed <= t && 16 * curveX <= t && a4 > a0 && tol < ONE_AXIS_MARGIN * Ey) return 2
    if ((from === 1 ? AXIS_RATIO : CONVERGENCE) * (E - a0) <= a0 && (from === 1 || tol < ONE_AXIS_MARGIN * Ex)) return 1
    if ((from === 2 ? AXIS_RATIO : CONVERGENCE) * (E - a4) <= a4 && (from === 2 || tol < ONE_AXIS_MARGIN * Ey)) return 2
    return 3
  }

  // The split of least predicted cost (in field evaluations) of the subtree
  // under a failing leaf whose quartic part is q = Σ c_k u^(4−k) v^k (its
  // own units). After i splits in x and j in y a node's error is E(i, j) =
  // Σ s_k|c_k| 2^(−(4−k)i − kj); it is accepted when margin·E ≤ τ, its
  // acceptance's certified margin: PRED_MARGIN for a child of a split in
  // both axes (the trusted prediction), ONE_AXIS_MARGIN for one of a
  // one-axis split (measured); it costs COST_QUAD or COST_ONE; a failing
  // node is split the cheapest way. Ties (an isotropic q: always) go to both
  // axes. tolAt(i, j), where given, is the node's tolerance after i and j
  // splits (under K: τ less its remainder, #axisTolerance()), else tol.
  static cheapest(c, tol, tolAt = null) {
    const a = c.map((ck, k) => MONO_SUP[k] * Math.abs(ck)), memo = new Map()
    const err = (i, j) => a.reduce((t, ak, k) => t + ak * 2 ** (-((4 - k) * i + k * j)), 0)
    const cost = (i, j, one) => {
      const key = (i * 64 + j) * 2 + one
      let v = memo.get(key)
      if (v !== undefined) return v
      const own = one ? COST_ONE : COST_QUAD
      if ((one ? ONE_AXIS_MARGIN : PRED_MARGIN) * err(i, j) <= (tolAt ? tolAt(i, j) : tol) || i + j > 2 * AXIS_DEPTH) v = own
      else v = own + Math.min(...split(i, j))
      memo.set(key, v)
      return v
    }
    const split = (i, j) => [4 * cost(i + 1, j + 1, 0), 2 * cost(i + 1, j, 1), 2 * cost(i, j + 1, 1)]
    const [q, x, y] = split(0, 0)
    if (x < q && x <= y) return 1
    if (y < q && y < x) return 2
    return 3
  }

  // A leaf's patches' corners [x, y] (cut and jump points among them).
  static *#corners(own) {
    for (const {P} of own.patches) yield* P
  }

  // A bound on a leaf's patches' Lebesgue constant for value noise (see
  // FieldSampler.LEBESGUE_BASE): from the largest gradient gain of its
  // corners, in half leaf sizes. A cut point's: its forward differences'
  // step; a jump point's: the small step's.
  lebesgue(own, w, h) {
    const size = Math.max(w, h)
    const sampler = this.sampler
    let g = 0
    for (const p of SurfaceBuilder.#corners(own)) {
      if (!Number.isInteger(p[0]) || !Number.isInteger(p[1])) {
        const hc = this.cutter.cutStepAt(p[0], p[1]), cg = hc ? size / hc : 1 / sampler.ratio
        if (cg > g) g = cg
        continue
      }
      const v = sampler.slot(p[0], p[1])
      if (v < 0) continue
      for (const axis of [1, 2]) {
        const gi = sampler.gain(v, axis) * (axis === 1 ? w : h) / 2
        if (gi > g) g = gi
      }
    }
    return FieldSampler.LEBESGUE_BASE + FieldSampler.LEBESGUE_SLOPE * g
  }

  // The field's roughness at a leaf (FieldSampler.localNoise()): at its
  // parent's centre (a corner of the leaf, a data point), step STEP_RATIO
  // times the parent's size: the same points for the four siblings.
  localNoise(pr) {
    return this.sampler.localNoise(pr[0] + pr[2] / 2, pr[1] + pr[3] / 2, FieldSampler.STEP_RATIO * Math.min(pr[2], pr[3]))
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
  noiseConfirmed(pr, sigma, limit = NOISE_LIMIT) {
    const p = Math.min(pr[2], pr[3]), threshold = this.tau / (limit * (1 + LEBESGUE_MIN) * FieldSampler.NOISE_SPREAD)
    const h = Math.max(FieldSampler.NOISE_STEP * this.N, FieldSampler.STEP_RATIO * p * Math.cbrt(SMOOTH_SHARE * threshold / sigma))
    return this.sampler.localNoise(pr[0] + pr[2] / 2, pr[1] + pr[3] / 2, h, true) >= 2 * SMOOTH_SHARE * threshold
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
  checked(own, parent, x, y, w, h, near) {
    const sampler = this.sampler, vertices = []
    for (const {P} of own.patches) for (const p of P) {
      if (!Number.isInteger(p[0]) || !Number.isInteger(p[1])) continue
      const v = sampler.slot(p[0], p[1])
      if (v >= 0 && sampler.blind(v)) return false
      if (v >= 0) vertices.push([p, v])
    }
    const pts = own.points, [l0, l1, l2] = INTERIOR, data = this.pointSets[0].clear(), pp = parent.patches
    for (let i = 0; i < pp.length; i += STRIDE) {
      for (let k = 0; k < 3; k++) data.add(pp[i + 2 * k], pp[i + 2 * k + 1])
      data.add(l0 * pp[i] + l1 * pp[i + 2] + l2 * pp[i + 4], l0 * pp[i + 1] + l1 * pp[i + 3] + l2 * pp[i + 5])
    }
    let compared = false
    for (let i = 0; i < pts.length; i++) {
      const [qx, qy, f] = pts[i]
      if (near(qx, qy)) compared = true
      else if (i % 4 === 0 && !finite(f) && !finite(sampler.value(qx, qy, 'interior'))) return false
      else if (!compared && finite(f) && !data.has(qx, qy) && finite(SurfaceBuilder.recordValue(parent, qx, qy))) compared = true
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
    const cx = x + w / 2, cy = y + h / 2, jump = own.chords.some(c => c.jump), budget = tol / 8, done = this.pointSets[1].clear()
    for (const [p, v] of vertices) {
      if (done.has(p[0], p[1]) || !(sampler.cellSize(v, 1) < w || sampler.cellSize(v, 2) < h) || !(!jump && (sampler.step(v, 1) || sampler.step(v, 2)) || Math.max(sampler.gap(v, 0) * w, sampler.gap(v, 1) * h) > budget)) continue
      done.add(p[0], p[1])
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
  untrustedAccepted(own, parent, x, y, w, h, pr, near, predicted, within, surplus) {
    const s = this.stats, before = s.evaluations, tol = this.tolerance
    if (this.residual(own, parent, x, y, w, h, pr, near) > tol || CONVERGENCE * predicted > tol && SPOKE_MARGIN * this.spokes(own, x, y, w, h, near) > tol) return false
    // (A fan split by its sibling: SPLIT_LOOK_MARGIN.)
    const ok = this.untrustedWithin(own, x, y, w, h, within, surplus, this.innerSplit(own, x, y, w, h, pr) ? SPLIT_LOOK_MARGIN : UNTRUSTED_MARGIN)
    if (ok) { s.vetoed++; s.vetoEvaluations += s.evaluations - before }
    return ok
  }

  // Whether an untrusted leaf's error, measured at its children's points, is
  // within the limit: the smooth part's error up to UNTRUSTED_MARGIN times
  // what is measured, plus its roughness, UNTRUSTED_MARGIN + 1 times B
  // (`within`: decide()'s test).
  untrustedWithin(own, x, y, w, h, within, surplus, margin = UNTRUSTED_MARGIN) {
    return within(margin * this.measured(own, x, y, w, h, surplus, margin), margin + 1, this.limit())
  }

  // How many times a leaf's roughness B must fit in the tolerance for the
  // measured acceptance it falls back on to pass on noise alone (see
  // NOISE_LIMIT): 5, or 11.6 on a fan with an inner side split; on a
  // one-axis child, its cheap set's margin's (4.0 to 7.7), else 6.6 (11.6
  // with an inner split).
  noiseLimit(own, x, y, w, h, pr) {
    // (A one-axis child: the margin of the path that would accept it.)
    if (pr[4] !== 3) return pureNoise(this.cheapMargin(x, y, w, h, pr) || (this.innerSplit(own, x, y, w, h, pr) ? ONE_AXIS_SPLIT_MARGIN : ONE_AXIS_MARGIN))
    return pureNoise(this.innerSplit(own, x, y, w, h, pr) ? SPLIT_LOOK_MARGIN : UNTRUSTED_MARGIN)
  }

  // A one-axis child's frame in the LP's (docs/proofs/aniso): u across the
  // split (0 at the parent's side, 1 at the sibling's), v along it; its
  // sides in the order v = 0, u = 1, v = 1, u = 0, and the point at (u, v).
  cheapFrame(x, y, w, h, pr) {
    const ax = pr[4], lo = ax === 1 ? x === pr[0] : y === pr[1]
    const sides = ax === 1 ? (lo ? [0, 1, 2, 3] : [0, 3, 2, 1]) : (lo ? [3, 2, 1, 0] : [3, 0, 1, 2])
    const at = ax === 1 ? (lo ? (u, v) => [x + u * w, y + v * h] : (u, v) => [x + (1 - u) * w, y + v * h]) : (lo ? (u, v) => [x + v * w, y + u * h] : (u, v) => [x + v * w, y + (1 - u) * h])
    return {sides, at}
  }
  // Its configuration (per side its finer vertices: 0 none, 1 the midpoint,
  // 2 the quarters; canonical up to the mirror in v) and the cheap set's
  // margin for it (CHEAP_MARGINS); 0 where not tabled.
  cheapMargin(x, y, w, h, pr) {
    if (pr[4] === 3) return 0
    const {sides} = this.cheapFrame(x, y, w, h, pr), ls = []
    for (const side of sides) {
      const e = this.mesh.gridEdgePoints(x, y, w, h, side), n = e.length - 2, vertical = side === 1 || side === 3
      const f = e.slice(1, -1).map(p => vertical ? (p[1] - y) / h : (p[0] - x) / w).sort((a, b) => a - b)
      if (n === 0) ls.push(0)
      else if (n === 1 && f[0] === .5) ls.push(1)
      else if (n === 3 && f[0] === .25 && f[1] === .5 && f[2] === .75) ls.push(2)
      else return 0
    }
    const a = ls.join(''), b = [ls[2], ls[1], ls[0], ls[3]].join(''), m = CHEAP_MARGINS.get(a < b ? a : b)
    return m ?? 0
  }
  // The one-axis child's error at CHEAP_POINTS (those not near a cut);
  // Infinity where undefined.
  cheapMeasured(own, x, y, w, h, pr, near) {
    const {at} = this.cheapFrame(x, y, w, h, pr), sampler = this.sampler
    let e = 0
    for (const [u, v] of CHEAP_POINTS) {
      const [qx, qy] = at(u, v)
      if (near(qx, qy)) continue
      const value = SurfaceBuilder.valueOf(own.patches, qx, qy)
      if (!finite(value)) return Infinity
      const f = sampler.value(qx, qy, 'interior')
      if (!finite(f)) return Infinity
      e = Math.max(e, Math.abs(f - value))
    }
    return e
  }

  // Whether a side the leaf shares with a sibling carries a finer vertex
  // (the sibling split): see SPLIT_LOOK_MARGIN.
  innerSplit(own, x, y, w, h, pr) {
    // (The sides shared with a sibling: per axis the parent split.)
    const sx = pr[4] & 1 ? (x > pr[0] ? x : x + w) : NaN, sy = pr[4] & 2 ? (y > pr[1] ? y : y + h) : NaN
    for (const {P} of own.patches) for (const [qx, qy] of P) {
      if (qx === sx && qy > y && qy < y + h || qy === sy && qx > x && qx < x + w) return true
    }
    return false
  }

  // A cell's plain fan (its centre and corners, whatever its neighbours),
  // packed for its record ({corners: 5 × [x, y, f, ∂x, ∂y], c: 4 centre
  // controls}); null where its data is undefined. Its children's surplus is
  // measured on it too (see PRED_MARGIN): its interior points are the
  // children's inner side midpoints, which residual() samples anyway.
  plainPatches(x, y, w, h) {
    const sampler = this.sampler, step = this.cutter.noiseStep(Math.min(w, h), sampler.local)
    const k = [[x + w / 2, y + h / 2], [x, y], [x + w, y], [x + w, y + h], [x, y + h]], c = []
    const D = k.map(p => sampler.vertex(p[0], p[1], w, h, step))
    for (let i = 0; i < 4; i++) {
      const j = [0, 1 + i, 1 + (i + 1) % 4], PD = j.map(m => D[m])
      if (!PD.every(d => finite(d[0]))) return null
      c.push(this.patch({P: j.map(m => k[m]), D: PD, J: 0}).c[9])
    }
    const vd = sampler.vd
    return {corners: k.map((p, m) => [p[0], p[1], D[m][0], D[m][1], D[m][2]]), slots: D.map(d => d.buffer === vd.buffer ? d.byteOffset / 24 : -1), c}
  }

  // The tolerance less the noise (for a leaf's error measured at points).
  limit() {
    return this.tolerance - this.stats.noise * (1 + 1 / (3 * this.sampler.ratio))
  }

  // A leaf's error measured at its children's data points (Infinity where
  // one is undefined): their vertices, then their interior points unless the
  // vertices' error is within the limit with the margin doubled (8 points,
  // none inside the children's patches).
  measured(own, x, y, w, h, surplus = 0, margin = UNTRUSTED_MARGIN) {
    const a = this.lookahead(own, x, y, w, h, false)
    if (a === null) return Infinity
    // (The vertices alone are blind to xy(x² − y²): not where their error
    // fell LOOK_DROP below the surplus, docs/bezier-surface-constants.md
    // §3.5.)
    if (2 * margin * a <= this.limit() && !(a < LOOK_DROP * surplus)) return a
    const b = this.lookahead(own, x, y, w, h, true)
    return b === null ? Infinity : Math.max(a, b)
  }

  // The largest error of a leaf's patches at its children's points: the 4
  // child edge midpoints and 4 child centres (vertices), then (interior) the
  // 16 child interior points. Values only, sampled for the children anyway.
  // null where undefined.
  lookahead(own, x, y, w, h, interior) {
    const hw = w / 2, hh = h / 2, qx = hw / 4, qy = hh / 4, points = []
    for (const [i, j] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      const cx = x + hw / 2 + i * hw, cy = y + hh / 2 + j * hh
      if (interior) points.push([cx + qx, cy], [cx - qx, cy], [cx, cy + qy], [cx, cy - qy])
      else points.push([cx, cy], [[x + hw, y], [x, y + hh], [x + w, y + hh], [x + hw, y + h]][i + 2 * j])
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
  measuredFailing(own, parent, x, y, w, h, pr, surplus, within) {
    const s = this.stats, before = s.evaluations, limit = this.limit(), split = this.innerSplit(own, x, y, w, h, pr)
    let error = this.lookahead(own, x, y, w, h, false)
    if (error !== null && LOOK_MARGIN * error <= limit && (split || error < LOOK_DROP * surplus || VERTEX_MARGIN * error > limit)) {
      const inner = this.lookahead(own, x, y, w, h, true)
      error = inner === null ? null : Math.max(error, inner)
    }
    // The margin holds where the leaf's residual is its leading (quartic)
    // term's: then it shrank from the parent's by about 1/16 (LOOK_RATE).
    // A fan split by its sibling: SPLIT_LOOK_MARGIN, and its residual.
    const margin = split ? SPLIT_LOOK_MARGIN : LOOK_MARGIN
    const failing = error === null || error > LOOK_RATE * surplus || !within(margin * error, margin + 1, limit) ||
      split && this.residual(own, parent, x, y, w, h, pr, () => false) > this.tolerance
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
      mesh.refine((node, x, y, w, h, depth, parent) => {
        if (!mesh.isLeaf(node)) return false
        if (node >= this.nodeCapacity) this.#growNodes()
        const level = Math.log2(this.N / Math.min(w, h))
        if (level > stats.maxDepth) stats.maxDepth = level
        const signature = this.#signature(this.fan(x, y, w, h))
        if (this.signature[node] === signature) return false
        flags[node] &= ~(UNRESOLVED | NOISY | OUTSIDE | CURVE_LEAF | CERTIFIED)
        const axes = this.decide(node, x, y, w, h, depth, parent)
        if (axes) {
          this.outCount[node] = 0
          splits++
          return axes
        }
        // The fan as decided on: its own surface has estimated its vertices
        // for its size (taken before, every new leaf would be decided again).
        this.signature[node] = this.#signature(this.fan(x, y, w, h))
        this.#output(node, x, y, w, h, this.own)
        return false
      })
      // A leaf accepted before a neighbour sharing a vertex was found
      // noise-limited rests on its data (σ recorded there): decided again
      // (its acceptance fails; split, or unresolved below the resolution).
      // Once: its clipped patches may not rest on the vertex after all.
      if (!splits) mesh.walk((node, x, y, w, h, depth, parent) => {
        if (!mesh.isLeaf(node)) return true
        if (flags[node] & (UNRESOLVED | AGAIN | OUTSIDE) || !this.signature[node]) return true
        const own = {patches: this.fan(x, y, w, h).map(P => ({P}))}, {recorded} = sampler.suspect(SurfaceBuilder.#corners(own))
        if (recorded > 0 && this.noiseLimit(own, x, y, w, h, this.parentRect(node, x, y, w, h, parent)) * (1 + this.lebesgue(own, w, h)) * FieldSampler.NOISE_SPREAD * recorded >= this.tolerance) {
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
    mesh.walk((node, x, y, w, h) => {
      if (!mesh.isLeaf(node)) return true
      stats.leaves++
      stats.aspect = Math.max(stats.aspect, w / h, h / w)
      const signature = this.#signature(this.fan(x, y, w, h))
      if (flags[node] & STALE || signature !== this.signature[node]) {
        this.signature[node] = signature
        const fan = flags[node] & OUTSIDE ? null : this.surface(x, y, w, h, this.ruler(node, x, y, w, h))
        this.#output(node, x, y, w, h, fan ?? SurfaceBuilder.#empty(this.fan(x, y, w, h)))
        // (Written from data other than it was decided on: not certified.)
        flags[node] &= ~CERTIFIED
      }
      // Under the smoothness given: the leaves accepted, those certified.
      if (this.smooth && !(flags[node] & (UNRESOLVED | OUTSIDE))) {
        stats.accepted++
        if (flags[node] & CERTIFIED) stats.certified++
      }
      if (flags[node] & UNRESOLVED) {
        unresolved++
        // Their area, in units² (each leaf's size squared).
        const a = this.ruler(node, x, y, w, h).area(w, h) ** 2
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
    release(this.rulerValue, this.rulerAt, this.signature, this.recordAt, this.records, this.recordPatches)
    this.cutter = this.rulerValue = this.rulerAt = this.signature = this.recordAt = this.records = this.recordInts = this.recordShorts = this.recordPatches = null
    const data = this.#pack()
    this.sampler.release()
    release(this.flags, this.outFirst, this.outCount, this.mesh.children)
    this.sampler = this.flags = this.outFirst = this.outCount = this.mesh = null
    return data
  }

  #growNodes() {
    const n = Math.max(1 << 12, Math.ceil(this.mesh.nodes * 1.25))
    for (const a of [this.flags, this.signature, this.outFirst, this.outCount, this.recordAt]) ensure(a, n)
    if (!this.plain) ensure(this.rulerAt, n), ensure(this.rulerValue, n)
    this.nodeCapacity = n
  }

  // A fan's signature: its length and its side points' vertex cell sizes
  // (each a power of two: its exponent), hashed to 53 bits, never 0.
  #signature(fan) {
    const sampler = this.sampler
    let h1 = 0x811c9dc5 ^ fan.length, h2 = Math.imul(fan.length + 1, 0x9e3779b1)
    for (const T of fan) {
      const v = sampler.slot(T[1][0], T[1][1]), c = v < 0 ? 0 : sampler.vsize[2 * v] + 1 + 64 * sampler.vsize[2 * v + 1]
      h1 = Math.imul(h1 ^ c, 16777619)
      h2 = Math.imul(h2 ^ (c + 0x5bd1e995), 0x85ebca6b) ^ (h2 >>> 13)
    }
    return (h1 >>> 0) * 2097152 + ((h2 >>> 0) & 0x1fffff) + 1
  }

  // Calls visit(node) for each leaf whose closed cell holds grid point (x,
  // y) (across the periodic seam too).
  #leavesAt(x, y, visit) {
    const mesh = this.mesh, N = this.N
    const walk = (node, cx, cy, w, h) => {
      if (x < cx || x > cx + w || y < cy || y > cy + h) return
      if (mesh.isLeaf(node)) { visit(node); return }
      for (const [k, kx, ky, kw, kh] of KdMesh.kids(mesh.children[node], cx, cy, w, h)) walk(k, kx, ky, kw, kh)
    }
    if (this.periodicX) x = ((x % N) + N) % N
    walk(0, 0, 0, N, N)
    if (this.periodicX && x === 0) walk(0, -N, 0, N, N)
  }

  // A leaf's storage charge ρ: a bound on |at() − the surface certified|
  // over the leaf, at() reading the data as #pack() stores it; and whether
  // its vertices' data is stored fine (where Float32 would charge more than
  // FINE_SHARE of the tolerance; a vertex fine for one leaf is for all).
  // Values are stored relative to the offset (the first value seen) as
  // Float32 pairs; a vertex's gradient as a Float32 each (a pair, fine), an
  // off-grid point's as pairs, its position relative to the leaf as a
  // Float32, a centre as a Float32 residual from the prediction
  // BezierTriangle.storedPrediction() makes from the data as read. Per
  // piece (ρ: the leaf's largest):
  // - its controls: the stored piece's less the certified ones, bounded per
  //   channel (a vertex's data may yet be stored fine: its error only
  //   falls). Bernstein bases are ≥ 0 and sum to 1, so their largest
  //   difference Δ bounds the values' (s³·Δ where at() reads the piece
  //   beyond it, s ≥ Σ|λ| there: rounding, SELECT; an extension's fan
  //   triangle);
  // - its geometry: an off-grid corner read moves by δ; the stored piece
  //   over its triangle is the certified one over the affine image, each
  //   point moved by s·δ at most: s³·G·δ, G the certified piece's gradient
  //   bound (its gradient's control net);
  // - at()'s rounding: its point and barycentrics (backward stable: moved
  //   2^-50 of N and of the leaf), its sums, the offset (generously).
  // Beyond its pieces by up to LOOSE (no piece holding the point: past a
  // cut), at() extrapolates, as before: not part of the surface certified.
  #storageCharge({triangles, patches}, x, y, w, h, curve, ext = null) {
    const vd = this.sampler.vd, fineSlots = this.fineSlots
    let g = this.offset
    if (g === null) {
      for (const {c} of patches) if (finite(c[0])) { g = c[0]; break }
      if (g === null) return {rho: 0, fine: false}
      this.offset = g
    }
    const F = new Float64Array(9), E = new Float64Array(9), sx = [0, 0, 0], sy = [0, 0, 0], diameter = Math.hypot(w, h)
    // A curve leaf's chord pieces (two off-grid corners) are read beyond
    // them, over their fan triangle: their vertices are stored fine (so
    // their stored polynomial is final here).
    const offGridOf = (T, D, piece) => piece.P.reduce((n, p, i) => { const k = T.indexOf(p); return n + (k >= 0 && piece.D[i] === D[k] ? 0 : 1) }, 0)
    const extending = curve && triangles.some(({T, D, pieces}) => pieces.some(piece => offGridOf(T, D, piece) === 2))
    // (A chord piece's slab triangles, by its index.)
    const slabs = ext ? new Map(ext.map(e => [e.k, e.tris])) : null
    const charge = fine => {
      let rho = 0, n = 0
      for (const {T, D, pieces} of triangles) for (const piece of pieces) {
        const c = patches[n++].c, P = piece.P
        let ok = true
        for (let k = 0; k < 10; k++) if (!finite(c[k])) ok = false
        if (!ok) continue
        // Its corners: as read (positions, data) and their errors.
        let delta = 0, offGrid = 0
        for (let i = 0; i < 3; i++) {
          const k = T.indexOf(P[i]), d = piece.D[i], vertex = k >= 0 && d === D[k]
          const rx = (P[i][0] - x) / w, ry = (P[i][1] - y) / h
          sx[i] = vertex ? rx : Math.fround(rx); sy[i] = vertex ? ry : Math.fround(ry)
          if (!vertex) offGrid++, delta = Math.max(delta, Math.hypot((sx[i] - rx) * w, (sy[i] - ry) * h))
          const f = d[0] - g, fn = !vertex || fine || extending || d.buffer === vd.buffer && fineSlots[d.byteOffset / 24] === 1
          F[3 * i] = stored(f, true); F[3 * i + 1] = stored(d[1], fn); F[3 * i + 2] = stored(d[2], fn)
          E[3 * i] = Math.abs(F[3 * i] - f) + U * (Math.abs(f) + Math.abs(d[0]))
          E[3 * i + 1] = Math.abs(F[3 * i + 1] - d[1]); E[3 * i + 2] = Math.abs(F[3 * i + 2] - d[2])
        }
        // Its controls' differences (the edges: value, gradient, edge vector
        // as read; the rounding of the certified controls), then its centre's.
        let delta9 = Math.max(E[0], E[3], E[6]), M = 0
        for (const [k, i, j] of EDGE_CONTROLS) {
          const ex = P[j][0] - P[i][0], ey = P[j][1] - P[i][1], sex = (sx[j] - sx[i]) * w, sey = (sy[j] - sy[i]) * h
          const ax = Math.abs(piece.D[i][1]), ay = Math.abs(piece.D[i][2])
          const e = E[3 * i] + (E[3 * i + 1] * Math.abs(sex) + ax * Math.abs(sex - ex) + E[3 * i + 2] * Math.abs(sey) + ay * Math.abs(sey - ey)) / 3
            + 4 * U * (Math.abs(c[k]) + ax * Math.abs(ex) + ay * Math.abs(ey))
          if (e > delta9) delta9 = e
          M = Math.max(M, Math.abs(c[k] - g) + ax * Math.abs(ex) + ay * Math.abs(ey))
        }
        const pred = BezierTriangle.storedPrediction(F, 0, F, 3, F, 6, (sx[1] - sx[0]) * w, (sy[1] - sy[0]) * h, (sx[2] - sx[0]) * w, (sy[2] - sy[0]) * h, (sx[2] - sx[1]) * w, (sy[2] - sy[1]) * h)
        // (Its residual rounded to Float32: half an ulp, 2^-24 of it, 2^-150
        // below the normal range; its prediction moved by 2·Δ at most, now
        // and as finally stored: 4·Δ.)
        const c9 = c[9] - g, d9 = 2 ** -24 * (Math.abs(c9 - pred) + 4 * delta9) * (1 + 2 ** -20) + 2 ** -149 + 4 * U * (Math.abs(c[9]) + Math.abs(pred))
        const Delta = Math.max(delta9, d9)
        for (let k = 0; k < 10; k++) M = Math.max(M, Math.abs(c[k] - g))
        // Its gradient bound: the control net of ∂x, ∂y over its triangle.
        const x0 = P[0][0], y0 = P[0][1], x1 = P[1][0], y1 = P[1][1], x2 = P[2][0], y2 = P[2][1]
        const det = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0)
        if (!(det !== 0 && finite(det))) continue
        const a1 = (y2 - y0) / det, a2 = -(y1 - y0) / det, b1 = -(x2 - x0) / det, b2 = (x1 - x0) / det
        let gx = 0, gy = 0
        for (const [i0, i1, i2] of GRAD_NET) {
          const d1 = c[i1] - c[i0], d2 = c[i2] - c[i0]
          gx = Math.max(gx, Math.abs(3 * (a1 * d1 + a2 * d2))); gy = Math.max(gy, Math.abs(3 * (b1 * d1 + b2 * d2)))
        }
        const G = Math.hypot(gx, gy) * (1 + 2 ** -40)
        // Over its triangle (at() reads it up to SELECT beyond: Σ|λ| ≤ s).
        const s = 1 + 4 * SELECT, s3 = s * s * s
        let r = s3 * (Delta + G * delta) + 2 ** -40 * (M * s3 + 2 * s * s * G * diameter)
        // A chord piece, read beyond its chord over the slab its certified
        // bound covers (#extensions(): triangles): the stored polynomial
        // and the certified one, each re-expressed over each triangle (its
        // corners' barycentrics in each piece's triangle, as read and as
        // certified), compared there control by control: at the same
        // points, so no geometry term.
        for (const tri of slabs?.get(n - 1) ?? []) {
          const sex = (sx[1] - sx[0]) * w, sey = (sy[1] - sy[0]) * h, sfx = (sx[2] - sx[0]) * w, sfy = (sy[2] - sy[0]) * h, sgx = (sx[2] - sx[1]) * w, sgy = (sy[2] - sy[1]) * h
          const b = [F[0], F[3], F[6], F[0] + (F[1] * sex + F[2] * sey) / 3, F[0] + (F[1] * sfx + F[2] * sfy) / 3, F[3] - (F[4] * sex + F[5] * sey) / 3,
            F[3] + (F[4] * sgx + F[5] * sgy) / 3, F[6] - (F[7] * sfx + F[8] * sfy) / 3, F[6] - (F[7] * sgx + F[8] * sgy) / 3, 0]
          b[9] = pred + Math.fround(c9 - pred)
          const own = c.map(v => v - g), stored = [], exact = []
          let t = 1
          for (const q of tri) {
            stored.push(BezierTriangle.barycentric(x + sx[0] * w, y + sy[0] * h, x + sx[1] * w, y + sy[1] * h, x + sx[2] * w, y + sy[2] * h, q[0], q[1]))
            exact.push(BezierTriangle.barycentric(x0, y0, x1, y1, x2, y2, q[0], q[1]))
          }
          for (const l of [...stored, ...exact]) t = Math.max(t, (Math.abs(l[0]) + Math.abs(l[1]) + Math.abs(l[2])) * (1 + 8 * LOOSE))
          const B = reexpress(b, stored), C = reexpress(own, exact), t3 = t * t * t
          let diff = 0
          for (let k = 0; k < 10; k++) diff = Math.max(diff, Math.abs(B[k] - C[k]))
          // (The re-expression's rounding: 16 roundings of terms up to t³·M;
          // at()'s, as over the piece, Σ|λ| ≤ t.)
          r = Math.max(r, diff + 16 * U * t3 * M + 2 ** -40 * (M * t3 + 2 * t * t * G * diameter))
        }
        r = (r + 2 ** -50 * G * this.N + 2 ** -52 * Math.abs(g)) * (1 + 2 ** -30)
        if (!(r <= rho)) rho = r
      }
      // (Data Float32 cannot hold: no leaf passes.)
      return rho === rho ? rho : Infinity
    }
    const rho = charge(false)
    return rho > FINE_SHARE * this.tau || extending ? {rho: charge(true), fine: true} : {rho, fine: false}
  }

  // A kept leaf's surface as a record in the output pool (in its old place
  // when it fits), Float64 throughout (as certified: #pack() rounds it): its
  // fan's length, its piece count, its off-grid point count; per fan
  // triangle its kind (WHOLE, else its piece count); per piece of a clipped
  // triangle its corners (0…2: the triangle's, its vertex data; 3 + i:
  // off-grid point i); per piece its centre control; per off-grid point its
  // position relative to the leaf (in leaf sizes, as BezierSurface reads
  // it) and data [f, ∂x, ∂y].
  #output(node, x, y, w, h, own) {
    const {triangles, patches} = own
    // Its vertices stored fine, as its charge assumed (as decided; else,
    // written again from new data, its charge now).
    const fine = own.fine ?? (patches.length > 0 && this.#storageCharge(own, x, y, w, h, !!(this.flags[node] & CURVE_LEAF)).fine)
    if (fine) {
      const vd = this.sampler.vd
      for (const {T, D, pieces} of triangles) for (const {P, D: PD} of pieces) for (let i = 0; i < 3; i++) {
        const k = T.indexOf(P[i])
        if (k < 0 || PD[i] !== D[k] || PD[i].buffer !== vd.buffer) continue
        const slot = PD[i].byteOffset / 24
        ensure(this.fineSlots, slot + 1)
        this.fineSlots[slot] = 1
      }
    }
    const record = [triangles.length, patches.length, 0], refs = [], off = []
    // (Off-grid points, matched as their strings were: by SameValueZero.)
    const same = (a, b) => a === b || a !== a && b !== b
    let offCount = 0
    for (const {T, D, pieces} of triangles) {
      if (pieces.length === 1 && pieces[0].P === T && pieces[0].D === D) { record.push(WHOLE); continue }
      if (pieces.length >= WHOLE) throw Error('SurfaceBuilder: too many pieces')
      record.push(pieces.length)
      for (const {P, D: PD} of pieces) for (let i = 0; i < 3; i++) {
        const k = T.indexOf(P[i])
        if (k >= 0 && PD[i] === D[k]) { refs.push(k); continue }
        const p0 = (P[i][0] - x) / w, p1 = (P[i][1] - y) / h, p2 = PD[i][0], p3 = PD[i][1], p4 = PD[i][2]
        let j = 0
        while (j < offCount && !(same(off[5 * j], p0) && same(off[5 * j + 1], p1) && same(off[5 * j + 2], p2) && same(off[5 * j + 3], p3) && same(off[5 * j + 4], p4))) j++
        if (j === offCount) { offCount++; off.push(p0, p1, p2, p3, p4) }
        refs.push(3 + j)
      }
    }
    if (offCount > 65532) throw Error('SurfaceBuilder: too many off-grid points in a leaf')
    record[2] = offCount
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

  // The surface's data (BezierSurface's, which see; format v5): the tree;
  // the leaves' records in leaf order, their vertices' data once per grid
  // point. As #storageCharge() charged it: values relative to the offset,
  // as Float32 pairs (the value, the remainder: their sum exact); a
  // vertex's gradient in Float32, plus, where it is fine, the remainders
  // (in fineData; a bit per vertex in `fine`); an off-grid point's position
  // relative to the leaf in Float32, its data as Float32 pairs; a centre as
  // a Float32 residual from its prediction from the data as read.
  #pack() {
    const mesh = this.mesh, flags = this.flags, pool = this.pool, sampler = this.sampler, vd = sampler.vd, g = this.offset ?? 0
    const kinds = growable(Uint8Array, 2 ** 32), refs = growable(Uint16Array, 2 ** 31), points = growable(Float32Array, 2 ** 31)
    const centres = growable(Float32Array, 2 ** 31), vertices = growable(Float32Array, 2 ** 31), slots = sampler.vertices
    // The vertices' data as read (at()'s), their fine bits and remainders.
    const read = growable(Float64Array, 2 ** 31), fine = growable(Uint8Array, 2 ** 28), fineData = growable(Float32Array, 2 ** 31)
    let nk = 0, nr = 0, np = 0, nc = 0, nv = 0, nf = 0, leaf = 0
    // With a domain: per leaf (a bit, in leaf order) whether it is clipped at the query.
    const crossed = this.domainParts ? growable(Uint8Array, 2 ** 28) : null
    // With supplied curves: per leaf (a bit, in leaf order) whether they clip it.
    const curveBits = this.curves ? growable(Uint8Array, 2 ** 28) : null
    let curveIndex = 0
    // A grid point's vertex index (numbered at first use, as BezierSurface
    // does).
    const vertex = p => {
      const k = sampler.key(p[0], p[1])
      // The sampler's slot table marks a vertex packed (−1 − its index):
      // nothing reads it after.
      const v = slots.get(k)
      if (v < 0) return -1 - v
      slots.set(k, 0, -1 - nv)
      ensure(vertices, 4 * nv + 4); ensure(read, 3 * nv + 3)
      const isFine = this.fineSlots.length > v && this.fineSlots[v] === 1
      if (isFine) { ensure(fine, (nv >> 3) + 1); fine[nv >> 3] |= 1 << (nv & 7); ensure(fineData, nf + 2) }
      const f = vd[3 * v] - g, hi = Math.fround(f), lo = Math.fround(f - hi)
      vertices[4 * nv] = hi; vertices[4 * nv + 1] = lo
      read[3 * nv] = hi + lo
      for (let j = 1; j < 3; j++) {
        const x = vd[3 * v + j], hi = Math.fround(x)
        vertices[4 * nv + 1 + j] = hi
        read[3 * nv + j] = hi
        if (isFine) { const lo = Math.fround(x - hi); fineData[nf++] = lo; read[3 * nv + j] = hi + lo }
      }
      return nv++
    }
    // Per piece in the leaf: its corners' positions (relative, as read) and
    // data (arrays and offsets, as at() reads them).
    const pos = [], src = []
    let pointData = new Float64Array(0)
    mesh.walk((node, x, y, w, h) => {
      if (!mesh.isLeaf(node)) return true
      const fan = this.fan(x, y, w, h)
      if (!this.outCount[node]) throw Error('SurfaceBuilder: a leaf was never kept')
      let o = this.outFirst[node]
      const length = pool[o], pieces = pool[o + 1], offCount = pool[o + 2]
      if (length !== fan.length) throw Error('SurfaceBuilder: a leaf record does not match its fan')
      if (curveBits) {
        ensure(curveBits, (curveIndex >> 3) + 1)
        if (flags[node] & CURVE_LEAF) curveBits[curveIndex >> 3] |= 1 << (curveIndex & 7)
        curveIndex++
      }
      if (crossed) {
        ensure(crossed, (leaf >> 3) + 1)
        if (!(flags[node] & (INSIDE | OUTSIDE))) crossed[leaf >> 3] |= 1 << (leaf & 7), this.stats.crossedLeaves++
        else if (flags[node] & OUTSIDE) this.stats.outsideLeaves++
        leaf++
      }
      o += 3
      ensure(kinds, nk + length)
      // Its off-grid points (after its refs and centres in the record).
      let r = o + length
      for (let i = 0; i < length; i++) if (pool[o + i] !== WHOLE) r += 3 * pool[o + i]
      const centreAt = r, pointAt = r + pieces
      if (pointData.length < 3 * offCount) pointData = new Float64Array(3 * offCount)
      ensure(points, np + 8 * offCount)
      for (let i = 0; i < offCount; i++) {
        const q = pointAt + 5 * i
        points[np++] = pool[q]; points[np++] = pool[q + 1]
        for (let j = 0; j < 3; j++) {
          const x = j ? pool[q + 2 + j] : pool[q + 2] - g, hi = Math.fround(x), lo = Math.fround(x - hi)
          points[np++] = hi; points[np++] = lo
          pointData[3 * i + j] = hi + lo
        }
      }
      pos.length = src.length = 0
      r = o + length
      for (const T of fan) {
        const kind = pool[o++]
        kinds[nk++] = kind
        if (kind === WHOLE) {
          for (const p of T) pos.push((p[0] - x) / w, (p[1] - y) / h), src.push(read, 3 * vertex(p))
          continue
        }
        ensure(refs, nr + 3 * kind)
        for (let i = 0; i < 3 * kind; i++) {
          const ref = pool[r++]
          refs[nr++] = ref
          if (ref < 3) pos.push((T[ref][0] - x) / w, (T[ref][1] - y) / h), src.push(read, 3 * vertex(T[ref]))
          else {
            const q = pointAt + 5 * (ref - 3)
            pos.push(Math.fround(pool[q]), Math.fround(pool[q + 1])), src.push(pointData, 3 * (ref - 3))
          }
        }
      }
      ensure(centres, nc + pieces)
      for (let i = 0; i < pieces; i++) {
        const c = pool[centreAt + i]
        if (flags[node] & UNRESOLVED || !finite(c)) { centres[nc++] = NaN; continue }
        const t = 6 * i, x0 = pos[t], y0 = pos[t + 1], x1 = pos[t + 2], y1 = pos[t + 3], x2 = pos[t + 4], y2 = pos[t + 5]
        const pred = BezierTriangle.storedPrediction(src[t], src[t + 1], src[t + 2], src[t + 3], src[t + 4], src[t + 5], (x1 - x0) * w, (y1 - y0) * h, (x2 - x0) * w, (y2 - y0) * h, (x2 - x1) * w, (y2 - y1) * h)
        // (Undefined data: the piece's value is NaN, as before, not null.)
        centres[nc++] = finite(pred) ? Math.fround(c - g - pred) : 0
      }
      return true
    })
    ensure(fine, (nv + 7) >> 3)
    release(this.pool, this.fineSlots, read)
    this.pool = this.fineSlots = null
    const fixed = (array, length) => new array.constructor(array.buffer.transferToFixedLength(length * array.BYTES_PER_ELEMENT))
    const stats = this.stats
    stats.patches = nc
    stats.fineVertices = nf / 2
    return {
      extent: this.extent, periodicX: this.periodicX, visibility: this.field.visibility ?? null, tolerance: this.tolerance, resolution: this.resolution,
      depth: FLOOR_DEPTH + 3, children: mesh.children.slice(0, mesh.nodes), offset: g,
      vertices: fixed(vertices, 4 * nv), ...nf ? {fine: fixed(fine, (nv + 7) >> 3), fineData: fixed(fineData, nf)} : {},
      kinds: fixed(kinds, nk), refs: fixed(refs, nr), points: fixed(points, np), centres: fixed(centres, nc), stats,
      ...crossed ? {crossed: fixed(crossed, (leaf + 7) >> 3), domain: this.field} : {},
      ...curveBits ? {curveLeaves: fixed(curveBits, (curveIndex + 7) >> 3), curves: this.curves.flat()} : {},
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

  // The shortest grid length that is u units long in some direction (the
  // largest eigenvalue among the tensors), at least one grid unit.
  minSpan(u) {
    if (this.infinite) return 1
    const t = this.t
    let m = 0
    for (let i = this.o + 1; i < this.end; i += 3) {
      const a = t[i], b = t[i + 1], c = t[i + 2]
      m = Math.max(m, (a + c) / 2 + Math.hypot((a - c) / 2, b))
    }
    return m > 0 ? Math.max(u / Math.sqrt(m), 1) : Infinity
  }

  // A cell's size (side `size`, grid units) in units: the square root of
  // its image's area (a sliver is small however long it is), the largest
  // among the tensors.
  area(w, h) {
    return this.size(Math.sqrt(w * h))
  }

  size(size) {
    if (this.infinite) return Infinity
    let m = 0
    const t = this.t
    for (let i = this.o + 1; i < this.end; i += 3) m = Math.max(m, Math.sqrt(Math.max(0, t[i] * t[i + 2] - t[i + 1] * t[i + 1])))
    return size * Math.sqrt(m)
  }
}

const NO_SEGMENTS = []
// The part of segment sg ({ax, ay, bx, by}) in triangle T: its ends pushed to pts.
const clipTriangle = (sg, T, pts) => {
  const area = (T[1][0] - T[0][0]) * (T[2][1] - T[0][1]) - (T[2][0] - T[0][0]) * (T[1][1] - T[0][1])
  if (!area) return
  const o = area > 0 ? 1 : -1, dx = sg.bx - sg.ax, dy = sg.by - sg.ay
  let t0 = 0, t1 = 1
  for (let i = 0; i < 3; i++) {
    const a = T[i], b = T[(i + 1) % 3], ex = b[0] - a[0], ey = b[1] - a[1]
    const f0 = o * (ex * (sg.ay - a[1]) - ey * (sg.ax - a[0])), df = o * (ex * dy - ey * dx)
    if (df === 0) { if (f0 < 0) return; continue }
    const t = -f0 / df
    if (df > 0) t0 = Math.max(t0, t)
    else t1 = Math.min(t1, t)
    if (t0 > t1) return
  }
  pts.push([sg.ax + t0 * dx, sg.ay + t0 * dy], [sg.ax + t1 * dx, sg.ay + t1 * dy])
}
// The distance from p to the line through a, b.
const lineDist = (p, a, b) => { const ex = b[0] - a[0], ey = b[1] - a[1]; return Math.abs(ex * (p[1] - a[1]) - ey * (p[0] - a[0])) / Math.hypot(ex, ey) }
// A convex polygon clipped to {g ≥ 0} (g affine).
const clipHalf = (poly, g) => {
  const out = []
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length], ga = g(a), gb = g(b)
    if (ga >= 0) out.push(a)
    if (ga >= 0 !== gb >= 0) { const t = ga / (ga - gb); out.push([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]) }
  }
  return out
}
