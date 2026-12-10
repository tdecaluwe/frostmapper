// The per-triangle error certificate of a cubic Bernstein–Bézier patch whose data (corner values, corner gradients,
// the centroid value) are linear functionals of samples.
//
// Split certificate: s − f = (s_H − f) + Σ_v φ_∇v·(g_v − ∇f(v)) + φ_c·(c − f(c)), where
//   s_H is the same cubic built from the EXACT corner values, gradients and centre value (it reproduces cubics, so
//       s_H(p) − f(p) = s_H[R_p](p), R_p the Taylor remainder of f at p): the Hermite part;
//   g_v − ∇f(v) is bounded per axis component by E_v (the gradient stencil's error, certified once per vertex), and the
//       centre value's error by E_c: the fit part.
// Sup over the triangle: 16 parts (two uniform 4-splits); on each part |φ_i| ≤ the max |restricted Bernstein control|,
// and the remainder terms ρ_i are convex in p, so their max over a part is at its corners.
import {TRI} from './bezier.js'

// ---- the Hermite cubic's remainder bounds in closed form, by table and by the envelope

import {envelopeBound} from './hermite_envelope.js'
import {hermTable} from './herm_table.js'

/** Covers the sup over p and the within-bin variation of the tabulated constants (measured ≤ 1.000 and ≤ 1.0). */
export const HERM_MARGIN = 1.05

/**
 * The isotropic constant (K bounds every 4th directional derivative, over a box holding the triangle): 1/384 for every
 * shape whose smallest angle at the longest edge's ends is below 45°, its max 1.065/384 above (Sard-kernel table).
 */
export const hermIso = A => A < 45 ? 1 / 384 : 0.002773453134083283

const angDeg = (u, v, w) => { const x1 = v[0] - u[0], y1 = v[1] - u[1], x2 = w[0] - u[0], y2 = w[1] - u[1]; return Math.atan2(Math.abs(x1 * y2 - y1 * x2), x1 * x2 + y1 * y2) * 180 / Math.PI }
// Math.max(...a) for an array of numbers (NaN if any is NaN, +0 over −0, −∞ for none), without the spread
const maxOf = a => { let m = -Infinity; for (let i = 0; i < a.length; i++) { const v = a[i]; if (v > m || v !== v || (v === 0 && m === 0 && 1 / m < 0)) m = v; if (m !== m) return m } return m }

/** The longest edge's squared length and the angles A ≤ B (degrees) at its ends. */
export function longestEdgeAngles(P) {
  let L2 = -1, e = 0; for (let i = 0; i < 3; i++) { const p = P[i], q = P[(i + 1) % 3], l = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2; if (l > L2) { L2 = l; e = i } }
  const a = P[e], b = P[(e + 1) % 3], o = P[(e + 2) % 3]
  let A = angDeg(a, b, o), B = angDeg(b, a, o); if (A > B) [A, B] = [B, A]
  return [L2, A, B]
}

/**
 * The closed-form Hermite part. Frame: the longest edge (length W) along x′, apex at (uW, H), m = max(u, 1 − u).
 * |f − Πf| ≤ [K′40 W⁴ + 4·1.03·g(m)·K′31 W³H + 6 K′22 m²W²H² + 4 K′13 m W H³ + K′04 H⁴]/384 with
 * g(m) = max(m³, .185 + .2(m − ½)): each term ≥ the per-partial kernel-norm sup (min ratio ≥ .9998, covered by
 * HERM_MARGIN). Kf(phi): the 5 partial bounds in the frame at angle phi, or null (then null).
 */
