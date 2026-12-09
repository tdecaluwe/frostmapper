// A field's smoothness, given (it cannot be measured: docs/bezier-surface.md
// §5.4, §5.7): a bound K on every 5th partial derivative over a box, in the
// field's own coordinates (value units per coordinate unit⁵).
//
//   smoothness(box) → K | null   box = [x0, y0, x1, y1]; null where unknown
//   smoothness = K               a constant
//   smoothness = {5: either form above, 4: K4}
//
// The last adds a bound K4 on every 4th partial, for the order-4 acceptance
// (surface_builder.js, docs/bezier-surface.md §3.16): a number, or
// (box, need, cell) → K4 | null, need the K4 that would let the leaf pass
// (a caller may stop refining its bound once it is within need, or once it
// cannot be), cell the leaf's sides in coordinates (box is the leaf grown
// by one side each way; a caller may bound it cell by cell).
//
// Either form may give the bound per partial instead, [K50, K41, K32, K23,
// K14, K05], K_ab bounding |∂x^a ∂y^b f| (a function may return either
// form, box by box). A number is the six alike, and a build with it is as
// with that number always. Per partial, a leaf's remainder is Σ_ab over its
// partials (K_ab·w^a·h^b, w × h its sides): a leaf long in x where f varies
// in y only keeps a small remainder, so it may be split in one axis, and is
// certified at run time with each partial's own bound (sardBound() with
// weights; docs/bezier-surface.md §3.13, docs/proofs/aniso_k/).
//
// K finite on a box also says the field is defined (finite) there. Where K
// is known, every acceptance is certified with no remainder assumption
// (docs/bezier-surface.md §5.9): a leaf's checks are linear functionals l_j
// of f exact on quartics, so with f = T4 + R (T4 the Taylor quartic at the
// leaf's centre), |l_j(R)| ≤ δ_j·K·L⁵ (L the leaf's longer side, in
// coordinates). A test |l_j(f)| ≤ τ_L/m_j (m_j its margin) then gives
// |l_j(T4)| ≤ (τ_L + D·K·L⁵)/m_j, D = max_j m_j·δ_j, so T4 passes every test
// at τ_L + D·K·L⁵ and its error is within that (the certified LPs, κ ≤ 1);
// f's within δ_T·K·L⁵ more. With τ_L = τ − (D + δ_T)·K·L⁵ every accepted
// leaf is within τ.

// δ_j, per unit leaf side (Sard's kernel theorem, docs/proofs/smooth/sard.py;
// docs/proofs/k_clip/sard_fixed.py → sard_fixed.out): expanding f in x, then
// y, about the leaf's centre c, l(f) = Σ_rows ∫ H_row f₅₀ + Σ_i ∫ G_i
// f_{i,5−i}(c_x, ·), so |l(R)| ≤ K·(Σ‖H_row‖₁ + Σ‖G_i‖₁), the less of both
// orders; the worst over the 171 fan configurations of a square leaf split in
// both axes with each of the central stencils c0, c1, c2 and the one-sided
// o1, o2, rounded up. The centre is the leaf's own, as T4 is: one remainder
// R for all the leaf's functionals (the least over other centres, as these
// were first taken, bounds another remainder for each: R .0021, SP, M, T
// .0031 then). Within 1.3 to 2.9 times a pure quintic's sup (delta_q.py: S
// .0417, R .00154, the others .0013); far below the Taylor-L1 bound
// Σ|w_k|·|x_k − c|₁⁵/120 (delta_all.py).
//   S: a surplus row (the prediction's data: the parent's patches against
//      the leaf's data points); R: the residual points; SP: the spokes;
//      M: the measured rows (the look-ahead); T: the true error, sup over
//      the leaf, proved over each piece (docs/proofs/k_clip/sard_t_sup.py;
//      the table's 15 points per piece gave .0038, a sample). They hold for
//      squares whose data is the table's layout (surface_builder.js
//      #tabled()).
export const SARD_DELTA = Object.freeze({S: .0548, R: .0024, SP: .0038, M: .0038, T: .0043})
// The margins the tests apply (surface_builder.js: PRED_MARGIN times the
// rate on the surplus rows, SPOKE_MARGIN, SPLIT_LOOK_MARGIN the largest on
// measured rows; the residual's is 1).
const PRED = 1.8, SPOKE = 1.25, MEASURED = 5.3
// Spokes left unread (CONVERGENCE·predicted ≤ τ_L): the certified LP's
// error is at most UNREAD times the tolerance its tests pass at, the
// surplus rows at CONVERGENCE·PRED_MARGIN·rate (docs/proofs/gap/spokes.py).
const UNREAD = .233, CONVERGENCE = 16

