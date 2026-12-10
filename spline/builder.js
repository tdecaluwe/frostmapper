// The spline builder: certified metric-Delaunay refinement of a triangulation
// of the extent, one cubic Bernstein–Bézier patch per leaf triangle.
//
// Data per leaf: the field's value at its corners, a gradient at each corner
// (own finite-difference stencils; cubic-exact fits to nearby samples where a
// corner has no sample) and the value at its centroid. The ten Bézier
// controls are the cubic Hermite interpolant of those data (bezier.js), so
// two leaves sharing an edge share the edge's cubic: the spline is C⁰ where
// the triangulation is conforming (Delaunay insertion keeps it so).
//
// Certificate per leaf (certificate.js): |s − f| ≤ H + F + rounding, H the
// Hermite part of exact data (∝ K·L⁴, K a proved bound on the field's 4th
// derivatives over the leaf's box) and F the fit part (the data's errors:
// gradient errors E_v, centre error, value error δ, each times the sup of
// its functional on the leaf). Where K is unknown, the measured rule: the
// patch checked against fresh samples on the degree-4 lattice and against
// its parent generation's patch (uncertified: `nok`).
//
// Refinement: the worst failing leaf (a max-heap on its bound) gets a new
// vertex at its circumcentre in the local metric M (from K in the data's
// gradient frame: a step of metric length 1 has about the same order-4
// remainder in every direction), inserted by Bowyer–Watson in M's
// coordinates; a point outside the leaf moves toward the metric incentre.
// Every inserted point is at least minLen/2 from every vertex, minLen the
// extent's larger side / 4096, so refinement terminates; a leaf that cannot
// be refined further is unresolved. A final pass re-certifies every leaf
// with fresh functionals.
//
// Clipping (fields with a domain): a leaf with sampled and unsampled corners
// is certified as its pieces (cut points on its edges at the domain's
// boundary). Jumps and noise: jump.js, noise.js.
import * as SC from './certificate.js'
import {cubicFunctional, controlFunctionals, evalBez, betaOf} from './bezier.js'
import {Grad, NOVT, Tri, Done, SCache} from './records.js'
import {Noise} from './noise.js'
import {Jump} from './jump.js'
import {dagLocate} from './locate.js'

