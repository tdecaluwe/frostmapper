// A field's smoothness, given (it cannot be measured: docs/bezier-surface.md
// §5.4, §5.7): a bound K on every 5th partial derivative over a box, in the
// field's own coordinates (value units per coordinate unit⁵).
//
//   smoothness(box) → K | null   box = [x0, y0, x1, y1]; null where unknown
//   smoothness = K               a constant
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
//      the leaf.
export const SARD_DELTA = Object.freeze({S: .0548, R: .0024, SP: .0038, M: .0038, T: .0038})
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
export function sardBound(xs, ys, ws, n) {
  return Math.min(sardOrder(xs, ys, ws, n), sardOrder(ys, xs, ws, n))
}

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

export class Smoothness {
  // input: a function (box → K | null) or a number; extent: the field's;
  // N: the grid (grid units per extent side).
  constructor(input, extent, N, periodicX) {
    this.fn = typeof input === 'function' ? box => {
      try { const k = input(box); return k === null || k === undefined ? null : +k } catch { return null }
    } : () => +input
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
    const N = this.N, e = this.extent
    y0 = Math.max(0, y0), y1 = Math.min(N, y1)
    if (!this.periodicX) x0 = Math.max(0, x0), x1 = Math.min(N, x1)
    const k = this.fn([e[0] + x0 * this.sx, e[1] + y0 * this.sy, e[0] + x1 * this.sx, e[1] + y1 * this.sy])
    return k !== null && k >= 0 && Number.isFinite(k) ? k : null
  }

  // A leaf w × h at (x, y) (grid units): K·L⁵, K over its functionals'
  // support (within 5 sides of its centre per axis: the parent's data and
  // the stencils at its vertices), L its longer side in coordinates; null
  // where K is unknown.
  remainder(x, y, w, h) {
    const cx = x + w / 2, cy = y + h / 2, k = this.bound(cx - 5 * w, cy - 5 * h, cx + 5 * w, cy + 5 * h)
    return k === null ? null : k * Math.max(w * this.sx, h * this.sy) ** 5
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

  // Whether K is known on the box of half-side `reach` around a grid point.
  near(x, y, reach) {
    return this.bound(x - reach, y - reach, x + reach, y + reach) !== null
  }

  // The start depth: the shallowest (≥ 2, ≤ max) at which a start cell's
  // remainder at rate 1 takes at most half the tolerance, K known on the
  // whole extent; else max (the default grid).
  startDepth(tau, max) {
    const k = this.bound(0, 0, this.N, this.N)
    if (k === null) return max
    for (let d = 2; d < max; d++) {
      const L = Math.max(this.sx, this.sy) * this.N / 2 ** d
      if (this.tolerance(tau, 1, k * L ** 5).tolerance >= tau / 2) return d
    }
    return max
  }
}