// Sard's bound at run time, for a functional l(f) = Σ_k w_k·f(x_k, y_k) of
// any nodes (leaf units: the expansion centre at 0, the leaf's side 1):
// |l(R)| ≤ K·L⁵·sard(...), R = f − T4 the remainder of the Taylor quartic
// at the centre, L the leaf's side in coordinates (docs/proofs/smooth/
// sard.py; the same representation, x then y or y then x, the smaller). Each
// kernel is a piecewise polynomial; on each piece its L¹ norm is bounded by
// its Bernstein coefficients' (∫|p| ≤ (b − a)/(m + 1)·Σ|B_i|, exact where
// they share a sign; halved up to 3 times where they do not), so the result
// is an upper bound, not a quadrature. The centre is fixed: a bound at
// another centre is of another remainder (docs/proofs/k_clip/).
//
// kappa (optional): per-partial weights [κ50, κ41, κ32, κ23, κ14, κ05] in
// [0, 1], where the field bounds each 5th partial ∂x^a∂y^b by κ_ab·K (K
// their largest): each kernel then weighs by its own partial's bound
// (x then y: the rows ∂x⁵, G_i ∂x^i∂y^(5−i); y then x the mirror).
export function sardBound(xs, ys, ws, n, kappa = null) {
  // (Kept by its exact inputs: leaves of one shape and fan share their
  // functionals in leaf units to the bit, so most calls are repeats.)
  // (Kept by its nodes alone with weights: per order, the L¹ bound of each
  // partial's kernels, s[0] the rows', s[1 + i] G_i's (x then y; then y
  // then x from s[6]), each weighted afterwards: Σ_ab κ_ab·s_ab.)
  const m = 3 * n
  if (keyBits.length < m) keyBits = new Float64Array(2 * m)
  for (let k = 0; k < n; k++) keyBits[3 * k] = xs[k], keyBits[3 * k + 1] = ys[k], keyBits[3 * k + 2] = ws[k]
  const key = (kappa ? 'k' : '') + String.fromCharCode.apply(null, new Uint16Array(keyBits.buffer, 0, 4 * m))
  let v = SARD_KEPT.get(key)
  if (v === undefined) {
    if (kappa) {
      v = new Float64Array(12)
      sardParts(xs, ys, ws, n, v, 0)
      sardParts(ys, xs, ws, n, v, 6)
    } else v = Math.min(sardOrder(xs, ys, ws, n), sardOrder(ys, xs, ws, n))
    if (SARD_KEPT.size >= 16384) SARD_KEPT.clear()
    SARD_KEPT.set(key, v)
  }
  if (!kappa) return v
  let a = kappa[0] * v[0], b = kappa[5] * v[6]
  for (let i = 0; i <= 4; i++) a += kappa[5 - i] * v[1 + i], b += kappa[i] * v[7 + i]
  return Math.min(a, b)
}
const SARD_KEPT = new Map()
let keyBits = new Float64Array(256)

// Taylor's bound on |R(p)|, R = f − T4 about the centre, p − c = (dx, dy)
// in units of L, per K·L⁵: (|dx| + |dy|)⁵/5!, or with per-partial weights
// Σ_a C(5, a)·|dx|^a·|dy|^(5−a)·κ_(a,5−a)/5!.
export function taylorBound(dx, dy, kappa = null) {
  dx = Math.abs(dx), dy = Math.abs(dy)
  if (!kappa) return (dx + dy) ** 5 / 120
  let t = 0
  for (let a = 0; a <= 5; a++) t += BINOMIAL5[a] * dx ** a * dy ** (5 - a) * kappa[5 - a]
  return t / 120
}
const BINOMIAL5 = [1, 5, 10, 10, 5, 1]

const FACT = [1, 1, 2, 6, 24, 120]
let scratchZ = new Float64Array(64), scratchA = new Float64Array(64), scratchI = new Int32Array(64)