const angDeg = (u, v, w) => { const x1 = v[0] - u[0], y1 = v[1] - u[1], x2 = w[0] - u[0], y2 = w[1] - u[1]; return Math.atan2(Math.abs(x1 * y2 - y1 * x2), x1 * x2 + y1 * y2) * 180 / Math.PI }
// Math.hypot(a, b), bitwise V8's for two arguments (no allocation per call)
const hypot2 = (a, b) => { const x = Math.abs(a), y = Math.abs(b); if (x === Infinity || y === Infinity) return Infinity; if (x !== x || y !== y) return NaN; const m = x > y ? x : y; if (m === 0) return 0; const p = x / m, q = y / m; return Math.sqrt(p * p + q * q) * m }
// the longest edge of triangle P
const maxEdge = P => Math.max(hypot2(P[0][0] - P[1][0], P[0][1] - P[1][1]), hypot2(P[1][0] - P[2][0], P[1][1] - P[2][1]), hypot2(P[2][0] - P[0][0], P[2][1] - P[0][1]))
const orient = (ax, ay, bx, by, cx, cy) => (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
const KD_BIN = [1, 4, 6, 4, 1], KD_MJ = [0, 1, 2, 3, 4].map(j => (j === 0 || j === 4) ? 1 : ((4 - j) / 4) ** ((4 - j) / 2) * (j / 4) ** (j / 2))

/**
 * field: the hooks the builder reads
 *   at(p)            the field's value at p = [x, y] (null or a throw: none)
 *   K4(r)            frame K: r = {phi, a0, a1, b0, b1}, the rectangle [a0, a1]×[b0, b1] in the frame rotated by phi;
 *                    → [K40, K31, K22, K13, K04] bounding each 4th partial there, or null
 *   K4s(box, need)   scalar K over an axis box (the alternative to K4), refined toward need; null where unknown
 *   K4cached(box)    scalar K from what K4s already bounded (no new work), or null
 *   K5(box)          K₅ for the hexagonal gradient stencil (harmonic fields only)
 *   kIso             K4s bounds every directional 4th derivative (harmonic and 1-D fields)
 * o: {tolerance, extent, evalErr (δ: |at(p) − f(p)|), certificates, domain (a Domain or null)}
 */
export class Builder {
  constructor(field, o = {}) {
    this.f = field; this.o = o
    this.tau = o.tolerance ?? .003
    this.E = o.extent ?? [0, 0, 1, 1]
    this.delta = o.evalErr ?? 1e-12
    // a frame-K field: frames from the data's gradients, edges ordered by their order-4 measure, gradient fits
    // reweighted by K; a scalar-K field: the axis frame, Euclidean edge order, plain fits
    this.frameK = !!field.K4
    this.kIso = !!field.kIso
    this.vgMode = field.K5 ? 'hex' : 'g6' // vertex gradients: the hexagonal stencil on harmonic fields, else the g6 stencil
    const dom = o.domain ?? null
    this.outV = dom ? (x, y) => dom.outV(x, y) : null
    this.outT = dom ? P => dom.outT(P) : null
    this.offT = dom ? P => dom.outT(P, 0) : null // outside the polygon, maybe within the band
    this.crossEdge = dom ? (p, q) => dom.crossEdge(p, q) : null
    this.band = dom ? dom.band : undefined
    this.extrap = !!dom // corners without a sample: values extrapolated by fits (the domain's edge)
    this.X = new Float64Array(1024); this.Y = new Float64Array(1024); this.FV = new Float64Array(1024); this.nV = 0; this.vt = []
    this.T = [] // Tri records
    this.evals = 0; this.stats = {inserts: 0, bounds: 0, k4: 0}
    this.gcache = new Map() // vertex → Grad
    this.ccache = new Map() // triangle → centre functional {ids, w, x, y}
    this.bcache = new Map() // triangle → bound record
    this.mcache = new Map() // edge key → measure
    this.kbT = new Int32Array(1024).fill(-1); this.kbK = new Float64Array(1024)
    this.Eup = undefined; this.cutL = undefined; this.cuts = undefined; this.dead = undefined
    this.deferC = undefined; this.eager = undefined; this.fitG = undefined; this.fitWatch = undefined
    this.frozenC = undefined; this.frozenG = undefined; this.inq = undefined; this.iso = undefined
    this.kMaxG = undefined; this.maybeG = undefined
    this.minLen2 = undefined; this.n0 = undefined; this.parSt = undefined; this.parStamp = undefined; this.queue = undefined
    this.rgen = undefined; this.roots = undefined; this.rs = undefined; this.sbKnull = undefined; this.sbProv = undefined; this.sbProvRec = undefined
    this.scache = undefined; this.stale = undefined; this.stamp = undefined; this.unres = undefined
    this.vcell = undefined; this.vgrid = undefined
    this.noise = new Noise(this); this.jump = new Jump(this)
    this.noUp = false
    this.checking = false; this.checkNew = 0 // check() in progress; uncached samples it asked for (refused)
    // the certificate's yields (certify): a cap on how many are taken (a test hook: 1 = the a-priori bound only); per
    // triangle under check() the number its stored record took; per later yield, how often it was reached and passed
    this.maxYields = o.maxYields ?? Infinity; this.capOf = null
    this.ystats = {reach: [], pass: []}
  }
  key(a, b) { return a < b ? a * 4194304 + b : b * 4194304 + a }
  addV(x, y, val) { return this.node(x, y, val !== undefined ? val : this.outV && this.outV(x, y) ? null : this.sample(x, y), false) }
  // A new vertex (iso: an isolated node, a stencil or cut point, in no triangle) at (x, y), value f (null: none). The
  // vertex store: X, Y, FV (NaN: no value) typed arrays grown by doubling, nV vertices; vt per vertex its leaf triangles in
  // ascending order (NOVT for an isolated node)
  node(x, y, f, iso) {
    if (this.nV === this.X.length) { const n = 2 * this.X.length, g = a => { const b = new Float64Array(n); b.set(a); return b }; this.X = g(this.X); this.Y = g(this.Y); this.FV = g(this.FV) }
    const i = this.nV++; this.X[i] = x; this.Y[i] = y; this.FV[i] = f === null ? NaN : f
    this.vt.push(iso ? NOVT : []); if (iso) (this.iso ??= [])[i] = true
    return i }
  fv(v) { const f = this.FV[v]; return f === f ? f : null } // the vertex's value, null where none
  has(v) { const f = this.FV[v]; return f === f } // whether the vertex has a value
  // every sample goes through the cache: a check point that later becomes a vertex is not evaluated twice
  sample(x, y) {
    const sc = this.scache ??= new SCache(), c = sc.get(x, y); if (c !== undefined) return c
    if (this.checking) { this.checkNew++; return null } // check() samples nothing the build did not
    this.evals++; let v; try { v = this.f.at([x, y]) } catch { v = null } v = Number.isFinite(v) ? v : null
    sc.set(x, y, v); return v }
  addT(a, b, c, depth) {
    const t = this.T.length; this.T.push(new Tri([a, b, c], null, depth))
    this.vt[a].push(t); this.vt[b].push(t); this.vt[c].push(t) // t is the largest id: each list stays ascending
    return t
  }
  // the edge's other leaf triangle: the first (ascending) leaf at a other than t that has b as a corner
  otherT(a, b, t) { const l = this.vt[a]; for (let i = 0; i < l.length; i++) { const u = l[i]; if (u === t) continue; const v = this.T[u].v; if (v[0] === b || v[1] === b || v[2] === b) return u } return undefined }
  removeT(t) {
    const v = this.T[t].v, a = v[0], b = v[1], c = v[2]
    for (const w of [a, b, c]) { const l = this.vt[w]; l.splice(l.indexOf(t), 1) }
  }
  init() {
    const [x0, y0, x1, y1] = this.E
    // start grid: n0 × n0 cells, 2 triangles each (n0 = 3: the fewest with 4 node values per axis, cubic unisolvence)
    const n = this.n0 = 3, V = []
    for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) V.push(this.addV(x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * j / n))
    this.roots = []
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const a = V[j * (n + 1) + i], b = a + 1, d = a + n + 1, c = d + 1; this.roots.push(this.addT(a, b, c, 0), this.addT(a, c, d, 0)) }
  }
  ring(v, k) { // vertices within k graph steps (stamp-based BFS)
    if (!this.rs || this.rs.length < this.nV) { this.rs = new Int32Array(2 * this.nV + 64); this.rgen = 0 }
    const st = this.rs, gen = ++this.rgen, out = [v]
    st[v] = gen
    let lo = 0
    for (let s = 0; s < k; s++) {
      const hi = out.length
      for (let i = lo; i < hi; i++) for (const t of this.vt[out[i]]) { const tv = this.T[t].v; for (let j = 0; j < 3; j++) { const w = tv[j]; if (st[w] !== gen) { st[w] = gen; out.push(w) } } }
      if (out.length === hi) break
      lo = hi
    }
    return out
  }
  // ----------------------------------------------------------- gradients
  // Hexagonal stencil (harmonic fields: f.K5 set): six samples at V ± s·u_k (u_k at 0°, 120°, 240°),
  // d_k = (f(V + s u_k) − f(V − s u_k))/(2s), ∇f ≈ (2/3)Σ d_k u_k. d_k = ∂_k f + s²∂_k³f/6 + R_k, |R_k| ≤ K₅s⁴/120
  // (K₅ ≥ every directional 5th derivative on the segments); Σ_k ∂_k³f·u_k = Re(G‴)·Σu_k = 0 for harmonic f = Re G
  // (e^{3iθ_k} = 1). Per axis: E_x = (2/3)Σ|u_kx|·(K₅s⁴/120 + δ/s) = (4/3)(…), E_y = (2/√3)(…), plus rounding.
  // s = 2^⌊log₂(30δ/K₅)^⅕⌋ (the minimiser), K₅ over the ±s box. Taken only where its E is below the g6 stencil's predicted E.
  hexGrad(v) { if (!this.has(v)) return null
    const x = this.X[v], y = this.Y[v], d0 = this.delta, h = Math.sqrt(this.minLen2), E = this.E, p2 = z => 2 ** Math.floor(Math.log2(z))
    let K = this.f.K5([x - h, y - h, x + h, y + h]); if (K === null) return null
    let s = Math.min(p2(h), p2(Math.pow(30 * d0 / Math.max(K, 1e-300), 1 / 5)))
    { const s1 = p2(Math.pow(30 * d0 / Math.max(K, 1e-300), 1 / 5)); if (s1 > h) { const K2 = this.f.K5([x - s1, y - s1, x + s1, y + s1]); if (K2 !== null) { const s2 = Math.min(s1, p2(Math.pow(30 * d0 / Math.max(K2, 1e-300), 1 / 5))); if (s2 > s) { s = s2; K = K2 } } } }
    const base = K * s ** 4 / 120 + d0 / s
    // the g6 stencil's predicted E is ≥ 2δ/p2(h/3) whatever its K (its step ≤ p2(h/3)): where hex's E is below that on
    // both axes, hex wins without the K query
    const lbG6 = 2 * d0 / p2(h / 3), sure = 4 / 3 * base < lbG6 && 2 / Math.sqrt(3) * base < lbG6
    const Kq = sure ? null : this.kFrame(0, [[x - h, y - h], [x + h, y + h]]); let Eg6 = null
    if (Kq) Eg6 = [0, 1].map(ax => { const Ka = Math.max(ax ? Kq[4] : Kq[0], 1e-300), s6 = Math.min(p2(h / 3), p2(Math.pow(3 * d0 / Ka, 1 / 4))); return Ka * s6 ** 3 / 6 + 2 * d0 / s6 })
    if (Eg6 && !(4 / 3 * base < Eg6[0] && 2 / Math.sqrt(3) * base < Eg6[1])) return null
    const U = [[1, 0], [-.5, Math.sqrt(3) / 2], [-.5, -Math.sqrt(3) / 2]], ids = [], gx = [], gy = []; let fm = 0
    for (const u of U) for (const sg of [1, -1]) { const p = x + sg * s * u[0], q = y + sg * s * u[1]
      if (p < E[0] || p > E[2] || q < E[1] || q > E[3] || this.outV && this.outV(p, q)) return null }
    for (const u of U) for (const sg of [1, -1]) { const p = x + sg * s * u[0], q = y + sg * s * u[1], f = this.sample(p, q); if (f === null) return null; fm = Math.max(fm, Math.abs(f))
      const id = this.node(p, q, f, true)
      // (the node's float position vs x ± s·u: |Δp| ≤ 2⁻⁵²(|x| + s): its effect is a rounding-size term, charged below with the values')
      ids.push(id); gx.push(2 / 3 * sg * u[0] / (2 * s)); gy.push(2 / 3 * sg * u[1] / (2 * s)) }
    const rnd = 16 * 2 ** -53 * fm * 2 / s
    const g = new Grad(ids, gx, gy, 0, 'hex'); g.fd = true; g.hex = true
    g.E = [(4 / 3 * (base + rnd)) * (1 + 2 ** -40), (2 / Math.sqrt(3) * (base + rnd)) * (1 + 2 ** -40)]
    return g }
  // Own-stencil gradient: per axis its own samples (isolated points, never mesh vertices), step s a power of 2 from
  // (3δ/K)^¼ (truncation vs noise), K over a square ⊇ the stencil; E per axis component bounds |g − ∇f| (+ rounding).
  // upgrade: the central stencil in place of g6 (bound(): a failing certificate that would pass with it).
  fdGrad(v, upgrade = false) {
    if (!upgrade && this.vgMode === 'hex' && !this.noise.active) { const g = this.hexGrad(v); if (g) return g }
    const x = this.X[v], y = this.Y[v], h = Math.sqrt(this.minLen2), E = this.E
    // the square of half-side b about v (clipped to the extent; it still holds every stencil node, which lie in the extent)
    const sq = (b = h) => [[Math.max(E[0], x - b), Math.max(E[1], y - b)], [Math.min(E[2], x + b), Math.min(E[3], y + b)]]
    let K = this.kFrame(0, sq())
    // K unknown: K measured per axis from the stencil's own 5-point fourth difference (uncertified: E = ∞, so no split
    // certificate uses it; the measured rule measures the patch). Start: ±2s within v's shortest incident edge;
    // s ← 2^⌊log2 (3δ/K̂)^¼⌋ while it shrinks (≤ 3 steps)
    let meas = false
    if (!K) { meas = true; K = [0, 0, 0, 0, 0] }
    const fm0 = Math.abs(this.fv(v) ?? 0)
    const ins = (p, q) => p >= E[0] && p <= E[2] && q >= E[1] && q <= E[3]
    // per axis: g6 (below), Richardson central (exact to degree 4; error ≤ K s³/6 + 1.5 δ/s) if ±2s lies in the extent,
    // else one-sided cubic-exact (−11f0 + 18f1 − 9f2 + 2f3)/(6s) (error ≤ 2.25 K s³ + (20/3) δ/s)
    const ids = [], wu = new Float64Array(8), ww = new Float64Array(8), Eax = [], sArr = [], sts = []
    for (let ax = 0; ax < 2; ax++) {
      // step: s = 2^⌊log2 (3δ/K)^¼⌋ (the error's minimiser), K over the square of half-side 3s about v ⊇ every node
      // (central ±2s, one-sided 3s). Not capped by minLen: from the ±minLen square's K (s ≤ minLen/3 covered by it),
      // a larger s is tried with K re-queried over ±3s, twice at most; s kept only where its K covers it. Invariant:
      // Ka is K over a square of half-side ≥ 3s. Then halved until a stencil fits in the extent.
      const d = ax ? [-0, 1] : [1, 0], j = ax ? 4 : 0, p2 = v => 2 ** Math.floor(Math.log2(v)), opt = k => p2(Math.pow(3 * this.delta / Math.max(k, 1e-300), 1 / 4))
      let Ka = Math.max(K[j], 1e-300), s = Math.min(p2(h / 3), opt(Ka)); if (!(s > 0)) s = p2(h / 3)
      // a stencil point is usable where it lies in the extent and its sample is defined (a null one: the stencil turns away)
      const use = (k, s) => { const p = x + k * s * d[0], q = y + k * s * d[1]; if (!ins(p, q) || this.outV && this.outV(p, q)) return null; return this.sample(p, q) }
      const ext = Math.max(E[2] - E[0], E[3] - E[1])
      if (meas) { let lmin = Infinity; for (const t of this.vt[v]) for (const u of this.T[t].v) if (u !== v) lmin = Math.min(lmin, Math.hypot(this.X[u] - x, this.Y[u] - y))
        if (this.cutL?.[v]) lmin = Math.min(lmin, this.cutL[v])
        if (!(lmin < Infinity) || !this.has(v)) return null
        s = Math.max(p2(lmin / 2), p2(h / 3))
        // the fourth difference on 5 usable points: centred (−2…2), else one-sided (0…4, either way)
        const d4 = s => { for (const ks of [[-2, -1, 0, 1, 2], [0, 1, 2, 3, 4], [0, -1, -2, -3, -4]]) { const f = ks.map(k => k ? use(k, s) : this.fv(v)); if (f.every(z => z !== null)) return Math.abs(f[0] - 4 * f[1] + 6 * f[2] - 4 * f[3] + f[4]) } return null }
        for (let it = 0; it < 3; it++) { let D4 = d4(s); while (D4 === null && s / 2 >= h / 3) { s /= 2; D4 = d4(s) } if (D4 === null) return null
          Ka = Math.max(D4 / s ** 4, 1e-300)
          const s2 = D4 > 16 * this.delta ? opt(Ka) : s; if (!(s2 < s)) break; s = Math.max(s2, p2(h / 3)) } }
      for (let it = 0, t = opt(Ka); !meas && it < 2 && t > s && 3 * t <= ext; it++) {
        const K2 = this.kFrame(0, sq(3 * t)); if (!K2) break
        const t2 = opt(K2[j]); if (t2 >= t) { s = t; Ka = Math.max(K2[j], 1e-300); break } // K2 covers ±3t
        if (t2 > s) { s = t2; Ka = Math.max(K2[j], 1e-300) } // ±3t ⊇ ±3t2: covered
        t = t2 }
      const fits = s => { const at = k => [x + k * s * d[0], y + k * s * d[1]]; return [-2, 2].every(k => ins(...at(k))) || ins(...at(3)) || ins(...at(-3)) }
      while (!fits(s) && s > 1e-300) s /= 2
      const at = k => [x + k * s * d[0], y + k * s * d[1]]
      let st = null
      const okk = ks => ks.every(k => use(k, s) !== null)
      // g6 (default): 3 new samples per axis, nodes −1, 0, 1, 2 (v itself the 0 node; cubic-exact, weights
      // (−1/3, −1/2, 1, −1/6)/s; error ≤ Σ|w_i| K|k_i s|⁴/24 = K s³/6 + 2 δ/s, the same Taylor bound as the central
      // stencil's), mirrored where 2s does not fit; not where the noise module's global σ raised δ (its local check reads
      // the central stencil's own 4th difference). A triangle whose certificate fails but would pass with its g6 corners'
      // central E upgrades them (bound(): one more sample per axis, the central nodes ±s, ±2s ⊇ g6's)
      if (!upgrade && !meas && !this.noise.floor) for (const sg of [1, -1]) if (!st && okk([-sg, sg, 2 * sg])) st = {ks: [-sg, 0, sg, 2 * sg], w: Float64Array.from([-1 / 3, -1 / 2, 1, -1 / 6], w => sg * w / s), err: Ka * s ** 3 / 6 + 2 * this.delta / s, wsum: 2 / s, dn: 2}
      if (!st && okk([-2, -1, 1, 2])) st = {ks: [1, -1, 2, -2], w: Float64Array.from([8, -8, -1, 1], w => w / (12 * s)), err: Ka * s ** 3 / 6 + 1.5 * this.delta / s, wsum: 18 / (12 * s), dn: undefined}
      else for (const sg of [1, -1]) if (!st && okk([sg, 2 * sg, 3 * sg])) st = {ks: [0, sg, 2 * sg, 3 * sg], w: Float64Array.from([-11, 18, -9, 2], w => sg * w / (6 * s)), err: 2.25 * Ka * s ** 3 + 20 / 3 * this.delta / s, wsum: 40 / (6 * s), dn: undefined}
      if (!st) return null
      sArr.push(s); sts.push({s, K: meas ? null : Ka, ks: st.ks, dn: st.dn, f: st.ks.map(k => k ? use(k, s) : this.fv(v))})
      let fm = fm0
      for (let i = 0; i < st.ks.length; i++) { let id
        if (st.ks[i] === 0) { if (!this.has(v)) return null; id = v } else { const [p, q] = at(st.ks[i]); const f = this.outV && this.outV(p, q) ? null : this.sample(p, q); if (f === null) return null
          id = this.node(p, q, f, true); fm = Math.max(fm, Math.abs(f)) }
        wu[ids.length] = ax ? 0 : st.w[i]; ww[ids.length] = ax ? st.w[i] : 0; ids.push(id) }
      Eax.push((st.err + 16 * 2 ** -53 * fm * st.wsum) * (1 + 2 ** -40))
    }
    const m = new Map(); for (let i = 0; i < ids.length; i++) { const o = m.get(ids[i]) ?? [0, 0]; o[0] += wu[i]; o[1] += ww[i]; m.set(ids[i], o) }
    const g = new Grad([...m.keys()], [...m.values()].map(o => o[0]), [...m.values()].map(o => o[1]), 0, 'fd'); g.fd = true
    g.E = meas ? [Infinity, Infinity] : Eax; g.s = sArr; if (meas) g.meas = true
    this.noise.vertex(v, g, sts) // the local noise check; may raise g.E
    if (!meas && sts.some(q => q.dn === 2)) g.up = {mode: true, E: g.E.map((e, a) => sts[a].dn === 2 ? e - 0.5 * this.delta / sts[a].s : e)}
    return g
  }
  watch(v, g) { g.watch = new Set(this.ring(v, g.k)); const W = this.fitWatch ??= new Map(); for (const w of g.watch) { let s = W.get(w); if (!s) W.set(w, s = new Set()); s.add(v) } }
  gradSig(v, kmax) { let sig = ''; for (let k = 2; k <= kmax; k++) sig += this.ring(v, k).filter(i => this.has(i)).join(',') + ';'; return sig }
  grad(v) {
    let g = this.gcache.get(v)
    if (g && this.frozenG.has(v)) return g
    if (g && this.maybeG.has(v)) { this.maybeG.delete(v); if (!(g.sig && this.gradSig(v, g.k) === g.sig)) { this.gcache.delete(v); g = null } else if (g.watch) this.watch(v, g) }
    if (g) return g
    if (this.has(v)) { g = this.fdGrad(v); if (g) { this.gcache.set(v, g); this.frozenG.add(v); return g } }
    // no own stencil (no sample at v, or none fits): a cubic-exact fit to the ring's samples
    g = null; this.fitG = (this.fitG ?? 0) + 1
    let prev = 0, sig = ''
    for (let k = 2; k <= 8 && !g; k++) {
      const ids = this.ring(v, k).filter(i => this.has(i))
      sig += ids.join(',') + ';'
      if (!this.has(v) && !this.extrap) break
      if (ids.length === prev) break
      prev = ids.length
      if (ids.length < 10) continue
      const xs = ids.map(i => this.X[i]), ys = ids.map(i => this.Y[i])
      let w = cubicFunctional(this.X[v], this.Y[v], xs, ys, 'g')
      if (w && this.frameK) {
        // re-fit with ρ_i = R̄(z_i − v), K4 over the segment's rectangle in the frame of this first gradient
        let gx = 0, gy = 0, ok = true
        for (let i = 0; i < ids.length; i++) { const f = this.fv(ids[i]); if (f === null) { ok = false; break } gx += w[0][i] * f; gy += w[1][i] * f }
        const phi = ok && (gx || gy) ? Math.atan2(gy, gx) : 0, c = Math.cos(phi), s = Math.sin(phi)
        const uv = c * this.X[v] + s * this.Y[v], vv = -s * this.X[v] + c * this.Y[v]
        const rho = ids.map(i => { const u = c * this.X[i] + s * this.Y[i], q = -s * this.X[i] + c * this.Y[i], du = Math.abs(u - uv), dv = Math.abs(q - vv)
          const K = this.K4({phi, a0: Math.min(u, uv), a1: Math.max(u, uv), b0: Math.min(q, vv), b1: Math.max(q, vv)}); if (!K) return Infinity
          return (K[0] * du ** 4 + 4 * K[1] * du ** 3 * dv + 6 * K[2] * du * du * dv * dv + 4 * K[3] * du * dv ** 3 + K[4] * dv ** 4) / 24 })
        if (rho.every(Number.isFinite)) { const w2 = cubicFunctional(this.X[v], this.Y[v], xs, ys, 'g', rho); if (w2) w = w2 }
      }
      if (w && !this.has(v)) { // no sample here (outside the domain): value extrapolated by a cubic-exact fit too
        const wv = cubicFunctional(this.X[v], this.Y[v], xs, ys, 'v'); if (!wv) w = null; else { g = new Grad(ids, w[0], w[1], k, sig); g.vw = wv }
        if (g && !(k <= this.kMaxG)) this.kMaxG = k
      } else if (w) { g = new Grad(ids, w[0], w[1], k, sig); if (!(k <= this.kMaxG)) this.kMaxG = k }
      if (ids.length >= this.nV) break
    }
    if (!g) { g = new Grad(null, undefined, undefined, 8, null); this.kMaxG = Math.max(this.kMaxG ?? 0, 8) }
    // watch: the ring its fit read (k steps); the fit can change only when an insertion changes an edge at one of these
    // vertices (touched() then marks it)
    this.watch(v, g)
    this.gcache.set(v, g); return g
  }
  // the centre functional: the centroid's own sample; where it is null (outside the domain, a tear) a cubic-exact fit to
  // nearby samples, frozen (so no centre ever depends on later insertions)
  centre(t) {
    let c = this.ccache.get(t)
    if (c) return c
    const [a, b, d] = this.T[t].v, cx = (this.X[a] + this.X[b] + this.X[d]) / 3, cy = (this.Y[a] + this.Y[b] + this.Y[d]) / 3
    c = null
    { const f = this.outV && this.outV(cx, cy) ? null : this.sample(cx, cy)
      if (f !== null) c = {ids: [-1 - t], w: [1], x: cx, y: cy}
      else this.frozenC.add(t) }
    if (!c) for (let k = 1, prev = 0; k <= 8 && !c; k++) {
      const s = new Set(); for (const v of [a, b, d]) for (const u of this.ring(v, k)) s.add(u)
      const ids = [...s].filter(i => this.has(i)); if (ids.length === prev) break; prev = ids.length; if (ids.length < 10) continue
      const w = cubicFunctional(cx, cy, ids.map(i => this.X[i]), ids.map(i => this.Y[i]), 'v')
      if (w) c = {ids, w, x: cx, y: cy, k}
      if (ids.length >= this.nV) break
    }
    if (!c) c = {ids: null, x: cx, y: cy}
    this.ccache.set(t, c); return c
  }
  gradValue(v) { const g = this.grad(v); if (!g.ids) return null; let gx = 0, gy = 0; for (let i = 0; i < g.ids.length; i++) { const f = this.fv(g.ids[i]); if (f === null) return null; gx += g.gx[i] * f; gy += g.gy[i] * f } return [gx, gy] }
  // candidate frames: the axis frame and (frame-K fields) each corner's data-gradient direction
  frames(vs) {
    const fr = [0]
    if (this.frameK) for (const v of vs) { const g = this.gradValue(v); if (g && (g[0] || g[1])) fr.push(Math.atan2(g[1], g[0])) }
    return fr
  }
  K4(r) { this.stats.k4++; return this.f.K4(r) }
  // ------------------------------------------------------- certification
  // the triangle's bound record: the split certificate, else (K unknown) the measured rule
  bound(t) {
    let r = this.bcache.get(t)
    if (r && r.prov && !this.deferC) { r = this.confirm(t, r); if (r) return r; this.bcache.delete(t) } // deferred centre: confirmed now
    if (r) return r
    // the certificate generator, pulled until a yield is within τ, the cap (maxYields; in check() the yield the build
    // stopped at) is reached, or no sample-free yield is left (resNext); the least bound is kept (each yield is sound)
    const cap = this.checking ? this.capOf?.get(t) ?? 1 : this.maxYields
    let best = null, y = 0
    for (const q of this.certify(t)) { y++; if (!best || q.bound < best.bound || q.bound === best.bound && !best.deps) best = q
      if (best.bound <= this.tau || y >= cap || !best.open || !this.resNext(y)) break }
    if (best.open) best.open = false
    if (!this.checking && y > 1) { const k = y - 1; if (best.bound <= this.tau) this.ystats.pass[k] = (this.ystats.pass[k] ?? 0) + 1 }
    if (y > 1) { best.y = y; this.bcache.set(t, best) }
    return best
  }
  // yield 0 of the certificate: the a-priori bound record (split certificate, delta certificate, pieces, measured rule)
  bound0(t) {
    let r
    this.stats.bounds++
    const vs = this.T[t].v, P = vs.map(v => [this.X[v], this.Y[v]])
    if (this.outT && vs.every(v => !this.has(v)) && this.outT(P)) { r = {bound: 0, out: true}; this.bcache.set(t, r); return r }
    // clip: a leaf with sampled and unsampled corners is certified as its pieces (pieceBound)
    if (!this.T[t].piece && vs.some(v => !this.has(v)) && vs.some(v => this.has(v))) { r = this.pieceBound(t); this.bcache.set(t, r); return r }
    { const z = this.noise.stop(t, P, vs); if (z) { this.bcache.set(t, z); return z } } // noise-limited: unresolved, not split
    const gv = []; let ok = true
    for (const v of vs) { const g = this.grad(v); if (!g.ids) { ok = false; break } gv.push(g) }
    // lazy centre: an unsampled centroid is sampled only once the certificate's centroid-free part is within τ;
    // splitBound returns that part, a lower bound of the bound, where it already fails
    const lazyC = ok && this.lazyCentre(t)
    const c = ok && !lazyC && this.centre(t)
    if (!(ok && (lazyC || c.ids))) { r = {bound: Infinity}; this.bcache.set(t, r); return r }
    let nodes = null, ctl = null
    const prep = () => { if (ctl) return; const d = this.dense(t, P, vs, gv, this.centre(t)); nodes = d.nodes; ctl = d.B }
    // split certificate: Hermite part (exact data, per-triangle O(1)) + fit part (stored per-vertex E_v)
    this.sbH = null; const splitB = this.splitBound(t, P, vs), h0 = this.sbH
    // deferred centre: the lower bound is within τ, the centroid not sampled yet: provisionally passing, so the final pass
    // re-takes it with the centroid sampled (a triangle replaced before then never samples it)
    if (this.sbProv) { r = {bound: splitB, prov: true, ...this.sbProvRec, g: vs.map(v => this.grad(v))}; this.bcache.set(t, r); return r }
    if (splitB !== null && splitB <= this.tau) { r = {bound: splitB, splitCert: true, deps: [...vs.map(v => this.grad(v)), this.centre(t)]}
      const sc = this.surfCtl(t); if (sc) this.T[t].cert = {b: sc.b, bound: r.bound}
      this.bcache.set(t, r); return r }
    // delta certificate: a triangle certified before (cert: its controls then and that bound) whose functionals changed:
    // |s_new − f| ≤ |s_old − f| + max|Δ Bernstein control| (Bernstein basis ≥ 0, sums to 1) + the rounding of forming the
    // new controls — no new certificate when that is within τ
    const cert = this.T[t].cert
    if (cert) { const sc = this.surfCtl(t)
      if (sc) { let d = 0, bm = 0; for (let q = 0; q < 10; q++) { d = Math.max(d, Math.abs(sc.b[q] - cert.b[q])); bm = Math.max(bm, Math.abs(sc.b[q])) }
        const g = sc.n * 2 ** -53 / (1 - sc.n * 2 ** -53), bb = (cert.bound + d + 2 * g * (sc.wsum + Math.abs(sc.fref)) + 16 * 2 ** -52 * (Math.abs(sc.fref) + bm)) * (1 + 2 ** -50)
        if (bb <= this.tau) { r = {bound: bb, delta: true, deps: [...vs.map(v => this.grad(v)), this.centre(t)]}; this.bcache.set(t, r); return r } } }
    // g6 upgrade on demand: a failing certificate that would pass with its g6 corners' central E (the δ term 2δ/s → 1.5δ/s
    // per g6 axis) is re-taken with those E (its K query too: a larger need can let the K refinement reach it); where it
    // passes, those corners take the central stencil (one more sample per axis), t is re-certified with them, and every
    // triangle about them re-queued (their deps change: the final pass re-certifies any kept bound)
    if (splitB !== null && Number.isFinite(splitB) && !this.noUp) { const up = vs.filter(v => this.grad(v).up)
      if (up.length) { this.Eup = new Map(up.map(v => [v, this.grad(v).up.E]))
        let h; try { h = this.splitBound(t, P, vs) } finally { this.Eup = null }
        if (h !== null && h <= this.tau) { let n = 0
          for (const v of up) { const g = this.grad(v), g2 = this.fdGrad(v, true); if (g2 && g2.E[0] <= g.E[0] && g2.E[1] <= g.E[1]) { this.gcache.set(v, g2); n++; for (const u of this.vt[v]) if (u !== t) { this.bcache.delete(u); this.push(u) } } else g.up = null }
          if (n) return this.bound(t) } } }
    // a finite split bound above τ: refined on it; none (null or ∞): bound ∞, K-null when K was unknown somewhere in the
    // split certificate (the measured rule below then measures it)
    if (splitB !== null && Number.isFinite(splitB)) { r = {bound: splitB, open: true, h0}; this.bcache.set(t, r); return r } // open: later yields may lower it
    if (lazyC && !this.centre(t).ids) { r = {bound: Infinity}; this.bcache.set(t, r); return r }
    r = {bound: Infinity, knull: !!this.sbKnull}
    if (r.knull) { const jr = this.jump.leaf(t, P, vs); if (jr) { jr.deps = [...vs.map(v => this.grad(v)), this.centre(t)]; this.bcache.set(t, jr); return jr } } // a jump across t: its pieces
    if (r.knull) { // K unknown: the measured rule (uncertified)
      prep(); const N = nodes.length, val = n => this.val(n.id)
      const b = new Array(10).fill(0); let ok = true
      const fr0 = this.fv(vs[0]) ?? this.fv(vs[1]) ?? this.fv(vs[2]) ?? 0
      const ab = new Array(10).fill(0) // Σ|terms| per control (the rounding term below)
      for (let n = 0; n < N && ok; n++) { const f = val(nodes[n]); for (let k = 0; k < 10; k++) { const w = ctl[n * 10 + k]; if (w) { if (f === null) { ok = false; break } b[k] += w * (f - fr0); ab[k] += Math.abs(w * (f - fr0)) } } }
      for (let k = 0; k < 10; k++) b[k] += fr0
      if (ok) {
        // checks: every degree-4 domain point (the vertices of two uniform refinement steps; the corners are data) and
        // the centroid
        const Q = []; for (let i = 0; i <= 4; i++) for (let j = 0; j <= 4 - i; j++) Q.push([i / 4, j / 4, (4 - i - j) / 4]); Q.push([1 / 3, 1 / 3, 1 / 3])
        let dev = 0, nchk = 0, nint = 0, decided = false
        for (const [l0, l1, l2] of Q) { const x = l0 * P[0][0] + l1 * P[1][0] + l2 * P[2][0], y = l0 * P[0][1] + l1 * P[1][1] + l2 * P[2][1]
          if (this.outV && this.outV(x, y) || this.jump.skip(t, x, y)) continue
          const f = this.sample(x, y); if (f === null) { if (this.extrap) continue; dev = Infinity; break } nchk++; if (l0 > 0 && l1 > 0 && l2 > 0) nint++; dev = Math.max(dev, Math.abs(evalBez(b, l0, l1, l2) - f))
          if (2 * dev > this.tau) { decided = true; break } } // decided: the measured bound is ≥ 2·dev > τ whatever the other points hold
        // an interior check point is required: on the edges a patch is pinned by its corner data and agrees with its
        // parent's along a shared edge. With none on the degree-4 lattice, the lattice is doubled (interior points only)
        // until one meets the domain; when its spacing reaches minLen the in-domain part is below resolution and the edge
        // checks stand
        if (nchk && !nint && dev < Infinity && !decided) { const L = maxEdge(P), h = Math.sqrt(this.minLen2)
          for (let m = 8; !nint && dev < Infinity && L / m >= h; m *= 2) {
            for (let i = 1; i < m && dev < Infinity; i++) for (let j = 1; i + j < m; j++) { const k = m - i - j; if (i % (m / 4) === 0 && j % (m / 4) === 0) continue
              const l0 = i / m, l1 = j / m, l2 = k / m, x = l0 * P[0][0] + l1 * P[1][0] + l2 * P[2][0], y = l0 * P[0][1] + l1 * P[1][1] + l2 * P[2][1]
              if (this.outV && this.outV(x, y) || this.jump.skip(t, x, y)) continue
              const f = this.sample(x, y); if (f === null) continue
              nchk++; nint++; Q.push([l0, l1, l2]); dev = Math.max(dev, Math.abs(evalBez(b, l0, l1, l2) - f)) } } }
        const ids = nodes.map(n => n.id).sort((a, b) => a - b).join(); this.T[t].nokPatch = {b, ids} // kept for its children's convergence test
        // convergence: the patch must agree within τ/2 with its parent generation's patch at every check point (a parent
        // patch covering it); no parent patch → split. A piece: its own check points only (its cuts are new data)
        if (dev * 2 <= this.tau && !this.T[t].piece) {
          let cdev = 0
          for (const [l0, l1, l2] of Q) { const x = l0 * P[0][0] + l1 * P[1][0] + l2 * P[2][0], y = l0 * P[0][1] + l1 * P[1][1] + l2 * P[2][1]
            if (this.outV && this.outV(x, y) || this.jump.skip(t, x, y)) continue
            const pv = this.parentPatchAt(t, x, y, this.T[t].v, ids); if (pv === null) { cdev = Infinity; break }
            cdev = Math.max(cdev, Math.abs(evalBez(b, l0, l1, l2) - pv)) }
          r.nokConvDev = cdev; if (cdev * 2 > this.tau) dev = Math.max(dev, cdev) }
        r.nokTried = true; r.nokDev = dev
        // accepted when the measured error is within τ/2 (margin 2), + the patch's evaluation rounding
        let bm = 0, am = 0; for (let k = 0; k < 10; k++) { bm = Math.max(bm, Math.abs(b[k])); am = Math.max(am, ab[k]) } const gm = (N + 3) * 2 ** -53 / (1 - (N + 3) * 2 ** -53)
        let nb = this.noise.measured(dev, t, P, vs) // the noise charge on a measured bound
        if (nb !== null) nb = (nb + 2 * gm * (am + Math.abs(fr0)) + 16 * 2 ** -52 * (Math.abs(fr0) + bm)) * (1 + 2 ** -40)
        if (nb === null) r = {bound: Infinity, noisy: true}
        else if (nb <= this.tau) r = {bound: nb, nok: true, est: dev, nint, conv: r.nokConvDev, depth: this.T[t].depth, npar: this.T[t].par?.length}
      }
    }
    r.deps = [...vs.map(v => this.grad(v)), this.centre(t)]
    this.bcache.set(t, r)
    return r
  }
  // K_dir over the points' box: a bound on every directional 4th derivative. From the axis partials K_j:
  // D_e⁴f = Σ C(4,j) e_x^(4−j) e_y^j ∂_j f, so K_dir ≤ Σ_j C(4,j)·K_j·max_θ |cos|^(4−j)|sin|^j and ≤ 4·max_j K_j
  // ((|cos| + |sin|)⁴ ≤ 4)
  kDir(pts) {
    const K = this.kFrame(0, pts); if (!K) return null
    let a = 0, m = 0; for (let j = 0; j < 5; j++) { a += KD_BIN[j] * K[j] * KD_MJ[j]; m = Math.max(m, K[j]) }
    return Math.min(a * (1 + 2 ** -40), 4 * m) }
  // The certificate of t as a generator, one bound record per yield (each sound; the caller keeps the least):
  //   0  the a-priori bound (bound0: split certificate, delta certificate, pieces, measured rule), unchanged;
  //   1  (K not isotropic, not next to a jump) the split certificate with the isotropic Hermite rule
  //      C_H(A)·1.05·K_dir·L⁴ where it is less than yield 0's Hermite part: no sample.
  // Only a finite failing split bound (open) goes on. Next to a jump the jump module's state can still change between
  // the build and check(), where yield 0 must read it the same: only yield 0 there. Before each later yield, ynext says
  // what it is (resNext reads it).
  // A later yield's pass leaves the delta certificate's record (T[t].cert) as it was: yield 0 then reads the same state
  // in check() as in the build.
  *certify(t) {
    this.ynext = null
    const r0 = this.bound0(t)
    if (!r0.open) { yield r0; return }
    const vs = this.T[t].v, P = vs.map(v => [this.X[v], this.Y[v]]), grads = () => vs.map(v => this.grad(v))
    let cur = r0
    if (!this.kIso && r0.h0 != null && !this.jump.near(t, P)) {
      this.ynext = {iso: true}; yield r0
      const Kd = this.kDir(P), h = Kd === null ? Infinity : this.isoRule(P, Kd)
      if (h < r0.h0) { const b = this.splitBound(t, P, vs, h)
        if (this.sbProv) cur = {bound: b, prov: true, ...this.sbProvRec, g: grads()}
        else if (b !== null && b <= this.tau) cur = {bound: b, splitCert: true, deps: [...grads(), this.centre(t)]}
        else if (b !== null && Number.isFinite(b)) cur = {bound: b, open: true, h0: h} }
      if (!cur.open) { this.ynext = null; yield cur; return } }
    this.ynext = null; yield cur
  }
  // between yields: the next one is taken when it is a sample-free one (ynext)
  resNext(y) {
    const n = this.ynext; if (!n) return false
    if (!this.checking) this.ystats.reach[y] = (this.ystats.reach[y] ?? 0) + 1
    return !!n.iso
  }
  isoRule(Z, K) { const [L2, A] = SC.longestEdgeAngles(Z); return SC.hermIso(A) * SC.HERM_MARGIN * K * L2 * L2 * (1 + 2 ** -40) }
  // edge-only order-4 length: max over the segment's frame rectangle of D⁴ along e (least over candidate frames)
  measure(a, b) {
    const k = this.key(a, b); let m = this.mcache.get(k); if (m !== undefined) return m
    const dx = this.X[b] - this.X[a], dy = this.Y[b] - this.Y[a]
    m = Infinity
    for (const phi of this.frames([a, b])) {
      const c = Math.cos(phi), s = Math.sin(phi)
      const ua = c * this.X[a] + s * this.Y[a], ub = c * this.X[b] + s * this.Y[b], va = -s * this.X[a] + c * this.Y[a], vb = -s * this.X[b] + c * this.Y[b]
      const K = this.K4({phi, a0: Math.min(ua, ub), a1: Math.max(ua, ub), b0: Math.min(va, vb), b1: Math.max(va, vb)})
      if (!K) continue
      const du = Math.abs(c * dx + s * dy), dv = Math.abs(-s * dx + c * dy)
      const d4 = K[0] * du ** 4 + 4 * K[1] * du ** 3 * dv + 6 * K[2] * du * du * dv * dv + 4 * K[3] * du * dv ** 3 + K[4] * dv ** 4
      if (d4 < m) m = d4
    }
    if (m === Infinity) m = 1e300
    this.mcache.set(k, m); return m
  }
  // edge order: by the order-4 measure (frame-K fields), ties and rank-deficient triangles by length, then by key
  cmpEdge(p, q, r, s, euclid) {
    const l1 = (this.X[q] - this.X[p]) ** 2 + (this.Y[q] - this.Y[p]) ** 2, l2 = (this.X[s] - this.X[r]) ** 2 + (this.Y[s] - this.Y[r]) ** 2
    if (!euclid) { const m1 = this.measure(p, q), m2 = this.measure(r, s); if (m1 !== m2) return m1 - m2 }
    if (l1 !== l2) return l1 - l2
    return this.key(r, s) - this.key(p, q)
  }
  bestEdge(t, euclid = !this.frameK) {
    const [a, b, c] = this.T[t].v; let best = [a, b]
    for (const [p, q] of [[b, c], [c, a]]) if (this.cmpEdge(p, q, best[0], best[1], euclid) > 0) best = [p, q]
    return best
  }
  // an insertion at m: what may have changed is re-queued
  touched(m) {
    if (!this.eager) { // stale bounds kept for passing leaves until the final pass; new triangles queued
      // own-stencil gradients and sampled centres depend on no neighbour: while no vertex has a fitted gradient
      // (this.fitG), an insertion changes only the triangles it creates (the ring walks are skipped)
      const fdOnly = !this.fitG
      // only fitted gradients can change (own-stencil ones are frozen): those whose watched ring holds a vertex whose
      // edges this insertion changed (m's 1-ring); their failing triangles are re-validated at pop
      if (!fdOnly) { const C = this.ring(m, 1), cand = new Set()
        // (fitWatch: watched vertex → the vertices whose fit watches it; an entry outlives its fit, so each is re-checked)
        for (const w of C) for (const v of this.fitWatch?.get(w) ?? []) cand.add(v)
        for (const v of cand) { const g = this.gcache.get(v); if (!g || !g.watch || this.frozenG.has(v)) continue
          let hit = false; for (const w of C) if (g.watch.has(w)) { hit = true; break } if (!hit) continue
          this.maybeG.add(v); for (const t of this.vt[v]) { const r = this.bcache.get(t); if (r && r.bound > this.tau) this.stale.add(t) } } }
      for (const t of this.vt[m]) { this.bcache.delete(t); this.push(t) }
      if (this.mcache.size) for (const v of this.ring(m, 1)) for (const t of this.vt[v]) for (let i = 0; i < 3; i++) this.mcache.delete(this.key(this.T[t].v[i], this.T[t].v[(i + 1) % 3]))
      return
    }
    const same = (a, b) => a === b || (a && b && a.length === b.length && a.every((v, i) => v === b[i]))
    const dirtyT = new Set(this.vt[m])
    // a vertex's k-ring changes only if m is within k + 1 steps of it (k = the largest ring any fit used)
    for (const v of this.ring(m, (this.kMaxG ?? 3) + 1)) {
      const old = this.gcache.get(v)
      if (old && this.frozenG.has(v)) continue
      if (old && old.sig && this.gradSig(v, old.k) === old.sig) continue
      this.gcache.delete(v)
      const g = this.grad(v)
      if (!old || !same(old.ids, g.ids)) for (const t of this.vt[v]) dirtyT.add(t)
    }
    for (const t of dirtyT) { this.bcache.delete(t); this.push(t) }
    if (this.mcache.size) for (const v of this.ring(m, 1)) for (const t of this.vt[v]) for (let i = 0; i < 3; i++) this.mcache.delete(this.key(this.T[t].v[i], this.T[t].v[(i + 1) % 3]))
  }
  // Clipping at the domain's boundary. Cut: on an edge with one sampled end a and one unsampled end b, the point where
  // a→b first meets the boundary curve's certified polyline (crossEdge), stepped back toward a by the band until sampled;
  // without a curve, or when that fails, null-bisection from a down to max(band, minLen) (the last sampled point). Kept
  // per edge (both neighbours read the same point and data: C⁰), as a vertex of its own (isolated: not in the mesh) with
  // its value and gradient (one-sided where the domain ends). -1: none.
  cutOn(a, b) {
    const k = this.key(a, b); this.cuts ??= new Map(); let c = this.cuts.get(k); if (c !== undefined) return c
    const X = this.X, Y = this.Y, L = Math.hypot(X[b] - X[a], Y[b] - Y[a]), pt = m => [X[a] + m * (X[b] - X[a]), Y[a] + m * (Y[b] - Y[a])]
    const smp = m => { const [x, y] = pt(m); return this.outV && this.outV(x, y) ? null : this.sample(x, y) }
    let lam = null, f = null
    if (this.crossEdge) { const ts = this.crossEdge(pt(0), pt(1)); if (ts.length) { lam = ts[0]; f = smp(lam)
      for (let d = Math.max(this.band ?? 0, Math.sqrt(this.minLen2)) / L; f === null && lam - d > 0; d *= 2) { f = smp(lam - d); if (f !== null) lam -= d } } }
    if (f === null) { const stop = Math.max(this.band ?? 0, Math.sqrt(this.minLen2)); let lo = 0, hi = 1
      while ((hi - lo) * L > stop) { const m = (lo + hi) / 2; if (smp(m) === null) hi = m; else lo = m }
      if (lo > 0) { lam = lo; f = smp(lo) } }
    // a crossing within minLen of a (or none found): the cut is a itself (its pieces on that side degenerate and drop)
    if (f === null || !(lam * L >= Math.sqrt(this.minLen2))) c = a
    else { const [x, y] = pt(lam); c = this.node(x, y, f, true); (this.cutL ??= [])[c] = lam * L }
    this.cuts.set(k, c); return c
  }
  // Piece rule: the sampled corners and the cuts on the edges leaving them, fanned from the first sampled corner (one
  // sampled corner: one piece; two: two). Each piece is an ordinary triangle (own record, own centre, certified where K is
  // known, else the measured rule on its own check points); the leaf is accepted when every piece is. at() evaluates the
  // piece holding the point; beyond the pieces' chords (inside the domain, within the leaf) the nearest piece, extrapolated.
  pieceBound(t) {
    const vs = this.T[t].v, i0 = [0, 1, 2].find(i => this.has(vs[i]) && !this.has(vs[(i + 2) % 3]))
    const a = vs[i0], b = vs[(i0 + 1) % 3], c = vs[(i0 + 2) % 3]
    let pcs
    if (!this.has(b)) { const c1 = this.cutOn(a, b), c2 = this.cutOn(a, c); pcs = c1 < 0 || c2 < 0 ? null : [[a, c1, c2]] }
    else { const c1 = this.cutOn(b, c), c2 = this.cutOn(a, c); pcs = c1 < 0 || c2 < 0 ? null : [[a, b, c1], [a, c1, c2]] }
    if (pcs) { pcs = pcs.filter(v => new Set(v).size === 3); if (!pcs.length) return {bound: 0, out: true} }
    if (!pcs) return {bound: Infinity, cutFail: true}
    const key = pcs.flat().join()
    if (this.T[t].pieceKey !== key) { this.T[t].pieceKey = key; this.T[t].pieces = pcs.map(v => { const id = this.T.length; const p = new Tri(v, [], this.T[t].depth, this.T[t].par); p.piece = true; p.host = t; this.T.push(p); return id }) }
    let bound = 0, nok = false, est = 0
    for (const p of this.T[t].pieces) { const r = this.bound(p)
      if (r.out) continue
      if (!(r.bound <= this.tau)) return {bound: r.bound, knull: r.knull, nokTried: r.nokTried, pieceFail: true, pieces: this.T[t].pieces}
      bound = Math.max(bound, r.bound); if (r.nok) { nok = true; est = Math.max(est, r.est ?? 0) } }
    // the sliver (inside the leaf, beyond every piece, not surely outside): at() extrapolates the nearest piece there. It
    // is measured, never certified: its check points (sliverPts) must agree within τ/2, else the leaf is refined
    { const dv = this.sliverDev(t); if (dv * 2 > this.tau) return {bound: Infinity, sliverFail: true, pieces: this.T[t].pieces} }
    return nok ? {bound, nok: true, est, pieces: this.T[t].pieces} : {bound, pieces: this.T[t].pieces}
  }
  // a leaf's sliver check points: its degree-8 lattice points (and centroid) inside no piece and not surely outside, plus
  // per chord (piece edge not on the leaf's edges) its midpoint stepped along the normal away from its piece, halving
  // from the leaf's size down to the polyline band, every point inside the leaf and not surely outside
  sliverPts(t) {
    const X = this.X, Y = this.Y, vs = this.T[t].v, P = vs.map(v => [X[v], Y[v]]), ps = this.T[t].pieces ?? []
    const bary = (Q, x, y) => { const det = (Q[1][0] - Q[0][0]) * (Q[2][1] - Q[0][1]) - (Q[2][0] - Q[0][0]) * (Q[1][1] - Q[0][1]); const l1 = ((x - Q[0][0]) * (Q[2][1] - Q[0][1]) - (Q[2][0] - Q[0][0]) * (y - Q[0][1])) / det, l2 = ((Q[1][0] - Q[0][0]) * (y - Q[0][1]) - (x - Q[0][0]) * (Q[1][1] - Q[0][1])) / det; return [1 - l1 - l2, l1, l2] }
    const PQ = ps.map(p => this.T[p].v.map(v => [X[v], Y[v]])), inLeaf = (x, y) => Math.min(...bary(P, x, y)) >= 0, inPiece = (x, y) => PQ.some(Q => Math.min(...bary(Q, x, y)) >= -1e-12)
    const out = [], keep = (x, y) => { if (inLeaf(x, y) && !inPiece(x, y) && !(this.outV && this.outV(x, y))) out.push([x, y]) }
    for (let i = 0; i <= 8; i++) for (let j = 0; i + j <= 8; j++) { const l0 = i / 8, l1 = j / 8, l2 = 1 - l0 - l1; keep(l0 * P[0][0] + l1 * P[1][0] + l2 * P[2][0], l0 * P[0][1] + l1 * P[1][1] + l2 * P[2][1]) }
    const onLeafEdge = (u, w) => { for (let i = 0; i < 3; i++) { const a = P[i], b = P[(i + 1) % 3], cr = (p) => Math.abs((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])) / Math.hypot(b[0] - a[0], b[1] - a[1]); if (cr(u) <= 1e-9 * Math.hypot(b[0] - a[0], b[1] - a[1]) && cr(w) <= 1e-9 * Math.hypot(b[0] - a[0], b[1] - a[1])) return true } return false }
    const Ls = maxEdge(P), stop = Math.max(this.band ?? 0, Math.sqrt(this.minLen2))
    for (const Q of PQ) for (let i = 0; i < 3; i++) { const u = Q[i], w = Q[(i + 1) % 3], o = Q[(i + 2) % 3]; if (onLeafEdge(u, w)) continue
      const mx = (u[0] + w[0]) / 2, my = (u[1] + w[1]) / 2, dx = w[0] - u[0], dy = w[1] - u[1], l = Math.hypot(dx, dy); if (!l) continue
      let nx = -dy / l, ny = dx / l; if (nx * (o[0] - mx) + ny * (o[1] - my) > 0) { nx = -nx; ny = -ny }
      for (const f of [1 / 4, 1 / 2, 3 / 4]) for (let d = Ls; d >= stop; d /= 2) keep(u[0] + f * dx + nx * d, u[1] + f * dy + ny * d) }
    return out
  }
  // the largest |nearest piece extrapolated − sample| over the sliver points (null samples skipped)
  sliverDev(t) {
    const X = this.X, Y = this.Y, ps = this.T[t].pieces; let dev = 0
    const pts = this.sliverPts(t)
    const ctl = ps.map(p => this.surfCtl(p)?.b ?? null); if (ctl.some(b => !b)) return pts.length ? Infinity : 0
    for (const [x, y] of pts) { const f = this.sample(x, y); if (f === null) continue
      let best = -Infinity, bl = null, bk = 0
      ps.forEach((p, k) => { const Q = this.T[p].v.map(v => [X[v], Y[v]]), det = (Q[1][0] - Q[0][0]) * (Q[2][1] - Q[0][1]) - (Q[2][0] - Q[0][0]) * (Q[1][1] - Q[0][1])
        const l1 = ((x - Q[0][0]) * (Q[2][1] - Q[0][1]) - (Q[2][0] - Q[0][0]) * (y - Q[0][1])) / det, l2 = ((Q[1][0] - Q[0][0]) * (y - Q[0][1]) - (x - Q[0][0]) * (Q[1][1] - Q[0][1])) / det, m = Math.min(1 - l1 - l2, l1, l2)
        if (m > best) { best = m; bl = [1 - l1 - l2, l1, l2]; bk = k } })
      dev = Math.max(dev, Math.abs(evalBez(ctl[bk], ...bl) - f)) }
    return dev
  }
  push(t) { if (!this.inq.has(t)) { this.inq.add(t); this.queue.push(t) } }
  // value at (x, y) of the measured patch of a parent generation of t that contains it (null: none). The nearest
  // generation with a measured patch: a parent without one defers to its own parents (depth first, in parent order; an
  // explicit stack: the insertion DAG can be thousands of generations deep). seen: the DAG reaches an ancestor along many
  // paths (a revisit is skipped); unmemoised the walk is exponential.
  parentPatchAt(t, x, y, vt = this.T[t].v, ids = null) {
    const seen = new Set(), stack = [t, 0]
    const X = this.X, Y = this.Y
    // the barycentrics of (x, y) in triangle u (its patch's corners), or null outside it
    const inP = u => { const [a, b, c] = this.T[u].v, x0 = X[a], y0 = Y[a], x1 = X[b], y1 = Y[b], x2 = X[c], y2 = Y[c]
      const det = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0); if (!det) return null
      const l1 = ((x - x0) * (y2 - y0) - (x2 - x0) * (y - y0)) / det, l2 = ((x1 - x0) * (y - y0) - (x - x0) * (y1 - y0)) / det, l0 = 1 - l1 - l2
      return l0 >= -1e-9 && l1 >= -1e-9 && l2 >= -1e-9 ? [Math.max(0, l0), Math.max(0, l1), Math.max(0, l2)] : null }
    while (stack.length) {
      const n = stack.length, par = this.T[stack[n - 2]].par ?? []
      if (stack[n - 1] >= par.length) { stack.length -= 2; continue }
      const u = par[stack[n - 1]++]; if (seen.has(u)) continue; seen.add(u); const vu = this.T[u].v
      // a parent on the same three vertices (re-created after a nearby insert), or whose patch reads the same data nodes, is
      // no coarser generation: agreeing with it tests nothing
      if (this.T[u].pieces) for (const p of this.T[u].pieces) { const q = this.T[p].nokPatch; if (!q || ids !== null && q.ids === ids) continue; const l = inP(p); if (l) return evalBez(q.b, l[0], l[1], l[2]) }
      const same = vu.every(v => vt.includes(v)), np0 = same ? null : this.T[u].nokPatch, np = np0 && ids !== null && np0.ids === ids ? null : np0
      if (!np) { stack.push(u, 0); continue }
      const l = inP(u); if (l) return evalBez(np.b, l[0], l[1], l[2]) }
    return null
  }
  // a passing leaf: its centre and, once every triangle about a corner passes, that corner's gradient are final
  accept(t) {
    const r = this.bcache.get(t); if (!r || !r.deps) return
    this.frozenC.add(t)
    for (const v of this.T[t].v) {
      if (this.frozenG.has(v)) continue
      if ([...this.vt[v]].every(u => { const q = this.bcache.get(u); return q && q.bound <= this.tau })) this.frozenG.add(v)
    }
  }
  // the K enclosure triangle t's certificate used: over the box of triangle kbOf(t) (−1: none), value kbK[t]
  kbOf(t) { return t < this.kbT.length ? this.kbT[t] : -1 }
  setKb(t, u, k) { if (t >= this.kbT.length) { let n = this.kbT.length; while (n <= t) n *= 2
      const a = new Int32Array(n).fill(-1); a.set(this.kbT); this.kbT = a; const b = new Float64Array(n); b.set(this.kbK); this.kbK = b }
    this.kbT[t] = u; this.kbK[t] = k }
  // a triangle just replaced: its delta certificate is never read again; its pieces likewise, and their bound records.
  // Kept: what the locate DAG and the descendants' ancestor walks read (v, kids, par, depth, kb, nokPatch, pieces)
  retire(t) { const r = this.T[t]; r.cert = null
    if (r.pieces) for (const p of r.pieces) { this.T[p].cert = null; this.bcache.delete(p) } }
  // after the build: what only refinement reads is dropped. A replaced triangle keeps only v, kids, depth (Done); every
  // leaf its pieces and bound record. With certificates, what check() reads too: every leaf keeps its
  // own fields (kb, cert, nokPatch, pieces); a measured leaf, or one with pieces, also its ancestors' (the convergence
  // test walks their links and patches). A leaf with no bound record (an unresolved one) keeps what its bound() reads.
  release() {
    if (NOVT.length) throw new Error('an isolated node became a triangle corner')
    const keep = new Set(), st = []
    for (const t of this.leaves()) if (!this.bcache.has(t)) { keep.add(t); st.push(t) }
    else if (this.o.certificates) { keep.add(t); const r = this.bcache.get(t); if (r.nok || r.pieces) st.push(t) }
    while (st.length) { const u = st.pop(), r = this.T[u]; for (const q of r.pieces ?? []) keep.add(q); for (const p of r.par ?? []) if (!keep.has(p)) { keep.add(p); st.push(p) } }
    for (let t = 0; t < this.T.length; t++) { const r = this.T[t]; if (keep.has(t)) continue
      if (r.kids && !r.piece) { this.T[t] = new Done(r); continue }
      r.cert = null; r.par = null; if (t < this.kbT.length) this.kbT[t] = -1; r.nokPatch = null }
    this.queue = []; this.inq = new Set(); this.stale = new Set(); this.maybeG = new Set(); this.vgrid = undefined; this.rs = undefined; this.stamp = undefined; this.parSt = undefined; this.Eup = undefined; this.sbProvRec = undefined
  }
  leaves() { const L = []; for (let t = 0; t < this.T.length; t++) if (!this.T[t].kids) L.push(t); return L }
  // --------------------------------------------------------------- build
  build() {
    // smallest edge refined: one resolution unit, the extent's larger side / 4096
    this.minLen2 = (Math.max(this.E[2] - this.E[0], this.E[3] - this.E[1]) / 4096) ** 2
    this.unres = new Set(); this.maybeG = new Set(); this.stale = new Set(); this.frozenG = new Set(); this.frozenC = new Set()
    this.noise.start() // the field's noise, measured before any sample
    this.init()
    this.queue = []; this.inq = new Set(); this.deferC = true
    for (const t of this.leaves()) this.push(t)
    for (;;) {
      const heap = [] // failing leaves, largest bound first (stale ones re-validated at pop)
      const hpush = (b, t) => { heap.push([b, t, b]); let i = heap.length - 1; while (i) { const p = (i - 1) >> 1; if (heap[p][0] >= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p } }
      const hpop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] > heap[m][0]) m = l; if (r < heap.length && heap[r][0] > heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m } } return top }
      for (;;) {
        while (this.queue.length) {
          const t = this.queue.pop(); this.inq.delete(t)
          if (this.T[t].kids) continue
          const r = this.bound(t)
          if (r.bound <= this.tau) { this.accept(t); continue }
          hpush(r.bound, t)
        }
        if (!heap.length) break
        const [, t, bb] = hpop()
        if (this.T[t].kids) continue
        if (this.stale.has(t)) { // re-certify only if its own functionals changed
          this.stale.delete(t)
          const r0 = this.bcache.get(t), vs = this.T[t].v
          const nd = r0 && r0.deps ? [...vs.map(v => this.grad(v)), this.centre(t)] : null
          if (r0 && !(nd && nd.every((d, i) => d === r0.deps[i]))) this.bcache.delete(t)
        }
        let r = this.bcache.get(t)
        if (!r) { // stale: re-evaluated at the top of the heap
          r = this.bound(t)
          if (r.bound <= this.tau) { this.accept(t); continue }
          if (heap.length && r.bound < heap[0][0]) { hpush(r.bound, t); continue }
        } else if (r.bound !== bb || r.bound <= this.tau) continue
        if (r.noisy || !this.refine(t, r)) { this.unres.add(t); (this.dead ??= new Set()).add(t) } // noise-limited, or no admissible point: not split
      }
      // final full pass: every leaf re-certified with fresh functionals (no deferred centre), keeping each bound whose own
      // functionals are unchanged
      this.deferC = false
      for (const t of this.leaves()) { const r = this.bcache.get(t); if (!r || r.prov) continue; const vs = this.T[t].v
        if (!(r.deps && vs.every((v, i) => this.grad(v) === r.deps[i]) && this.centre(t) === r.deps[3])) this.bcache.delete(t) }
      this.stale.clear()
      this.unres = new Set()
      for (const t of this.leaves()) { if (this.dead?.has(t)) { if (this.bandOut(t)) continue; this.unres.add(t); continue } const r = this.bound(t); if (!(r.bound <= this.tau)) { const [a, b] = this.bestEdge(t, r.bound === Infinity || !this.frameK); if ((this.X[b] - this.X[a]) ** 2 + (this.Y[b] - this.Y[a]) ** 2 < this.minLen2) this.unres.add(t); else this.push(t) } }
      if (!this.queue.length) break
      this.deferC = true
      this.eager = true // later passes track changes exactly (signatures)
    }
    this.release()
    return this
  }
  // A leaf that cannot be refined (minLen), no corner sampled, outside the domain's polygon: out. The domain's part in
  // it, if any, is a sliver within the band of the polyline (band ≤ allow = minLen/4, finer than any refinement can
  // resolve: inserted points are minLen/2 apart), the same sliver a clipped leaf's pieces leave out at their cut.
  bandOut(t) {
    const vs = this.T[t].v; if (!this.offT || vs.some(v => this.has(v))) return false
    if (!this.offT(vs.map(v => [this.X[v], this.Y[v]]))) return false
    this.bcache.set(t, {bound: 0, out: true}); return true
  }
  // ----------------------------------------------------------- refinement
  // the local metric as a linear map A (M = AᵀA), applied to coordinates. Frame: among the candidates (axis, each
  // corner's data gradient, their doubled-angle mean, the edge normals), the one whose K4 rectangle gives the smallest
  // metric area element (K40·K04 least: best aligned with the anisotropy). The weaker eigenvalue is floored at the
  // stronger·(resolution unit / extent)², the finest anisotropy the resolution can use. Scalar-K fields: Euclidean.
  metricMap(t) {
    if (!this.frameK) return [1, 0, 0, 1]
    const vs = this.T[t].v
    const cands = (() => { const c = [0]; let sx = 0, sy = 0
      for (const v of vs) { const g = this.gradValue(v); if (g && (g[0] || g[1])) { const a = Math.atan2(g[1], g[0]); c.push(a); const m = Math.hypot(g[0], g[1]); sx += m * Math.cos(2 * a); sy += m * Math.sin(2 * a) } }
      if (sx || sy) c.push(Math.atan2(sy, sx) / 2)
      for (let i = 0; i < 3; i++) { const p = vs[i], q = vs[(i + 1) % 3]; c.push(Math.atan2(this.X[q] - this.X[p], -(this.Y[q] - this.Y[p]))) }
      return c })()
    let best = null
    for (const phi of cands) {
      const c = Math.cos(phi), s = Math.sin(phi)
      let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity
      for (const v of vs) { const u = c * this.X[v] + s * this.Y[v], w = -s * this.X[v] + c * this.Y[v]; a0 = Math.min(a0, u); a1 = Math.max(a1, u); b0 = Math.min(b0, w); b1 = Math.max(b1, w) }
      const K = this.K4({phi, a0, a1, b0, b1})
      if (!K || !(K[0] > 0 || K[4] > 0)) continue
      const area = Math.sqrt(Math.max(K[0], 0) * Math.max(K[4], 0)) + 1e-300 * Math.max(K[0], K[4])
      // ties (e.g. both 0 along a pure front): the larger across-front bound (the true normal)
      if (!best || area < best.area * (1 - 1e-9) || (area <= best.area * (1 + 1e-9) && Math.max(K[0], K[4]) > best.top)) best = {area, top: Math.max(K[0], K[4]), K, c, s}
    }
    if (!best) return [1, 0, 0, 1]
    const {K, c, s} = best
    const ext = Math.max(this.E[2] - this.E[0], this.E[3] - this.E[1]), floor = (Math.sqrt(this.minLen2) / ext) ** 2
    let lu = Math.sqrt(K[0]), lv = Math.sqrt(K[4]); const top = Math.max(lu, lv); lu = Math.max(lu, top * floor); lv = Math.max(lv, top * floor)
    // A = diag(lu, lv)^(1/2) · R (rows: frame axes), scaled so det A = 1 (in-circle tests are scale-free)
    let su = Math.sqrt(lu), sv = Math.sqrt(lv); const n = Math.sqrt(su * sv); su /= n; sv /= n
    return [su * c, su * s, -sv * s, sv * c]
  }
  // circumcentre of t in the mapped coordinates, mapped back
  circum(t, A) {
    const [a, b, d] = this.T[t].v, m = (v) => [A[0] * this.X[v] + A[1] * this.Y[v], A[2] * this.X[v] + A[3] * this.Y[v]]
    const [ax, ay] = m(a), [bx, by] = m(b), [cx, cy] = m(d)
    const D = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by)); if (!D) return null
    const a2 = ax * ax + ay * ay, b2 = bx * bx + by * by, c2 = cx * cx + cy * cy
    const ux = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / D, uy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / D
    const det = A[0] * A[3] - A[1] * A[2]
    return [(A[3] * ux - A[1] * uy) / det, (-A[2] * ux + A[0] * uy) / det]
  }
  inTri(t, x, y, eps = 0) { const [a, b, c] = this.T[t].v, X = this.X, Y = this.Y; return orient(X[a], Y[a], X[b], Y[b], x, y) >= -eps && orient(X[b], Y[b], X[c], Y[c], x, y) >= -eps && orient(X[c], Y[c], X[a], Y[a], x, y) >= -eps }
  walk(t, x, y) { // straight walk across edges toward (x, y)
    const X = this.X, Y = this.Y
    for (let i = 0; i < 20000; i++) {
      const v = this.T[t].v; let moved = false; const e0 = i % 3
      for (let ee = 0; ee < 3; ee++) { const e = (ee + e0) % 3
        const a = v[e], b = v[(e + 1) % 3]
        if (orient(X[a], Y[a], X[b], Y[b], x, y) < 0) { const nb = this.otherT(a, b, t); if (nb === undefined) return null; t = nb; moved = true; break }
      }
      if (!moved) return t
    }
    return null
  }
  // insert (x, y): Bowyer–Watson in A's coordinates; returns the new vertex, or -1 (no triangle holds it, or a duplicate),
  // -2 (the cavity misses `need`, the failing triangle this insertion must destroy), -3 (a cavity vertex closer than half
  // a resolution unit). Each accepted insertion removes `need` and keeps vertices apart, so refinement terminates.
  insert(t0, x, y, A, need, sepOk = false) {
    // a point within minLen/1024 of an extent side goes onto it: off by rounding, it would split a hull edge into a
    // polyline bent inwards, and the sliver between it and the side would be outside every leaf
    { const tol = Math.sqrt(this.minLen2) / 1024, E = this.E
      if (Math.abs(x - E[0]) <= tol) x = E[0]; else if (Math.abs(x - E[2]) <= tol) x = E[2]
      if (Math.abs(y - E[1]) <= tol) y = E[1]; else if (Math.abs(y - E[3]) <= tol) y = E[3] }
    let t = this.walk(t0, x, y)
    if (t === null) { const eps = 1e-13 * (this.E[2] - this.E[0]) * (this.E[3] - this.E[1]); for (const u of this.leaves()) if (this.inTri(u, x, y, eps)) { t = u; break } }
    if (t === null) return -1
    { const v = this.T[t].v; for (const w of v) if (this.X[w] === x && this.Y[w] === y) return -1 }
    const X = this.X, Y = this.Y, mx = A[0] * x + A[1] * y, my = A[2] * x + A[3] * y
    const A0 = A[0], A1 = A[1], A2 = A[2], A3 = A[3]
    const inCirc = u => { const v = this.T[u].v, a = v[0], b = v[1], c = v[2]
      const p0 = A0 * X[a] + A1 * Y[a] - mx, p1 = A2 * X[a] + A3 * Y[a] - my, q0 = A0 * X[b] + A1 * Y[b] - mx, q1 = A2 * X[b] + A3 * Y[b] - my, r0 = A0 * X[c] + A1 * Y[c] - mx, r1 = A2 * X[c] + A3 * Y[c] - my
      const det = (p0 * p0 + p1 * p1) * (q0 * r1 - r0 * q1) - (q0 * q0 + q1 * q1) * (p0 * r1 - r0 * p1) + (r0 * r0 + r1 * r1) * (p0 * q1 - q0 * p1)
      return det > 0 }
    const cav = new Set([t]), stack = [t]
    if (need !== undefined && need !== t && this.inTri(need, x, y)) { cav.add(need); stack.push(need) } // on need's edge
    while (stack.length) { const u = stack.pop(), v = this.T[u].v
      for (let e = 0; e < 3; e++) { const a = v[e], b = v[(e + 1) % 3], nb = this.otherT(a, b, u)
        if (nb === undefined || cav.has(nb)) continue
        if (inCirc(nb)) { cav.add(nb); stack.push(nb) } } }
    // star-shapedness in the plane: drop cavity triangles whose boundary edge p sees from the wrong side (rare, with M varying)
    for (let changed = true; changed;) { changed = false
      for (const u of cav) { if (u === t || u === need && this.inTri(need, x, y)) continue; const v = this.T[u].v
        for (let e = 0; e < 3; e++) { const a = v[e], b = v[(e + 1) % 3], nb = this.otherT(a, b, u)
          if ((nb === undefined || !cav.has(nb)) && orient(X[a], Y[a], X[b], Y[b], x, y) <= 0) { cav.delete(u); changed = true; break } } } }
    const edges = []
    for (const u of cav) { const v = this.T[u].v
      for (let e = 0; e < 3; e++) { const a = v[e], b = v[(e + 1) % 3], nb = this.otherT(a, b, u)
        if (nb === undefined || !cav.has(nb)) edges.push([a, b]) } }
    const scale = (this.E[2] - this.E[0]) * (this.E[3] - this.E[1]) * 1e-14
    if (need !== undefined) {
      if (!cav.has(need)) return -2
      const d2 = sepOk ? 0 : this.minLen2 / 4; for (const u of cav) for (const w of this.T[u].v) if ((X[w] - x) ** 2 + (Y[w] - y) ** 2 < d2) return -3
    }
    const m = this.addV(x, y); if (this.vgrid) this.gridAdd(m)
    const kids = []; let depth = -Infinity; for (const u of cav) { const d = this.T[u].depth; if (d > depth) depth = d } depth += 1
    for (const u of cav) { this.removeT(u); this.bcache.delete(u); this.ccache.delete(u) }
    for (const [a, b] of edges) { if (orient(X[a], Y[a], X[b], Y[b], x, y) <= scale) continue; kids.push(this.addT(a, b, m, depth)) }
    for (const u of cav) { this.T[u].kids = kids; this.retire(u) }
    { const par = [...cav]; for (const k of kids) this.T[k].par = par }
    this.stats.inserts++
    this.touched(m)
    return m
  }
  // One refinement of failing leaf t. Metric A of t (det 1; Euclidean when the bound is infinite). Goal q: t's metric
  // circumcentre (Delaunay refinement's point), or (outside t) the midpoint of the edge the segment I→q leaves through
  // (I the metric incentre). Inserted point p: on I→q, the point nearest q (dyadic steps) at Euclidean distance ≥ minLen/2
  // from every vertex. p ∈ t ⇒ t is destroyed. false (unresolved): longest edge < minLen, or no admissible point.
  refine(t, r) {
    const vs = this.T[t].v, X = this.X, Y = this.Y
    const A = r.bound === Infinity ? [1, 0, 0, 1] : this.metricMap(t)
    const m = v => [A[0] * X[v] + A[1] * Y[v], A[2] * X[v] + A[3] * Y[v]]
    const P = vs.map(m), el = i => Math.hypot(P[(i + 1) % 3][0] - P[(i + 2) % 3][0], P[(i + 1) % 3][1] - P[(i + 2) % 3][1])
    const la = el(0), lb = el(1), lc = el(2), per = la + lb + lc
    let Lmax = 0; for (let i = 0; i < 3; i++) Lmax = Math.max(Lmax, (X[vs[i]] - X[vs[(i + 1) % 3]]) ** 2 + (Y[vs[i]] - Y[vs[(i + 1) % 3]]) ** 2)
    if (Lmax < this.minLen2) return false
    const h2 = this.minLen2 / 4
    const det = A[0] * A[3] - A[1] * A[2], inv = (u, w) => [(A[3] * u - A[1] * w) / det, (-A[2] * u + A[0] * w) / det]
    const I = inv((la * P[0][0] + lb * P[1][0] + lc * P[2][0]) / per, (la * P[0][1] + lb * P[1][1] + lc * P[2][1]) / per)
    let q = this.circum(t, A) ?? I
    if (!this.inTri(t, q[0], q[1])) { let best = Infinity, e0 = 0
      for (let i = 0; i < 3; i++) { const a = vs[i], b = vs[(i + 1) % 3], oa = orient(X[a], Y[a], X[b], Y[b], I[0], I[1]), oq = orient(X[a], Y[a], X[b], Y[b], q[0], q[1])
        if (oq < 0) { const lam = oa / (oa - oq); if (lam < best) { best = lam; e0 = i } } }
      const a = vs[e0], b = vs[(e0 + 1) % 3]; q = [(X[a] + X[b]) / 2, (Y[a] + Y[b]) / 2] }
    const rE = Math.sqrt(h2)
    // vertices within rE of a candidate: the mesh vertices bucketed on a grid of cell rE, those of its 3×3 cells
    if (!this.vgrid) { this.vgrid = new Map(); this.vcell = rE; for (let v = 0; v < this.nV; v++) if (this.vt[v].length) this.gridAdd(v) }
    const G = this.vgrid, c = this.vcell
    const ok = (x, y) => { const i0 = Math.floor(x / c), j0 = Math.floor(y / c)
      for (let i = i0 - 1; i <= i0 + 1; i++) for (let j = j0 - 1; j <= j0 + 1; j++) { const b = G.get(i * 1048576 + j); if (b) for (const v of b) { const dx = X[v] - x, dy = Y[v] - y; if (dx * dx + dy * dy < h2) return false } }
      return true }
    // nearest admissible point to the goal on I→goal, dyadic: λ = 1, 1/2, …, 2⁻²⁰, 0; none → unresolved
    let lam = -1
    for (let k = 0; k <= 21 && lam < 0; k++) { const l = k === 21 ? 0 : 2 ** -k, x = I[0] + l * (q[0] - I[0]), y = I[1] + l * (q[1] - I[1]); if (this.inTri(t, x, y) && ok(x, y)) lam = l }
    if (lam < 0) return false
    const p = [I[0] + lam * (q[0] - I[0]), I[1] + lam * (q[1] - I[1])]
    return this.insert(t, p[0], p[1], A, t, true) >= 0
  }
  gridAdd(v) { const k = Math.floor(this.X[v] / this.vcell) * 1048576 + Math.floor(this.Y[v] / this.vcell), b = this.vgrid.get(k); if (b) b.push(v); else this.vgrid.set(k, [v]) }
  // --------------------------------------------------- patch and its data
  // the patch's control functionals, dense: local nodes [{id, x, y}] (corners, their gradient stencils, the centre; the
  // centre sample at the centroid as id −1−t) and betaOf's weights B (N×10, Bernstein order). One construction for the
  // certificate (bound), the controls it charges (surfCtl) and the spline's controls.
  dense(t, P = this.T[t].v.map(v => [this.X[v], this.Y[v]]), vs = this.T[t].v, gv = vs.map(v => this.grad(v)), c = this.centre(t)) {
    if (!this.stamp || this.stamp.length < this.nV + 1) this.stamp = new Int32Array(2 * this.nV + 16).fill(-1)
    const st = this.stamp, touched = [], nodes = []
    const loc = id => { if (id < 0) { nodes.push({id, x: 0, y: 0}); return nodes.length - 1 } if (st[id] < 0) { st[id] = nodes.length; nodes.push({id, x: this.X[id], y: this.Y[id]}); touched.push(id) } return st[id] }
    const gs = [], vl = []
    for (let i = 0; i < 3; i++) { const g = gv[i]; vl.push(g.vw ? {li: g.ids.map(loc), w: g.vw} : loc(vs[i])); gs.push({li: g.ids.map(loc), gx: g.gx, gy: g.gy}) }
    const cl = c.ids.map(id => { const i = loc(id); if (id < 0) { nodes[i].x = c.x; nodes[i].y = c.y } return i })
    for (const id of touched) st[id] = -1
    return {nodes, B: betaOf(P, nodes.length, vl, gs, cl, c.w)}
  }
  surfFunctionals(t) {
    const vs = this.T[t].v, P = vs.map(v => [this.X[v], this.Y[v]])
    const fnv = vs.map(v => { const g = this.grad(v); return {f: g.vw ? new Map(g.ids.map((id, i) => [id, g.vw[i]])) : new Map([[v, 1]]), gx: new Map(g.ids.map((id, i) => [id, g.gx[i]])), gy: new Map(g.ids.map((id, i) => [id, g.gy[i]]))} })
    const c = this.centre(t)
    const cm = new Map(c.ids.map((id, i) => [id, c.w[i]]))
    return controlFunctionals(P, fnv, cm)
  }
  // K4 (5 components) over the points' box in frame phi: the field's frame hook, else the scalar K over the axis box
  // (every component). A scalar K bounds the axis partials; in a frame at φ each partial is a combination of them with
  // |weights| summing to (|c| + |s|)⁴ (up to 4 at 45°); kIso (every directional 4th derivative bounded): no factor.
  kFrame(phi, pts, need = Infinity) {
    const c = Math.cos(phi), s = Math.sin(phi)
    if (this.f.K4) { let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity
      for (const [x, y] of pts) { const u = c * x + s * y, w = -s * x + c * y; a0 = Math.min(a0, u); a1 = Math.max(a1, u); b0 = Math.min(b0, w); b1 = Math.max(b1, w) }
      const K = this.K4({phi, a0, a1, b0, b1}); return K && K.every(Number.isFinite) ? K : null }
    if (!this.f.K4s) return null
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity; for (let q = 0; q < pts.length; q++) { const x = pts[q][0], y = pts[q][1]; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y) }
    this.stats.k4++; const k = this.f.K4s([x0, y0, x1, y1], need); if (k === null || k === undefined || !Number.isFinite(k)) return null
    const r = this.kIso ? 1 : (Math.abs(c) + Math.abs(s)) ** 4 * (1 + 2 ** -50), kr = k * r
    return [kr, kr, kr, kr, kr]
  }
  // E_v = |g_v − ∇f(v)| per axis component, certified once per gradient fit (cached on the fit object)
  gradErr(v) {
    const g = this.grad(v); if (!g.ids || g.vw) return null
    if (g.E !== undefined) return this.Eup?.get(v) ?? g.E
    const pts = [[this.X[v], this.Y[v]], ...g.ids.map(i => [this.X[i], this.Y[i]])], K = this.kFrame(0, pts)
    if (!K) { g.E = null; return null }
    let ex = 0, ey = 0, ax = 0, ay = 0
    g.ids.forEach((i, k) => { const dx = this.X[i] - this.X[v], dy = this.Y[i] - this.Y[v], r = SC.rhoV(K, dx, dy), wu = g.gx[k], wv = g.gy[k]
      ex += Math.abs(wu) * r; ey += Math.abs(wv) * r; ax += Math.abs(wu); ay += Math.abs(wv) })
    g.E = [ex + this.delta * ax, ey + this.delta * ay]; return g.E
  }
  // value-sample error on t's corners (the declared δ; the noise module's where it measured more)
  dOf(vs) { return this.noise.delta(vs) }
  centreErr(t) {
    const c = this.centre(t); if (c.ids && c.ids.length === 1 && c.ids[0] < 0) return this.dOf(this.T[t].v)
    if (!c.ids) return null; if (c.E !== undefined) return c.E
    const K = this.kFrame(0, [[c.x, c.y], ...c.ids.map(i => [this.X[i], this.Y[i]])]); if (!K) { c.E = null; return null }
    let e = 0, a = 0; c.ids.forEach((i, k) => { e += Math.abs(c.w[k]) * SC.rhoV(K, this.X[i] - c.x, this.Y[i] - c.y); a += Math.abs(c.w[k]) })
    c.E = e + this.delta * a; return c.E
  }
  // a provisional record (deferred centre) confirmed: the centroid sampled, the bound completed from its stored Hermite
  // part and corner E with the centre's E and the rounding terms — the bound splitBound gives with the centroid sampled.
  // null: not within τ, or the corners' functionals changed: the caller re-takes the whole certificate.
  confirm(t, r) { const vs = this.T[t].v; for (let i = 0; i < 3; i++) if (this.grad(vs[i]) !== r.g[i]) return null
    const Ec = this.centreErr(t); if (Ec === null) return null
    const c = this.centre(t), sc = c.ids && this.surfCtl(t); if (!sc) return null
    let bm = 0; for (const x of sc.b) bm = Math.max(bm, Math.abs(x)); const g = sc.n * 2 ** -53 / (1 - sc.n * 2 ** -53)
    const sups = SC.partSupsHull(vs.map(v => [this.X[v], this.Y[v]]), this.supA ??= SC.partSupsHull(vs.map(v => [this.X[v], this.Y[v]]))) // scratch
    const b = (r.H + (SC.fitPart(sups, r.E, Ec, this.dOf(vs)) + this.noise.point(vs)) + 2 * g * (sc.wsum + Math.abs(sc.fref)) + 16 * 2 ** -52 * (Math.abs(sc.fref) + bm)) * (1 + 2 ** -40)
    if (!(b <= this.tau)) return null
    const rec = {bound: b, splitCert: true, deps: [...r.g, c]}; if (r.y) rec.y = r.y; else this.T[t].cert = {b: sc.b, bound: b}
    this.bcache.set(t, rec); return rec }
  // the centroid may wait (lazy centre): not sampled yet and inside the domain
  lazyCentre(t) { if (this.ccache.has(t)) return false
    const [a, b, d] = this.T[t].v, x = (this.X[a] + this.X[b] + this.X[d]) / 3, y = (this.Y[a] + this.Y[b] + this.Y[d]) / 3
    return !(this.outV && this.outV(x, y)) }
  // The split certificate of t: H + F + rounding (certificate.js), or null (K or a functional unknown: sbKnull), or a
  // lower bound that already fails (lazy centre), or a provisional pass (deferred centre: sbProv).
  splitBound(t, P, vs, Hgiven = null) {
    this.sbKnull = false; this.sbProv = false
    const E0 = this.gradErr(vs[0]), E1 = this.gradErr(vs[1]), E2 = this.gradErr(vs[2]); if (E0 === null || E1 === null || E2 === null) return null; const E = [E0, E1, E2]
    if (E.some(e => !(e[0] < Infinity && e[1] < Infinity)) && this.jump.near(t, P)) { this.sbKnull = true; return null } // a gradient with no error bound next to a jump: the measured rule, not refinement
    // lazy centre: the centroid not sampled yet. Every term but the centre's is known without its value: the Hermite part
    // (exact data: it reads the centroid's position only) and the corners' fit part; the centre's own term sup|φ_c|·E_c
    // (E_c = dOf(vs) for a sampled centroid, else a fit's Σ|w_k|ρ_k + δΣ|w_k| ≥ δ) and the rounding terms (≥ 0) are
    // bounded below by δ and 0. Where that lower bound already exceeds τ the bound fails whatever the centroid holds: it is
    // returned as is and the centroid is never sampled. Else the centroid is sampled and the bound is exactly the one
    // without this rule.
    let lazy = this.lazyCentre(t), Ec, c, dead = false; const defer = lazy && this.deferC && !this.T[t].piece
    const unlazy = () => { if (!lazy) return !dead; lazy = false; Ec = this.centreErr(t); if (Ec === null) { dead = true; return false } c = this.centre(t); return true }
    if (lazy) { Ec = this.dOf(vs); c = {x: (P[0][0] + P[1][0] + P[2][0]) / 3, y: (P[0][1] + P[1][1] + P[2][1]) / 3} }
    else { Ec = this.centreErr(t); if (Ec === null) { this.sbKnull = true; return null } c = this.centre(t) }
    const sups = SC.partSupsHull(P, this.supB ??= SC.partSupsHull(P)) // a function of the corners: computed per call into a scratch table
    const lowFit = () => SC.fitPart(sups, E, this.delta, this.dOf(vs)) + this.noise.point(vs)
    let H = Hgiven ?? Infinity
    if (Hgiven === null && this.kIso && this.f.K4s && !this.f.K4) { // a rotation-invariant scalar K: the isotropic rule, C_H(A)·K·L⁴
      const [L2, A] = SC.longestEdgeAngles(P), CT = SC.hermIso(A)
      // need (a hint only; the bound below uses whatever K comes back): the K at which this bound reaches τ, the fit part
      // taken now (the rounding terms are left out, hence the 2⁻¹⁰ short)
      const rest = SC.fitPart(sups, E, Ec, this.dOf(vs)) + this.noise.point(vs), need = rest < this.tau ? (this.tau - rest) * (1 - 2 ** -10) / (CT * SC.HERM_MARGIN * L2 * L2) : 0
      // cheap K first: an enclosure already in hand over a box ⊇ t's box (an ancestor's, or the cached dyadic cover), used
      // when within need; else the K query
      let K = null
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity; for (const [x, y] of P) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y) }
      // kb: per triangle the K enclosure its certificate used, over the box of triangle kbT[t] (its own, or an ancestor's)
      const ins = u => { const [a, b, c] = this.T[u].v, X = this.X, Y = this.Y
        return Math.min(X[a], X[b], X[c]) <= x0 && Math.min(Y[a], Y[b], Y[c]) <= y0 && Math.max(X[a], X[b], X[c]) >= x1 && Math.max(Y[a], Y[b], Y[c]) >= y1 }
      let k = null
      if (this.checking) { const u = this.kbOf(t); if (u >= 0 && ins(u)) k = this.kbK[t] } else { // check(): the K enclosure this triangle's certificate used, no K query
        const st = this.parSt ??= [], stamp = this.parStamp = (this.parStamp ?? 0) + 1; st.length = 0; { const pr = this.T[t].par; if (pr) for (let q = 0; q < pr.length; q++) st.push(pr[q]) }
        for (let n = 0; st.length && n < 16 && k === null; n++) { const p = st.pop(), Tp = this.T[p]; if (Tp.seenK === stamp) continue; Tp.seenK = stamp; const u = this.kbOf(p)
          if (u >= 0 && ins(u)) { if (this.kbK[p] <= need) { k = this.kbK[p]; this.setKb(t, u, k) } }
          else { const pr = Tp.par; if (pr) for (let q = 0; q < pr.length; q++) st.push(pr[q]) } }
        if (k === null && this.f.K4cached) { const c = this.f.K4cached([x0, y0, x1, y1]); if (c !== null && c <= need) { k = c; this.setKb(t, t, c) } } }
      if (k !== null) K = [k, k, k, k, k]
      else if (!this.checking) { K = this.kFrame(0, P, need); if (K) this.setKb(t, t, K[0]) }
      if (K) { const h = CT * SC.HERM_MARGIN * K[0] * L2 * L2 * (1 + 2 ** -40); if (h < H) H = h }
    }
    // a frame-K field: the Hermite part in the longest-edge frame (closed form, max-K table, envelope: the least)
    if (Hgiven === null && this.f.K4) { const h = SC.hermFrame(P, phi => this.kFrame(phi, P)); if (h !== null && h < H) H = h }
    // no bound yet (K unknown in that frame): the frames' Hermite part, each frame stopping once a part reaches the H in hand
    if (H === Infinity) for (const phi of [...this.frames(vs), ...[0, 1, 2].map(i => { const p = P[i], q = P[(i + 1) % 3]; return Math.atan2(q[0] - p[0], -(q[1] - p[1])) })]) { const K = this.kFrame(phi, P); if (!K) continue; const h = SC.hermite(P, [c.x, c.y], sups, phi, K, H); if (h < H) H = h }
    if (H === Infinity || dead) { this.sbKnull = true; return null }
    this.sbH = H // (the Hermite part taken: the isotropic yield starts from it)
    if (lazy) { const lb = (H + lowFit()) * (1 + 2 ** -40); if (lb > this.tau) return lb
      if (defer) { this.sbProv = true; this.sbProvRec = {H, E}; return lb } // deferred: confirmed in the final pass
      if (!unlazy()) { this.sbKnull = true; return null } }
    const sc = this.surfCtl(t); if (!sc) return null
    let bm = 0; for (const x of sc.b) bm = Math.max(bm, Math.abs(x))
    const g = sc.n * 2 ** -53 / (1 - sc.n * 2 ** -53)
    return (H + (SC.fitPart(sups, E, Ec, this.dOf(vs)) + this.noise.point(vs)) + 2 * g * (sc.wsum + Math.abs(sc.fref)) + 16 * 2 ** -52 * (Math.abs(sc.fref) + bm)) * (1 + 2 ** -40)
  }
  // a measured triangle's patch kept for its children's convergence test without its checks (the jump module's bulge
  // failure decides the leaf before its pieces are measured)
  patchOnly(t) { const sc = this.surfCtl(t); if (!sc) return
    const vs = this.T[t].v, {nodes} = this.dense(t, undefined, vs, vs.map(v => this.grad(v)), this.centre(t))
    this.T[t].nokPatch = {b: sc.b, ids: nodes.map(n => n.id).sort((a, b) => a - b).join()} }
  // the controls of t now: b (10), fref, max_q Σ|w||f − fref|, n (terms); null where a value is missing
  surfCtl(t) {
    const vs = this.T[t].v, fref = this.fv(vs[0]) ?? this.fv(vs[1]) ?? this.fv(vs[2]) ?? 0
    const g0 = this.grad(vs[0]), g1 = this.grad(vs[1]), g2 = this.grad(vs[2]), c = this.centre(t); if (!g0.ids || !g1.ids || !g2.ids || !c.ids) return null; const gv = [g0, g1, g2]
    const {nodes, B} = this.dense(t, undefined, vs, gv, c), N = nodes.length, fv = new Array(N).fill(.5)
    for (let k = 0; k < N; k++) { const f = this.val(nodes[k].id); if (f === null) return null; fv[k] = f - fref }
    const b = new Array(10); let wsum = 0, n = 0
    for (let q = 0; q < 10; q++) { let s = 0, a = 0, m = 0; for (let k = 0, o = q; k < N; k++, o += 10) { const w = B[o]; if (w) { const u = w * fv[k]; s += u; a += Math.abs(u); m++ } } b[q] = fref + s; wsum = Math.max(wsum, a); n = Math.max(n, m + 3) }
    return {b, fref, wsum, n}
  }
  val(id) { if (id >= 0) return this.fv(id); const [a, b, d] = this.T[-1 - id].v; return this.sample((this.X[a] + this.X[b] + this.X[d]) / 3, (this.Y[a] + this.Y[b] + this.Y[d]) / 3) }
  // --------------------------------------------------------------- output
  /**
   * The spline's data (TriangularSpline's layout): per output entry (a leaf, or each of its pieces) its barycentric map
   * and 10 controls; the locate structures (a walk over the leaves from a seed grid, the insertion DAG where a walk is
   * blocked); the bands about jumps. Plain typed arrays: no reference to the builder.
   */
  splineData() {
    const L = this.leaves(), X = this.X, Y = this.Y, T = this.T, E = this.E, NT = T.length
    const ctl = new Map(); let bmax = 0
    for (const t of L) {
      if (this.unres.has(t) || (this.bcache.get(t) ?? this.bound(t)).out) continue
      for (const u of (this.bcache.get(t) ?? this.bound(t)).pieces ?? [t]) {
        this.centre(u) // (before the controls: the same sample order as the certificate's)
        const vs = T[u].v, fref = this.fv(vs[0]) ?? this.fv(vs[1]) ?? this.fv(vs[2]) ?? 0 // controls about a local reference value (constants reproduced exactly)
        ctl.set(u, this.surfCtl(u)?.b ?? this.surfFunctionals(u).map(m => { let s = 0; for (const [k, w] of m) s += w * (this.val(k) - fref); return fref + s }))
        bmax = Math.max(bmax, (this.bcache.get(u) ?? this.bound(u)).bound) } }
    this.stamp = undefined
    // entries: a leaf's own triangle, or its pieces (in leaves() order; an entry without controls: an unresolved or
    // out leaf, kind bit 0 clear)
    const NL = L.length, idx = new Map(L.map((t, i) => [t, i]))
    const vmap = new Map(), vxy = [], vi = v => { let k = vmap.get(v); if (k === undefined) { vmap.set(v, k = vxy.length / 2); vxy.push(X[v], Y[v]) } return k }
    const lv = new Int32Array(NL * 3), nb = new Int32Array(NL * 3).fill(-1), id = new Int32Array(NL), np = new Uint16Array(NL)
    const pvs = [], ENT = []
    L.forEach((t, i) => { const v = T[t].v; id[i] = t
      for (let e = 0; e < 3; e++) { lv[3 * i + e] = vi(v[e])
        const n = this.otherT(v[e], v[(e + 1) % 3], t); nb[3 * i + e] = n === undefined ? -1 : idx.get(n) }
      const ps = this.bcache.get(t)?.pieces
      if (ps) { np[i] = ps.length; for (const u of ps) { ENT.push(u); for (const w of T[u].v) pvs.push(vi(w)) } } else ENT.push(t) })
    const ct = new Float64Array(ENT.length * 10), ek = new Uint8Array(ENT.length)
    let nokArea = 0, nokN = 0
    ENT.forEach((t, i) => {
      const cb = ctl.get(t); if (!cb) return
      for (let k = 0; k < 10; k++) ct[10 * i + k] = cb[k]
      ek[i] = 1
      if (this.bcache.get(t)?.nok) { const [a, b, c] = T[t].v; ek[i] |= 2; nokN++; nokArea += Math.abs((X[b] - X[a]) * (Y[c] - Y[a]) - (X[c] - X[a]) * (Y[b] - Y[a])) / 2 }
    })
    // the insertion DAG (where a walk is blocked): per triangle its corners and the triangles that replaced it
    let nk = 0; for (const r of T) if (r.kids) nk += r.kids.length
    const ks = new Int32Array(NT + 1), kl = new Int32Array(nk), dv = new Int32Array(NT * 3)
    for (let t = 0, o = 0; t < NT; t++) { ks[t] = o; if (T[t].kids) for (const k of T[t].kids) kl[o++] = k; ks[t + 1] = o
      const v = T[t].v; for (let i = 0; i < 3; i++) dv[3 * t + i] = vi(v[i]) }
    const E64 = Float64Array.from(E), roots = Int32Array.from(this.roots)
    // the walk's seed per bucket of a G×G grid: the leaf holding the bucket's centre (by the DAG)
    const G = Math.max(1, Math.ceil(Math.sqrt(NL))), gx = G / (E64[2] - E64[0]), gy = G / (E64[3] - E64[1]), seed = new Int32Array(G * G)
    const V = Float64Array.from(vxy)
    for (let j = 0; j < G; j++) for (let i = 0; i < G; i++) seed[j * G + i] = idx.get(dagLocate(V, dv, ks, kl, roots, this.n0, E64, E64[0] + (i + .5) / gx, E64[1] + (j + .5) / gy))
    // jump bands of the accepted jump leaves
    const bands = []; for (const [t, bd] of this.jump.bands) if (!T[t].kids && this.bcache.get(t)?.jump) bands.push([t, bd])
    const band = {leaf: Int32Array.from(bands.map(b => b[0])), q: Float64Array.from(bands.flatMap(([, bd]) => bd.Q.flat())), w: Float64Array.from(bands.map(b => b[1].w)), or: Int8Array.from(bands.map(b => b[1].or)), box: Float64Array.from(bands.flatMap(b => b[1].box))}
    let maxDepth = 0, sd = 0; for (const t of L) { maxDepth = Math.max(maxDepth, T[t].depth); sd += T[t].depth }
    const stats = {leaves: NL, entries: ENT.length, unresolved: this.unres.size, evaluations: this.evals, maxDepth, meanDepth: sd / NL, maxBound: bmax, measuredLeaves: nokN, measuredArea: nokArea, yields: this.ystats}
    return {tolerance: this.tau, extent: E64, n0: this.n0, vxy: V, lv, nb, id, np, pv: Int32Array.from(pvs), ct, ek, seed, ks, kl, dv, roots, band, stats}
  }
  /**
   * Per leaf its corners, bound and kind (splitCert, delta, no-K, piece (+ its pieces), out, unresolved): what check()
   * re-derives.
   */
  certificates() {
    const T = this.T, X = this.X, Y = this.Y, Pof = u => T[u].v.map(v => [X[v], Y[v]])
    const kindOf = r => r.out ? 'out' : r.pieces ? 'piece' : r.nok ? 'no-K' : r.splitCert ? 'splitCert' : r.delta ? 'delta' : 'other'
    return this.leaves().map(t => { const r = this.bcache.get(t)
      if (this.unres.has(t) || !r) return {id: t, P: Pof(t), bound: r ? r.bound : null, kind: 'unresolved'}
      const e = {id: t, P: Pof(t), bound: r.bound, kind: kindOf(r)}
      if (r.pieces && !r.out) e.pieces = r.pieces.map(p => { const q = this.bcache.get(p); return {id: p, P: Pof(p), bound: q ? q.bound : null, kind: q ? kindOf(q) : 'none'} })
      return e })
  }
  // check(): per leaf that is neither out nor unresolved, its bound record (and its pieces') cleared and bound() taken
  // again from the builder's data: the same samples (one the build did not take is refused: null, and the leaf fails),
  // gradients, centres, cut points, measured patches, and the K enclosure the leaf's certificate used (no K query); no
  // gradient upgrade. A failure: a fresh bound over τ, different from the stored one, or one that asked for a new sample.
  // The build's records are put back afterwards; stats and evaluations are left as they were.
  check(certs) {
    const t0 = performance.now(), tau = this.tau, st0 = JSON.stringify(this.stats), ev0 = this.evals, dc = this.deferC, nu = this.noUp
    const failures = [], byKind = {}; let checked = 0
    this.checking = true; this.checkNew = 0; this.deferC = false; this.noUp = true
    try {
      for (const e of certs) { if (e.kind === 'out' || e.kind === 'unresolved') continue
        const t = e.id, old = this.bcache.get(t)
        if (!old || this.T[t].kids) { failures.push({id: t, kind: e.kind, P: e.P, stored: e.bound, fresh: null, error: 'no record'}); continue }
        const ps = old.pieces ?? [], oldP = ps.map(p => this.bcache.get(p))
        this.bcache.delete(t); for (const p of ps) this.bcache.delete(p)
        this.capOf = new Map([[t, old.y ?? 1], ...ps.map((p, i) => [p, oldP[i]?.y ?? 1])])
        const n0 = this.checkNew; let r = null, err
        try { r = this.bound(t) } catch (x) { err = String(x) }
        const fresh = r ? r.bound : null, newS = this.checkNew - n0
        checked++; byKind[e.kind] = (byKind[e.kind] ?? 0) + 1
        if (err || newS || !(fresh <= tau) || fresh !== e.bound) failures.push({id: t, kind: e.kind, P: e.P, stored: e.bound, fresh, newSamples: newS, error: err})
        for (const p of r?.pieces ?? []) if (!ps.includes(p)) this.bcache.delete(p)
        this.bcache.set(t, old); ps.forEach((p, i) => { if (oldP[i]) this.bcache.set(p, oldP[i]); else this.bcache.delete(p) })
      }
    } finally {
      this.checking = false; this.deferC = dc; this.noUp = nu; this.stamp = undefined; this.capOf = null
      const st = this.stats; for (const k of Object.keys(st)) delete st[k]; Object.assign(st, JSON.parse(st0)) }
    if (this.evals !== ev0) failures.push({error: 'evals changed', by: this.evals - ev0})
    return {ok: failures.length === 0, failures, checked, byKind, ms: +(performance.now() - t0).toFixed(1)}
  }
}