export const hermClosed = (P, Kf) => {
  let L2 = -1, e = 0; for (let i = 0; i < 3; i++) { const p = P[i], q = P[(i + 1) % 3], l = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2; if (l > L2) { L2 = l; e = i } }
  const a = P[e], b = P[(e + 1) % 3], o = P[(e + 2) % 3], ex = b[0] - a[0], ey = b[1] - a[1], W = Math.sqrt(L2)
  const u = ((o[0] - a[0]) * ex + (o[1] - a[1]) * ey) / L2, H = Math.abs(ex * (o[1] - a[1]) - ey * (o[0] - a[0])) / W, m = Math.max(u, 1 - u)
  const g = Math.max(m ** 3, .185 + .2 * (m - .5)), K = Kf(Math.atan2(ey, ex)); if (!K) return null
  return HERM_MARGIN * (K[0] * W ** 4 + 4 * 1.03 * g * K[1] * W ** 3 * H + 6 * K[2] * m * m * L2 * H * H + 4 * K[3] * m * W * H ** 3 + K[4] * H ** 4) / 384 * (1 + 2 ** -40)
}

/**
 * The envelope bound for the same exact data in the same frame (longest edge W along x′, apex (uW, ±H): a reflection
 * in x′ keeps the |K′| bounds). It rounds upward itself, so no HERM_MARGIN. null where not finite.
 */
export const hermEnv = (P, K) => {
  let L2 = -1, e = 0; for (let i = 0; i < 3; i++) { const p = P[i], q = P[(i + 1) % 3], l = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2; if (l > L2) { L2 = l; e = i } }
  const a = P[e], b = P[(e + 1) % 3], o = P[(e + 2) % 3], ex = b[0] - a[0], ey = b[1] - a[1], W = Math.sqrt(L2)
  const u = Math.min(1, Math.max(0, ((o[0] - a[0]) * ex + (o[1] - a[1]) * ey) / L2)), H = Math.abs(ex * (o[1] - a[1]) - ey * (o[0] - a[0])) / W
  const h = envelopeBound(W, H, u, K); return Number.isFinite(h) ? h * (1 + 2 ** -40) : null
}

/**
 * The Hermite part for a field with per-frame K (kq(phi) → the 5 partial bounds in frame phi, or null): the least of
 * the closed form, the max-K table C_H·HERM_MARGIN·max(K)·L⁴ and the envelope, all in the longest-edge frame with the
 * K the closed form queried. null where the closed form has no K.
 */
export function hermFrame(P, kq) {
  let Kq = null; let h = hermClosed(P, phi => (Kq = kq(phi), Kq))
  if (h !== null) {
    const [L2, A, B] = longestEdgeAngles(P)
    const bi = Math.min(59, Math.floor(A)), bj = Math.max(bi, Math.min(Math.floor((180 - bi) / 2), Math.floor(B))), CT = hermTable(bi, bj) ?? hermTable(bi, bj - 1)
    if (CT !== undefined) { const ht = CT * HERM_MARGIN * maxOf(Kq) * L2 * L2 * (1 + 2 ** -40); if (ht < h) h = ht }
    const he = hermEnv(P, Kq); if (he !== null && he < h) h = he
  }
  return h
}

// ---- the 16-part sups

const casteljau = (c, n, u) => { const o = new Map(); for (let i = n - 1; i >= 0; i--) for (let j = n - 1 - i; j >= 0; j--) { const k = n - 1 - i - j; o.set(i + ',' + j + ',' + k, u[0] * c.get((i + 1) + ',' + j + ',' + k) + u[1] * c.get(i + ',' + (j + 1) + ',' + k) + u[2] * c.get(i + ',' + j + ',' + (k + 1))) } return o }
const blossom = (b, u, v, w) => { let c = new Map(TRI.map(([i, j, k], q) => [i + ',' + j + ',' + k, b[q]])); c = casteljau(c, 3, u); c = casteljau(c, 2, v); c = casteljau(c, 1, w); return c.get('0,0,0') }
const unit = p => { const e = new Array(10).fill(0); e[p] = 1; return e }
const restrictMatrix = Q => TRI.map(([i, j, k]) => { const pts = [...Array(i).fill(Q[0]), ...Array(j).fill(Q[1]), ...Array(k).fill(Q[2])]; return Array.from({length: 10}, (_, p) => blossom(unit(p), pts[0], pts[1], pts[2])) })
// 16 parts: the 4×4 uniform grid of the reference triangle
const PARTS = []
for (let i = 0; i < 4; i++) for (let j = 0; i + j < 4; j++) {
  const B = (a, b) => [1 - (a + b) / 4, a / 4, b / 4]
  PARTS.push([B(i, j), B(i + 1, j), B(i, j + 1)])
  if (i + j < 3) PARTS.push([B(i + 1, j), B(i + 1, j + 1), B(i, j + 1)])
}
const PR = PARTS.map(restrictMatrix)