// Expanding in a (rows of equal b), then in b at a = 0.
function sardOrder(as, bs, ws, n) {
  if (scratchZ.length < n) scratchZ = new Float64Array(2 * n), scratchA = new Float64Array(2 * n), scratchI = new Int32Array(2 * n)
  const order = scratchI
  for (let k = 0; k < n; k++) order[k] = k
  const idx = Array.from(order.subarray(0, n)).sort((i, j) => bs[i] - bs[j])
  let total = 0
  // Σ_rows ∫|H_row|: the nodes on each line b = const, along a, degree 4.
  for (let s = 0; s < n;) {
    let e = s
    while (e < n && bs[idx[e]] === bs[idx[s]]) e++
    let m = 0
    for (let j = s; j < e; j++) { const k = idx[j]; if (ws[k] !== 0 && as[k] !== 0) scratchZ[m] = as[k], scratchA[m++] = ws[k] }
    if (m) total += kernelL1(scratchZ, scratchA, m, 4)
    s = e
  }
  // Σ_i ∫|G_i|: along b at a = 0, weights w·a^i/i!, degree 4 − i.
  for (let i = 0; i <= 4; i++) {
    let m = 0
    for (let k = 0; k < n; k++) {
      const c = ws[k] * as[k] ** i / FACT[i]
      if (c !== 0 && bs[k] !== 0) scratchZ[m] = bs[k], scratchA[m++] = c
    }
    if (m) total += kernelL1(scratchZ, scratchA, m, 4 - i)
  }
  return total
}

// sardOrder()'s terms per partial, unweighted: into s[o] the rows', s[o +
// 1 + i] G_i's.
function sardParts(as, bs, ws, n, s, o) {
  if (scratchZ.length < n) scratchZ = new Float64Array(2 * n), scratchA = new Float64Array(2 * n), scratchI = new Int32Array(2 * n)
  const order = scratchI
  for (let k = 0; k < n; k++) order[k] = k
  const idx = Array.from(order.subarray(0, n)).sort((i, j) => bs[i] - bs[j])
  for (let q = 0, e; q < n; q = e) {
    e = q
    while (e < n && bs[idx[e]] === bs[idx[q]]) e++
    let m = 0
    for (let j = q; j < e; j++) { const k = idx[j]; if (ws[k] !== 0 && as[k] !== 0) scratchZ[m] = as[k], scratchA[m++] = ws[k] }
    if (m) s[o] += kernelL1(scratchZ, scratchA, m, 4)
  }
  for (let i = 0; i <= 4; i++) {
    let m = 0
    for (let k = 0; k < n; k++) {
      const c = ws[k] * as[k] ** i / FACT[i]
      if (c !== 0 && bs[k] !== 0) scratchZ[m] = bs[k], scratchA[m++] = c
    }
    if (m) s[o + 1 + i] = kernelL1(scratchZ, scratchA, m, 4 - i)
  }
}

// An upper bound of ∫|Σ_k a_k·sgn(z_k)·(z_k − s)^d/d!·1[s between 0 and z_k]| ds.
// (z, a: their first n entries.)
function kernelL1(z, a, n, d) {
  const zs = [], as = []
  for (let k = 0; k < n; k++) zs.push(z[k]), as.push(a[k])
  let total = 0
  // The side s > 0, then s < 0 mirrored (s → −s: the weight times (−1)^(d+1)).
  for (const sign of [1, -1]) {
    const pts = []
    for (let k = 0; k < n; k++) if (sign * zs[k] > 0) pts.push([sign * zs[k], sign > 0 ? as[k] : as[k] * (d % 2 ? 1 : -1)])
    if (!pts.length) continue
    pts.sort((p, q) => p[0] - q[0])
    let lo = 0
    for (let j = 0; j < pts.length; j++) {
      const hi = pts[j][0]
      if (hi > lo) total += pieceL1(pts, j, lo, hi, d, 0)
      lo = hi
    }
  }
  return total / FACT[d]
}

// ∫ over [lo, hi] of |Σ_{k ≥ j} a_k (z_k − s)^d| (pts: [z, a], z ≥ hi from j on).
function pieceL1(pts, j, lo, hi, d, depth) {
  let sum = 0, pos = false, neg = false
  for (let i = 0; i <= d; i++) {
    let B = 0
    for (let k = j; k < pts.length; k++) B += pts[k][1] * (pts[k][0] - lo) ** (d - i) * (pts[k][0] - hi) ** i
    if (B > 0) pos = true
    else if (B < 0) neg = true
    sum += Math.abs(B)
  }
  if (pos && neg && depth < 3) {
    const mid = (lo + hi) / 2
    return pieceL1(pts, j, lo, mid, d, depth + 1) + pieceL1(pts, j, mid, hi, d, depth + 1)
  }
  return (hi - lo) / (d + 1) * sum
}

