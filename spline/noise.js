// Noise in the field's samples. The certificate assumes every sample is
// within δ (the evaluation error) of the field; noise breaks that silently (a
// noisy sample amplified by a fine gradient step would "certify" far over τ).
//  - global σ (start): residuals after a quadratic of collinear points at a
//    step far below any feature (2⁻³⁰ of the extent), σ their 95 % upper
//    confidence bound. Floor: δ ≥ SPREAD·σ (SPREAD 2: 1.73σ bounds uniform
//    noise, 2σ covers 95 % of Gaussian).
//  - local σ (vertex): a K-known central stencil's own fourth difference
//    D4 = f(−2s) − 4f(−s) + 6f(0) − 4f(s) + f(2s) is ≤ K s⁴ + 16δ unless the
//    samples are noisier than δ; beyond, σ_v = (|D4| − K s⁴)/√70 (D4 of
//    noise: variance 70σ²) and the vertex's δ_v = SPREAD·σ_v (its gradient
//    error recomputed with it). No evaluation.
//  - with noise (δ raised anywhere): every bound is against the field's
//    values (+δ at the point), and a leaf is noise-limited (unresolved, not
//    split) where no refinement can certify it: the certificate's scale-free
//    part (1 + Λ)·δ ≥ τ (Λ: the patch's Lebesgue constant on its value
//    samples, corners and centre), or a measured leaf's pure-noise bound
//    (M + (M + 1))·B ≥ τ, B = (1 + Λ)·δ, M = 2 its margin.
import {partSupsFast} from './certificate.js'

const SPREAD = 2, STEP = 2 ** -30, M = 2
// draws: 4 locations of 16 points (2×2 grid), then where the bound matters 12 more on a 4×4 grid
const DRAWS = [4, 16, 16, 16]

export class Noise {
  constructor(builder) { this.B = builder; this.dv = new Map() /* vertex → its δ where the local check raised it */; this.active = false; this.floor = false }
  #lebesgue(P) { let m = 0; const S = partSupsFast(P); for (let o = 0; o < S.length; o += 10) m = Math.max(m, S[o] + S[o + 1] + S[o + 2] + S[o + 9]); return m }