/** The value remainder |R(z)| for an offset (du, dv) in the frame of K = [K40, K31, K22, K13, K04]. */
export const rhoV = (K, du, dv) => { du = Math.abs(du); dv = Math.abs(dv); const u2 = du * du, v2 = dv * dv; return (K[0] * u2 * u2 + 4 * K[1] * u2 * du * dv + 6 * K[2] * u2 * v2 + 4 * K[3] * du * v2 * dv + K[4] * v2 * v2) / 24 }
const rhoGu = (K, du, dv) => { du = Math.abs(du); dv = Math.abs(dv); return (K[0] * du * du * du + 3 * K[1] * du * du * dv + 3 * K[2] * du * dv * dv + K[3] * dv * dv * dv) / 6 }
const rhoGv = (K, du, dv) => { du = Math.abs(du); dv = Math.abs(dv); return (K[1] * du * du * du + 3 * K[2] * du * du * dv + 3 * K[3] * du * dv * dv + K[4] * dv * dv * dv) / 6 }
// the 15 lattice points (part corners) and, per part, the indices of its corners
const LAT = [], LIDX = new Map()
for (let a = 0; a <= 4; a++) for (let b = 0; a + b <= 4; b++) { LIDX.set(a + ',' + b, LAT.length); LAT.push([1 - (a + b) / 4, a / 4, b / 4]) }
const PCI = PARTS.map(Q => Q.map(l => LIDX.get(Math.round(l[1] * 4) + ',' + Math.round(l[2] * 4))))

// Parts in a fixed order (the corner parts, then the edge parts, then the interior: where the remainder from the data is
// largest), starting with the part that was worst in the previous call
const ORDER = [0, 6, 15, 7, 12, 2, 4, 14, 11, 1, 3, 5, 8, 10, 13, 9]
const RHB = new Float64Array(150), RHD = new Uint8Array(15); let lastWorst = 0
/**
 * The Hermite part in the frame at angle phi with K (5 partial bounds over the triangle's hull in that frame). Once one
 * part reaches `need` that frame cannot lower the caller's bound: the scan stops and returns that part (≥ need); below
 * need the value is the max over all parts.
 */
export function hermite(P, cen, sups, phi, K, need = Infinity) {
  const c = Math.cos(phi), s = Math.sin(phi), ac = Math.abs(c), as = Math.abs(s)
  RHD.fill(0)
  // ρ at lattice point li: 3 corner values, 3×2 corner gradients, centre value (10 per point)
  const pt = li => { if (RHD[li]) return; RHD[li] = 1; const l = LAT[li], px = l[0] * P[0][0] + l[1] * P[1][0] + l[2] * P[2][0], py = l[0] * P[0][1] + l[1] * P[1][1] + l[2] * P[2][1], o = li * 10
    for (let i = 0; i < 3; i++) { const dx = P[i][0] - px, dy = P[i][1] - py, du = c * dx + s * dy, dv = -s * dx + c * dy
      RHB[o + i] = rhoV(K, du, dv); const gu = rhoGu(K, du, dv), gv = rhoGv(K, du, dv); RHB[o + 3 + 2 * i] = ac * gu + as * gv; RHB[o + 4 + 2 * i] = as * gu + ac * gv }
    const dx = cen[0] - px, dy = cen[1] - py; RHB[o + 9] = rhoV(K, c * dx + s * dy, -s * dx + c * dy) }
  let worst = 0, arg = lastWorst
  for (let n = -1; n < ORDER.length; n++) { const pi = n < 0 ? lastWorst : ORDER[n]; if (n >= 0 && pi === lastWorst) continue
    const so = 10 * pi, [a, b, d] = PCI[pi]; pt(a); pt(b); pt(d); const A = 10 * a, B = 10 * b, D = 10 * d; let part = 0
    for (let i = 0; i < 10; i++) part += sups[so + i] * Math.max(RHB[A + i], RHB[B + i], RHB[D + i])
    if (part > worst) { worst = part; arg = pi; if (worst >= need) break } }
  lastWorst = arg
  return worst
}