// A weight in [0, 1] rounded up to 30 significant bits (1 at most): still
// a bound, and exact as a memo key. Relative, so a tiny weight (a partial
// that is 0 but for rounding, 1e-17 from a rotated frame) stays tiny
// rather than becoming 2⁻³⁰, which costs evaluations.
export function weightUp(x) {
  if (!(x > 0)) return 0
  if (x >= 1) return 1
  if (x < 2 ** -1000) return 2 ** -1000
  let e = Math.floor(Math.log2(x))
  if (2 ** e > x) e--
  else if (2 ** (e + 1) <= x) e++
  const q = 2 ** (e - 29)
  return Math.min(1, Math.ceil(x / q) * q)
}

export class Smoothness {
  // near()'s aligned boxes, whether K is known on each.
  nearKnown = new Map()

  // input: a function (box → K | per partial | null), a number or six
  // (per partial, above); extent: the field's; N: the grid (grid units per
  // extent side). Per partial, everything but the run-time bounds (Sard's
  // and Taylor's, weighted) and the remainder's estimate for the axis choice
  // takes their largest, K. Six that are not all finite and ≥ 0: unknown.
  constructor(input, extent, N, periodicX) {
    // ({5: K5, 4: K4}: K4 for the order-4 acceptance, K5 as a single input.)
    let k4 = null
    if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
      k4 = input[4] ?? null
      input = input[5] ?? null
    }
    this.k4fn = typeof k4 === 'function' ? k4 : k4 !== null && +k4 >= 0 && Number.isFinite(+k4) ? (c => () => c)(+k4) : null
    const read = k => Array.isArray(k) ? (k.length === 6 && k.every(v => v !== null && Number.isFinite(+v) && +v >= 0) ? (k.every(v => typeof v === 'number') ? k : k.map(Number)) : null) : k === null || k === undefined ? null : +k
    this.fn = typeof input === 'function' ? box => {
      try { return read(input(box)) } catch { return null }
    } : (c => () => c)(read(input))
    this.extent = extent
    this.N = N
    this.periodicX = periodicX
    this.sx = (extent[2] - extent[0]) / N
    this.sy = (extent[3] - extent[1]) / N
    this.delta = SARD_DELTA
  }

  // K over a box in grid units ([x0, y0, x1, y1]), clamped to the extent
  // (y always, x unless periodic), or null (unknown, negative, infinite).
  bound(x0, y0, x1, y1) {
    const k = this.#read(x0, y0, x1, y1)
    if (Array.isArray(k)) return Math.max(...k)
    return k !== null && k >= 0 && Number.isFinite(k) ? k : null
  }

  // K over a box as bound() gives it, with its per-partial weights κ_ab =
  // K_ab/K (null: a single K, every weight 1): {K, kappa}, or null.
  partials(x0, y0, x1, y1) {
    const k = this.#read(x0, y0, x1, y1)
    if (Array.isArray(k)) {
      const K = Math.max(...k)
      // (Six alike: a single K, as the number.)
      if (k.every(v => v === K)) return {K, kappa: null}
      // (Each weight rounded up to 30 significant bits (weightUp): still a
      // bound, and the same weights for the same proportions, whatever K's
      // rounding.)
      return {K, kappa: K > 0 ? k.map(v => weightUp(v / K)) : k.map(() => 1)}
    }
    return k !== null && k >= 0 && Number.isFinite(k) ? {K: k, kappa: null} : null
  }

  // The input's value over a box in grid units, clamped to the extent (y
  // always, x unless periodic).
  #read(x0, y0, x1, y1) {
    const N = this.N, e = this.extent
    y0 = Math.max(0, y0), y1 = Math.min(N, y1)
    if (!this.periodicX) x0 = Math.max(0, x0), x1 = Math.min(N, x1)
    return this.fn([e[0] + x0 * this.sx, e[1] + y0 * this.sy, e[0] + x1 * this.sx, e[1] + y1 * this.sy])
  }

  // A leaf w × h at (x, y) (grid units): K·L⁵, K over its functionals'
  // support (within 5 sides of its centre per axis: the parent's data and
  // the stencils at its vertices), L its longer side in coordinates; null
  // where K is unknown.
  remainder(x, y, w, h) {
    const cx = x + w / 2, cy = y + h / 2, k = this.bound(cx - 5 * w, cy - 5 * h, cx + 5 * w, cy + 5 * h)
    return k === null ? null : k * Math.max(w * this.sx, h * this.sy) ** 5
  }

  // A leaf's remainder per partial, an estimate (the axis choice's): K_ab
  // over its support (remainder()'s) times w^a·h^b (coordinates), the
  // largest term (a single K: K·L⁵, remainder() itself).
  remainderParts(x, y, w, h) {
    const cx = x + w / 2, cy = y + h / 2, k = this.partials(cx - 5 * w, cy - 5 * h, cx + 5 * w, cy + 5 * h)
    if (k === null) return null
    if (!k.kappa) return k.K * Math.max(w * this.sx, h * this.sy) ** 5
    const W = w * this.sx, H = h * this.sy
    let top = 0
    for (let a = 0; a <= 5; a++) top = Math.max(top, k.K * k.kappa[5 - a] * W ** a * H ** (5 - a))
    return top
  }

  // The leaf mapped to the unit square ((x, y) → ((x − c_x)/W, (y − c_y)/H),
  // W × H its sides in coordinates): its partials there are K_ab·W^a·H^b,
  // the largest r (remainderParts()), and their weights r_ab/r rounded up
  // (as partials()'), or null (a single K: r = K·L⁵, weights all 1; the
  // weights then null). A leaf's tabled bounds (SARD_DELTA, FIT_SUP, over
  // a unit square's fans) hold on any rectangle with this r: the patches
  // are affine-invariant, and its stencils, at SPACING times its sides,
  // map to a square's (docs/bezier-surface.md §3.13, docs/proofs/aniso_k/
  // unit_fit.py). K over the box within `reach` sides of its centre per
  // axis (remainder()'s by default). null where K is unknown.
  unit(x, y, w, h, reach = 5) {
    const cx = x + w / 2, cy = y + h / 2, k = this.partials(cx - reach * w, cy - reach * h, cx + reach * w, cy + reach * h)
    if (k === null) return null
    if (!k.kappa) return {r: k.K * Math.max(w * this.sx, h * this.sy) ** 5, kappa: null}
    const W = w * this.sx, H = h * this.sy, v = new Array(6)
    let top = 0
    for (let a = 0; a <= 5; a++) top = Math.max(top, v[5 - a] = k.K * k.kappa[5 - a] * W ** a * H ** (5 - a))
    return {r: top, kappa: top > 0 ? v.map(t => weightUp(t / top)) : v.map(() => 1)}
  }

  // A leaf's tolerance τ_L (≥ 0) at its rate, given its remainder r = K·L⁵,
  // and whether its spokes must be read whatever its prediction (the
  // unread path's slack used up).
  tolerance(tau, rate, r) {
    // (A rate not compared, NaN: taken as 1.)
    if (!(rate <= 1)) rate = 1
    const d = this.delta, D = Math.max(PRED * rate * d.S, d.R, SPOKE * d.SP, MEASURED * d.M)
    const t = Math.max(0, tau - (D + d.T) * r)
    const spokes = UNREAD * (t + CONVERGENCE * PRED * rate * d.S * r) + d.T * r > tau
    return {tolerance: t, spokes}
  }

  // K4 over a box in grid units, clamped to the extent as bound(), for a
  // leaf w × h (grid units) whose acceptance needs K4 ≤ need; null where
  // unknown (or no K4 is given).
  k4(x0, y0, x1, y1, w, h, need) {
    if (!this.k4fn) return null
    const N = this.N, e = this.extent
    y0 = Math.max(0, y0), y1 = Math.min(N, y1)
    if (!this.periodicX) x0 = Math.max(0, x0), x1 = Math.min(N, x1)
    let k
    try { k = this.k4fn([e[0] + x0 * this.sx, e[1] + y0 * this.sy, e[0] + x1 * this.sx, e[1] + y1 * this.sy], need, [w * this.sx, h * this.sy]) } catch { return null }
    return k !== null && k !== undefined && +k >= 0 && Number.isFinite(+k) ? +k : null
  }

  // Whether K is known on the box of half-side `reach` around a grid point.
  // First on the aligned box of side 2S (S the power of 2 at least 2·reach,
  // its corner at a multiple of S below the box) that holds it, kept per
  // box: neighbouring points share it, and K known there is known here.
  // Only where it is not, on the box itself.
  near(x, y, reach) {
    const S = 2 ** Math.ceil(Math.log2(2 * reach)), i = Math.floor((x - reach) / S), j = Math.floor((y - reach) / S), key = S + ',' + i + ',' + j
    let known = this.nearKnown.get(key)
    if (known === undefined) this.nearKnown.set(key, known = this.bound(i * S, j * S, (i + 2) * S, (j + 2) * S) !== null)
    return known || this.bound(x - reach, y - reach, x + reach, y + reach) !== null
  }

  // The start depth: the shallowest (≥ 2, ≤ max) at which a start cell's
  // remainder at rate 1 takes at most half the tolerance, K known on the
  // whole extent; else max (the default grid). Per partial, the remainder
  // one-axis splits leave: a cell split on in y alone keeps its K50·w⁵
  // term, in x alone its K05·h⁵, so a start cell is finished by such splits
  // where the less of the two passes.
  startDepth(tau, max) {
    const k = this.partials(0, 0, this.N, this.N)
    if (k === null) return max
    for (let d = 2; d < max; d++) {
      const W = this.sx * this.N / 2 ** d, H = this.sy * this.N / 2 ** d
      const r = k.kappa ? k.K * Math.min(k.kappa[0] * W ** 5, k.kappa[5] * H ** 5) : k.K * Math.max(W, H) ** 5
      if (this.tolerance(tau, 1, r).tolerance >= tau / 2) return d
    }
    return max
  }

}