  // σ from the draws' pooled residuals, with its one-sided 95 % upper confidence bound (chi-square, Wilson–Hilferty).
  // A draw: k collinear points at step d; its residual sum of squares after the least-squares quadratic, from the k − 3
  // third differences z (each annihilates quadratics; together they span the residual space): RSS = zᵀ(DDᵀ)⁻¹z, DDᵀ
  // banded Toeplitz (20, −15, 6, −1), by Cholesky. Gaussian noise: RSS/σ² ~ χ²(k − 3), pooled over draws (a smooth part
  // only raises it: non-central, so the bound stays conservative).
  start() {
    const B = this.B, st = B.stats, E = B.E, w = E[2] - E[0], h = E[3] - E[1], d = STEP * Math.max(w, h); let ss = 0, n = 0, mx = 0
    const [L1, K1, L2, K2] = DRAWS
    const chol = k => { const m = k - 3, A = Array.from({length: m}, (_, i) => Array.from({length: m}, (_, j) => [20, -15, 6, -1][Math.abs(i - j)] ?? 0))
      for (let j = 0; j < m; j++) { for (let q = 0; q < j; q++) A[j][j] -= A[j][q] ** 2; A[j][j] = Math.sqrt(A[j][j]); for (let i = j + 1; i < m; i++) { for (let q = 0; q < j; q++) A[i][j] -= A[i][q] * A[j][q]; A[i][j] /= A[j][j] } } return A }
    const draw = (u, v, k, Lc) => { const x = E[0] + u * w, y = E[1] + v * h, f = []; for (let q = 0; q < k; q++) f.push(B.sample(x + q * d, y))
      if (f.some(z => z === null)) return
      const m = k - 3, y2 = []; let r = 0
      for (let i = 0; i < m; i++) { let z = f[i + 3] - 3 * f[i + 2] + 3 * f[i + 1] - f[i]; for (let q = 0; q < i; q++) z -= Lc[i][q] * y2[q]; z /= Lc[i][i]; y2.push(z); r += z * z }
      ss += r; n += m; mx = Math.max(mx, Math.sqrt(r / m)) }
    const upper = () => { if (!n) return 0; const z = 1.6449, c = n * (1 - 2 / (9 * n) - z * Math.sqrt(2 / (9 * n))) ** 3; return Math.sqrt(ss / c) }
    const grid = (L, k) => { const g = Math.round(Math.sqrt(L)), Lc = chol(k); for (let i = 0; i < L; i++) draw((i % g + .5) / g, (Math.floor(i / g) + .5) / g, k, Lc) }
    grid(L1, K1)
    if (SPREAD * upper() > B.delta && 2 * SPREAD * Math.sqrt(ss / n) < B.tau) { const g = Math.round(Math.sqrt(L2)), Lc = chol(K2)
      for (let i = 0; i < L2; i++) { const a = i % g, b = Math.floor(i / g); if (a % 2 === 1 && b % 2 === 1) continue; draw((a + .5) / g, (b + .5) / g, K2, Lc) } }
    const sigma = upper(); st.noiseSigma = sigma
    if (SPREAD * sigma > B.delta) { B.delta = SPREAD * sigma; this.active = true; this.floor = true }
  }
  // a vertex's gradient stencils (per axis {s, K, ks, f, dn}): the local check; may raise g.E
  vertex(v, g, sts) {
    const B = this.B, dv = this.dv
    if (g.meas) return
    for (let ax = 0; ax < sts.length; ax++) { const {s, K, ks, f} = sts[ax]; if (ks.length !== 4 || ks[0] !== 1 || ks[1] !== -1 || K === null) continue
      const fv = B.fv(v), D4 = Math.abs(f[3] - 4 * f[1] + 6 * fv - 4 * f[0] + f[2]) // ks: 1, −1, 2, −2
      const excess = D4 - K * s ** 4 - 16 * B.delta; if (!(excess > 0)) continue
      const d = SPREAD * (D4 - K * s ** 4) / Math.sqrt(70); if (!(d > (dv.get(v) ?? B.delta))) continue
      dv.set(v, d); this.active = true; B.stats.noiseLocal = (B.stats.noiseLocal ?? 0) + 1 }
    const d = dv.get(v); if (d === undefined) return
    // stencil error (central K s³/6 + 1.5 δ/s, one-sided 2.25 K s³ + (20/3) δ/s): the δ part again with δ_v
    g.E = g.E.map((e, ax) => e + (sts[ax].dn ?? (sts[ax].ks.length === 4 && sts[ax].ks[0] === 1 ? 1.5 : 20 / 3)) * (d - B.delta) / sts[ax].s * (1 + 2 ** -40))
  }
  /** The value error on corners vs: δ, or the largest local δ_v among them. */
  delta(vs) { let d = this.B.delta; for (const v of vs) { const x = this.dv.get(v); if (x > d) d = x } return d }
  /** The field's own noise at the evaluated point (0 without noise). */
  point(vs) { return this.active ? this.delta(vs) : 0 }
  /** A noise-limited triangle's record, or null. */
  stop(t, P, vs) {
    if (!this.active) return null
    const b = (1 + this.#lebesgue(P)) * this.delta(vs)
    if (b < this.B.tau) return null
    this.B.stats.noisyLeaves = (this.B.stats.noisyLeaves ?? 0) + 1; return {bound: Infinity, noisy: true}
  }
  /** A measured triangle's bound from its measured deviation, or null where noise-limited. */
  measured(dev, t, P, vs) {
    if (!this.active) return 2 * dev
    const b = (1 + this.#lebesgue(P)) * this.delta(vs)
    if ((M + (M + 1)) * b >= this.B.tau) { this.B.stats.noisyLeaves = (this.B.stats.noisyLeaves ?? 0) + 1; return null }
    return M * (dev + b) + b
  }
}