/** The fit part: Σ_v (sup|φ_gx|·E_v.x + sup|φ_gy|·E_v.y) + sup|φ_c|·E_c + the value error δ on the corners. */
export function fitPart(sups, E, Ec, delta) {
  let worst = 0
  for (let o = 0; o < sups.length; o += 10) { let s = sups[o + 9] * Ec; for (let i = 0; i < 3; i++) s += sups[o + 3 + 2 * i] * E[i][0] + sups[o + 4 + 2 * i] * E[i][1] + sups[o + i] * delta; worst = Math.max(worst, s) }
  return worst
}

// The controls are affine in the geometry. value_i: corner 1, its two edge controls 1, b111 −7/6; centre: b111 27/6;
// gradient of corner i along d: edge control (i, j) d·(P_j − P_i)/3, b111 −½ Σ_j d·(P_j − P_i)/3.
const IDX = new Map(TRI.map(([i, j, k], q) => [i + ',' + j + ',' + k, q]))
const cornerQ = i => IDX.get([0, 1, 2].map(m => m === i ? 3 : 0).join(','))
const edgeQ = (i, j) => IDX.get([0, 1, 2].map(m => m === i ? 2 : m === j ? 1 : 0).join(','))
const Q111 = IDX.get('1,1,1')
const vec = f => { const b = new Array(10).fill(0); f(b); return b }
const VAL = [0, 1, 2].map(i => vec(b => { b[cornerQ(i)] = 1; for (const j of [0, 1, 2]) if (j !== i) b[edgeQ(i, j)] = 1; b[Q111] = -7 / 6 }))
const CEN = vec(b => { b[Q111] = 27 / 6 })
const PSI = new Map(); for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) if (i !== j) PSI.set(i * 3 + j, vec(b => { b[edgeQ(i, j)] = 1 / 3; b[Q111] = -1 / 6 }))
const apply = (R, b) => R.map(row => { let s = 0; for (let p = 0; p < 10; p++) s += row[p] * b[p]; return s })
const RVAL = PR.map(R => VAL.map(b => apply(R, b))), RCEN = PR.map(R => apply(R, CEN)), RPSI = PR.map(R => new Map([...PSI].map(([k, b]) => [k, apply(R, b)])))
const supAbs = v => { let m = 0; for (const x of v) m = Math.max(m, Math.abs(x)); return m }
const SVAL = RVAL.map(r => r.map(supAbs)), SCEN = RCEN.map(supAbs)
// per part and corner the two edge-control vectors, the other corners' indices fixed
const JS = [[1, 2], [0, 2], [0, 1]]
const RPSIA = RPSI.map(m => [0, 1, 2].map(i => [new Float64Array(m.get(i * 3 + JS[i][0])), new Float64Array(m.get(i * 3 + JS[i][1]))]))
// Per part and corner, only the edge-control pairs (a_q, b_q) that can attain max_q |da·a_q + db·b_q|: those with
// ±(a_q, b_q) on the convex hull of {±(a_q, b_q)} (collinear hull points kept). An interior point's value is a convex
// combination of hull values, so the max is the same (up to the products' rounding, covered by the bound's 2⁻⁴⁰ factor).
const hullIdx = (a, b) => { const pts = []; for (let q = 0; q < 10; q++) if (a[q] || b[q]) pts.push([a[q], b[q], q], [-a[q], -b[q], q])
  pts.sort((u, v) => u[0] - v[0] || u[1] - v[1]); const cr = (o, u, v) => (u[0] - o[0]) * (v[1] - o[1]) - (u[1] - o[1]) * (v[0] - o[0])
  const half = list => { const h = []; for (const p of list) { while (h.length >= 2 && cr(h[h.length - 2], h[h.length - 1], p) < 0) h.pop(); h.push(p) } return h }
  const keep = new Set([...half(pts), ...half(pts.slice().reverse())].map(p => p[2])); return [...keep].sort((x, y) => x - y) }