// Sard's bound at order 4: for a functional l exact on cubics (Σ_k w_k·f(x_k,
// y_k), nodes in leaf units about the expansion centre at 0),
// |l(f)| ≤ K4·sardBound4(...), K4 bounding every 4th partial over the box of
// the nodes and the centre. As sardBound() one order down: expanding f in a,
// then b (and the other order; the less), rows of degree 3, G_i (i ≤ 3) of
// degree 3 − i (docs/bezier-surface.md §3.16; the same kernels as
// docs/proofs/k_clip/bernstein_sard.py at ORDER 4). Kept by its nodes and
// weights.
export function sardBound4(xs, ys, ws, n) {
  const m = 3 * n
  if (keyBits4.length < m) keyBits4 = new Float64Array(2 * m)
  for (let k = 0; k < n; k++) keyBits4[3 * k] = xs[k], keyBits4[3 * k + 1] = ys[k], keyBits4[3 * k + 2] = ws[k]
  const key = String.fromCharCode.apply(null, new Uint16Array(keyBits4.buffer, 0, 4 * m))
  let v = SARD4_KEPT.get(key)
  if (v === undefined) {
    v = Math.min(sardOrder4(xs, ys, ws, n), sardOrder4(ys, xs, ws, n))
    if (SARD4_KEPT.size >= 16384) SARD4_KEPT.clear()
    SARD4_KEPT.set(key, v)
  }
  return v
}
const SARD4_KEPT = new Map()
let keyBits4 = new Float64Array(256)

// sardOrder() at order 4: degree-3 kernels.
function sardOrder4(as, bs, ws, n) {
  const idx = Array.from({length: n}, (_, k) => k).sort((i, j) => bs[i] - bs[j])
  const Z = new Float64Array(n), A = new Float64Array(n)
  let total = 0
  for (let s = 0; s < n;) {
    let e = s
    while (e < n && bs[idx[e]] === bs[idx[s]]) e++
    let m = 0
    for (let j = s; j < e; j++) { const k = idx[j]; if (ws[k] !== 0 && as[k] !== 0) Z[m] = as[k], A[m++] = ws[k] }
    if (m) total += kernelL1(Z, A, m, 3)
    s = e
  }
  for (let i = 0; i <= 3; i++) {
    let m = 0
    for (let k = 0; k < n; k++) {
      const c = ws[k] * as[k] ** i / FACT[i]
      if (c !== 0 && bs[k] !== 0) Z[m] = bs[k], A[m++] = c
    }
    if (m) total += kernelL1(Z, A, m, 3 - i)
  }
  return total
}