const HAB = RPSIA.map(r => r.map(([a, b]) => { const ix = hullIdx(a, b), o = new Float64Array(2 * ix.length); ix.forEach((q, k) => { o[2 * k] = a[q]; o[2 * k + 1] = b[q] }); return o }))
// A template holding the fixed entries (SVAL, SCEN), copied as a plain double array (a typed array of 160 is allocated off
// the heap: slower per triangle)
const SUPT = new Array(160).fill(.5).fill(0); for (let pi = 0; pi < 16; pi++) { for (let i = 0; i < 3; i++) SUPT[10 * pi + i] = SVAL[pi][i]; SUPT[10 * pi + 9] = SCEN[pi] }

/**
 * Per part (10 entries at 10·pi) and data functional (corner values, corner gradients in axis components, the centre):
 * sup |φ_i| on the part. `res`: a recycled table (its constant entries are the template's and are never written; every
 * geometric entry is overwritten), else a fresh copy of the template.
 */
export function partSupsHull(P, res = SUPT.slice()) {
  for (let i = 0; i < 3; i++) { const j0 = JS[i][0], j1 = JS[i][1], x0 = P[j0][0] - P[i][0], y0 = P[j0][1] - P[i][1], x1 = P[j1][0] - P[i][0], y1 = P[j1][1] - P[i][1]
    for (let pi = 0; pi < 16; pi++) { const o = 10 * pi, h = HAB[pi][i], n = h.length; let mx = 0, my = 0
      for (let k = 0; k < n; k += 2) { const a = h[k], b = h[k + 1], vx = Math.abs(x0 * a + x1 * b), vy = Math.abs(y0 * a + y1 * b); if (vx > mx) mx = vx; if (vy > my) my = vy }
      res[o + 3 + 2 * i] = mx; res[o + 4 + 2 * i] = my } }
  return res
}

/** The same sups over every edge-control pair (no hull pruning): the noise rule's Lebesgue constant reads it. */
export function partSupsFast(P) {
  const res = new Float64Array(PR.length * 10)
  for (let pi = 0; pi < PR.length; pi++) { const o = 10 * pi
    for (let i = 0; i < 3; i++) { res[o + i] = SVAL[pi][i]
      const j0 = JS[i][0], j1 = JS[i][1], a = RPSIA[pi][i][0], b = RPSIA[pi][i][1]
      const x0 = P[j0][0] - P[i][0], y0 = P[j0][1] - P[i][1], x1 = P[j1][0] - P[i][0], y1 = P[j1][1] - P[i][1]
      for (let c = 0; c < 2; c++) { const dx = c ? 0 : 1, dy = c ? 1 : 0, da = dx * x0 + dy * y0, db = dx * x1 + dy * y1
        let m = 0; for (let q = 0; q < 10; q++) { const v = Math.abs(da * a[q] + db * b[q]); if (v > m) m = v } res[o + 3 + 2 * i + c] = m } }
    res[o + 9] = SCEN[pi] }
  return res
}
