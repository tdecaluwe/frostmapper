// The K cover: K over a triangle's box from the field's box enclosures
// (K4Box), refined only as far as the certificate needs it.
//
// A query (box, need) returns an upper bound on every 4th partial of the
// field over the box (kIso: in every direction), or null. need is the K at
// which the triangle's certificate would pass (a hint only: any returned
// value is sound). The box's own enclosure is taken first (one model cell
// for exactly that box, kept per box). Above need, the box is covered by
// aligned dyadic cells of the extent's quadtree at the level where a cell is
// at most half the box, each bounded once and shared by every box that meets
// it, and the cover is refined best-first (largest enclosure first) into the
// children that meet the box. K = min(own, max over the final cover): the
// cover holds the box and every value encloses its cell, so K is sound.
//
// Stops (each query ends at the first that holds):
//   pass   the largest cell is within need: K = that value;
//   fail   the largest cell's lower end exceeds need (no cover can reach it:
//          the triangle must split), or the cells reach the resolution floor
//          (minLen, the builder's) still above need;
//   null   the largest cell has no enclosure and meets the domain's boundary
//          (within the polyline's band): K adapts there (below);
//   budget an expected-value test at each doubling of the query's new cells:
//          go on iff P(pass | k)·R > E[further cells | reached 2^k], k =
//          ⌈log2(top/need)⌉ (how far the largest cell still is above need),
//          P with a uniform prior, (passes + 1)/(reached + 2), and E the mean
//          further cells, both over the earlier queries the bounds resolved;
//          R = 19, the cost of a vertex in cell-bounding units (a pass saves a
//          split). Fixed, so the spline is a function of its inputs alone.
// A null result near the domain's edge: each cover cell with no enclosure is
// split into children until each has one (adaptive cells), null at once where
// a cell grown by the polyline band meets the boundary, or below minLen.

/** The fixed cost ratio CPU per vertex ÷ CPU per cell of the K budget (a performance figure, not an accuracy setting). */
export const COST_RATIO = 19

export class KCover {
  /**
   * cell(box) → [lo, hi] (or a number: hi): the field's K4Box, an enclosure hi of every 4th partial over the box and a
   * lower end lo that every box meeting it exceeds (0: none known); null or a throw: unknown there. refine: false
   * takes each box's own enclosure only. extent: the quadtree's root (the field's extent); minLen: the builder's
   * resolution floor; domain: a Domain or null.
   */
  constructor({cell, refine = true}, extent, minLen, domain = null) {
    this.refine = refine
    this.X0 = extent[0]; this.Y0 = extent[1]; this.W = extent[2] - extent[0]; this.H = extent[3] - extent[1]
    this.minLen = minLen
    this.domain = domain
    this.cellOf = cell
    this.heap = [] // the cover's max-heap of quadtree cells (queries are not re-entrant)
    this.ev = [] // per k: {r: queries resolved having reached it, p: of which passed, x: their further cells}
    this.cells = 0 // cells bounded (own boxes and quadtree cells)
    this.gcells = 0 // quadtree cells bounded
    this.#init()
  }
  // Own boxes (by index): corners OB ×4, enclosure OV (NaN: none), lower end OL, need last tried OT (−1: none),
  // chained per hash bucket (OH heads, ON next, −1: end).
  // Quadtree cells (by index): enclosure CV (NaN: none), lower end CL, level CQ, column CI, row CJ, adaptive value CA,
  // state CS (MET: meets the domain's band computed, MEETS: its value, AD: adaptive value set, ADNULL: it is none),
  // children CK (4 slots from CK[c], −1: none yet); found by (level, column, row) in the open-addressed GH (index + 1).
  #init() {
    this.on = 0; this.OB = new Float64Array(4 * 256); this.OV = new Float64Array(256); this.OL = new Float64Array(256); this.OT = new Float64Array(256)
    this.ON = new Int32Array(256); this.OH = new Int32Array(512).fill(-1)
    this.cn = 0; this.CV = new Float64Array(256); this.CL = new Float64Array(256); this.CA = new Float64Array(256); this.CI = new Float64Array(256)
    this.CJ = new Float64Array(256); this.CQ = new Uint8Array(256); this.CS = new Uint8Array(256); this.CK = new Int32Array(256)
    this.kn = 0; this.KD = new Int32Array(256); this.GH = new Int32Array(512)
  }

  // ------------------------------------------------------------ own boxes
  static #BF = new Float64Array(1)
  static #BI = new Int32Array(KCover.#BF.buffer)
  #hash(b) { const BF = KCover.#BF, BI = KCover.#BI; let h = 0
    for (let q = 0; q < 4; q++) { BF[0] = b[q] === 0 ? 0 : b[q]; h = Math.imul(h ^ BI[0], 0x9E3779B1) ^ Math.imul(BI[1], 0x85EBCA77); h ^= h >>> 15 }
    return h }
  #ownGet(b) { const OB = this.OB; let e = this.OH[this.#hash(b) & (this.OH.length - 1)]
    while (e >= 0 && !(OB[4 * e] === b[0] && OB[4 * e + 1] === b[1] && OB[4 * e + 2] === b[2] && OB[4 * e + 3] === b[3])) e = this.ON[e]
    return e }
  #ownAdd(b, v, lo) { const e = this.on++
    if (e === this.OV.length) { this.OB = grow(this.OB); this.OV = grow(this.OV); this.OL = grow(this.OL); this.OT = grow(this.OT); this.ON = grow(this.ON) }
    if (2 * this.on > this.OH.length) { // rehash into twice the buckets
      const OH = this.OH = new Int32Array(2 * this.OH.length).fill(-1), OB = this.OB, m = OH.length - 1
      for (let k = 0; k < e; k++) { const h = this.#hash([OB[4 * k], OB[4 * k + 1], OB[4 * k + 2], OB[4 * k + 3]]) & m; this.ON[k] = OH[h]; OH[h] = k } }
    this.OB[4 * e] = b[0]; this.OB[4 * e + 1] = b[1]; this.OB[4 * e + 2] = b[2]; this.OB[4 * e + 3] = b[3]
    this.OV[e] = v === null ? NaN : v; this.OL[e] = lo; this.OT[e] = -1
    const h = this.#hash(b) & (this.OH.length - 1); this.ON[e] = this.OH[h]; this.OH[h] = e
    return e }

  // a model cell: {hi, lo} (hi null where unbounded)
  #bound(b) { this.cells++; let c; try { c = this.cellOf(b) } catch { c = null }
    if (!Array.isArray(c)) return {hi: typeof c === 'number' && c >= 0 && c < Infinity ? c : null, lo: 0}
    return {hi: c[1] >= 0 && c[1] < Infinity ? c[1] : null, lo: c[0] >= 0 ? c[0] : 0} }

  // ------------------------------------------------------- quadtree cells
  static #gh(l, i, j) { let h = Math.imul(l + 1, 0x9E3779B1) ^ Math.imul(i >>> 0, 0x85EBCA77) ^ Math.imul((i / 4294967296) >>> 0, 0x27D4EB2F); h ^= h >>> 15
    h = Math.imul(h ^ (j >>> 0), 0xC2B2AE3D) ^ Math.imul((j / 4294967296) >>> 0, 0x165667B1); h ^= h >>> 13; return h }
  // the slot of (l, i, j) in GH: its cell + 1, or 0 where it would go
  #slot(l, i, j) { const GH = this.GH, m = GH.length - 1
    for (let s = KCover.#gh(l, i, j) & m; ; s = (s + 1) & m) { const c = GH[s] - 1; if (c < 0 || this.CQ[c] === l && this.CI[c] === i && this.CJ[c] === j) return s } }
  #get(l, i, j) { return this.GH[this.#slot(l, i, j)] - 1 } // −1: not bounded
  #cell(l, i, j) { let s = this.#slot(l, i, j), c = this.GH[s] - 1
    if (c < 0) { const cw = this.W / 2 ** l, ch = this.H / 2 ** l, b = [this.X0 + i * cw, this.Y0 + j * ch, this.X0 + (i + 1) * cw, this.Y0 + (j + 1) * ch]
      const r = this.#bound(b); c = this.cn++
      if (c === this.CV.length) { for (const k of ['CV', 'CL', 'CA', 'CI', 'CJ', 'CQ', 'CS', 'CK']) this[k] = grow(this[k]) }
      this.CV[c] = r.hi === null ? NaN : r.hi; this.CL[c] = r.lo; this.CQ[c] = l; this.CI[c] = i; this.CJ[c] = j; this.CS[c] = 0; this.CK[c] = -1
      if (4 * this.cn > 3 * this.GH.length) { const G = this.GH; this.GH = new Int32Array(2 * G.length)
        for (let k = 0; k < c; k++) this.GH[this.#slot(this.CQ[k], this.CI[k], this.CJ[k])] = k + 1
        s = this.#slot(l, i, j) }
      this.GH[s] = c + 1; this.gcells++ }
    return c }
  // the cell's enclosure (null: none)
  #v(c) { const v = this.CV[c]; return v === v ? v : null }
  // does the cell, grown by the domain's band, meet the domain's boundary (computed once)
  #meets(c, x0, y0, cw, ch) { const S = this.CS[c]; if (S & MET) return (S & MEETS) !== 0
    const m = this.domain.meets([x0, y0, x0 + cw, y0 + ch], this.domain.band); this.CS[c] |= MET | (m ? MEETS : 0); return m }
  // a cell's K through children where it has none (near the domain's edge), cached on the cell
  #adaptive(l, i, j) {
    const e = this.#cell(l, i, j); if (this.CV[e] === this.CV[e]) return this.CV[e]
    if (this.CS[e] & AD) return this.CS[e] & ADNULL ? null : this.CA[e]
    const cw = this.W / 2 ** l, ch = this.H / 2 ** l, x0 = this.X0 + i * cw, y0 = this.Y0 + j * ch, dom = this.domain
    let v = null
    if (dom && !this.#meets(e, x0, y0, cw, ch) && Math.max(cw, ch) >= this.minLen) { v = 0
      for (let a = 0; a < 2 && v !== null; a++) for (let b = 0; b < 2; b++) { const u = this.#adaptive(l + 1, 2 * i + a, 2 * j + b); if (u === null) { v = null; break } if (u > v) v = u } }
    this.CS[e] |= AD | (v === null ? ADNULL : 0); if (v !== null) this.CA[e] = v
    return v
  }

  // the cover's heap of cells, keyed by the cell's value (∞ where unbounded)
  #push(c) { const H = this.heap, V = this.CV, key = c => { const v = V[c]; return v === v ? v : Infinity }; H.push(c); let q = H.length - 1
    while (q) { const p = (q - 1) >> 1; if (key(H[p]) >= key(H[q])) break; const x = H[p]; H[p] = H[q]; H[q] = x; q = p } }
  #pop() { const H = this.heap, V = this.CV, key = c => { const v = V[c]; return v === v ? v : Infinity }, top = H[0], last = H.pop()
    if (H.length) { H[0] = last; let q = 0
      for (;;) { const a = 2 * q + 1, b = a + 1; let m = q; if (a < H.length && key(H[a]) > key(H[m])) m = a; if (b < H.length && key(H[b]) > key(H[m])) m = b; if (m === q) break; const x = H[m]; H[m] = H[q]; H[q] = x; q = m } }
    return top }

  /** K over box = [x0, y0, x1, y1] for a certificate that passes at need, or null. */
  query(box, need) {
    let e = this.#ownGet(box)
    if (e < 0) { const c = this.#bound(box); e = this.#ownAdd(box, c.hi, c.lo) }
    const ov = this.OV[e], own = ov === ov ? ov : null
    if (own !== null && own <= need || need <= this.OT[e] || !this.refine) return own
    if (!(need > 0)) return own // the fit part alone reaches τ: no K passes
    if (this.OL[e] > need) { this.OT[e] = need; return own } // need unreachable: any cover bounds ≥ lo
    this.OT[e] = need
    const W = this.W, H0 = this.H, X0 = this.X0, Y0 = this.Y0, dom = this.domain, H = this.heap
    const w = Math.max((box[2] - box[0]) / W, (box[3] - box[1]) / H0, 1e-12), l = Math.max(0, Math.floor(-Math.log2(w)) + 1)
    const cw = W / 2 ** l, ch = H0 / 2 ** l
    const i0 = Math.floor((box[0] - X0) / cw), i1 = Math.min(Math.floor((box[2] - X0) / cw), 2 ** l - 1), j0 = Math.floor((box[1] - Y0) / ch), j1 = Math.min(Math.floor((box[3] - Y0) / ch), 2 ** l - 1)
    const gc0 = this.gcells; H.length = 0
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) this.#push(this.#cell(l, i, j))
    let K = null, fail = false
    const reached = []; let next = 1, evStop = false
    for (;;) { const c = H[0], cv = this.#v(c)
      const n = this.gcells - gc0
      if (n >= next && cv !== null) { const k = Math.min(256, Math.max(0, Math.ceil(Math.log2(cv / need)))); next *= 2; reached.push([k, n])
        const st = this.ev[k] ??= {r: 0, p: 0, x: 0}, P = (st.p + 1) / (st.r + 2), X = st.r ? st.x / st.r : Math.max(1, n)
        if (!(P * COST_RATIO > X)) { fail = true; evStop = true; break } }
      if (cv !== null && cv <= need) { K = cv; break }
      if (this.CL[c] > need) { fail = true; break }
      const cl = this.CQ[c], ci = this.CI[c], cj = this.CJ[c], cw = W / 2 ** cl, ch = H0 / 2 ** cl, x0 = X0 + ci * cw, y0 = Y0 + cj * ch
      if (cv === null && dom && this.#meets(c, x0, y0, cw, ch)) break // K null: adaptive cells below
      if (Math.max(cw, ch) / 2 < this.minLen) { if (cv === null) break; fail = true; break }
      this.#pop()
      if (this.CK[c] < 0) { const k = this.CK[c] = this.kn; this.kn += 4; while (this.kn > this.KD.length) this.KD = grow(this.KD); this.KD.fill(-1, k, k + 4) }
      const k0 = this.CK[c]
      for (let a = 0; a < 2; a++) for (let b = 0; b < 2; b++) { const cx0 = x0 + a * cw / 2, cy0 = y0 + b * ch / 2
        if (cx0 > box[2] || cx0 + cw / 2 < box[0] || cy0 > box[3] || cy0 + ch / 2 < box[1]) continue
        let ke = this.KD[k0 + 2 * a + b]; if (ke < 0) { ke = this.#cell(cl + 1, 2 * ci + a, 2 * cj + b); this.KD[k0 + 2 * a + b] = ke }
        this.#push(ke) } }
    // the budget's statistics: resolved queries only (a stopped one's outcome is unknown)
    if (!evStop) { const n = this.gcells - gc0; for (const [k, n0] of reached) { const st = this.ev[k]; st.r++; if (!fail && K !== null) st.p++; st.x += n - n0 } }
    if (fail) return own
    if (K === null) { K = 0 // adaptive K cells near the domain's edge
      for (let i = i0; i <= i1 && K !== null; i++) for (let j = j0; j <= j1; j++) { const v = this.#adaptive(l, i, j); if (v === null) { K = null; break } if (v > K) K = v } }
    if (K !== null && (own === null || K < own)) { this.OV[e] = K; return K }
    return own
  }

  /**
   * K over a box ⊇ box from what is already bounded, no model call: the box's
   * own entry, or a cover by bounded quadtree cells (their own value, else
   * the adaptive one) at the level holding the box and the two below; the
   * least such, or null.
   */
  cached(box) {
    const W = this.W, H0 = this.H, X0 = this.X0, Y0 = this.Y0, e = this.#ownGet(box); let best = e >= 0 && this.OV[e] === this.OV[e] ? this.OV[e] : null
    const w = Math.max((box[2] - box[0]) / W, (box[3] - box[1]) / H0, 1e-12), l0 = Math.max(0, Math.floor(-Math.log2(w)))
    for (let l = l0; l <= l0 + 2; l++) { const cw = W / 2 ** l, ch = H0 / 2 ** l
      const i0 = Math.floor((box[0] - X0) / cw), i1 = Math.min(Math.floor((box[2] - X0) / cw), 2 ** l - 1), j0 = Math.floor((box[1] - Y0) / ch), j1 = Math.min(Math.floor((box[3] - Y0) / ch), 2 ** l - 1)
      let K = 0; for (let i = i0; i <= i1 && K !== null; i++) for (let j = j0; j <= j1; j++) { const c = this.#get(l, i, j)
        const v = c < 0 ? null : this.CV[c] === this.CV[c] ? this.CV[c] : this.CS[c] & AD && !(this.CS[c] & ADNULL) ? this.CA[c] : null
        if (v === null) { K = null; break } if (v > K) K = v }
      if (K !== null && (best === null || K < best)) best = K }
    return best }

  /** Drops every bounded cell (after the build: no query follows). */
  clear() { this.heap.length = 0; this.#init() }
}

const MET = 1, MEETS = 2, AD = 4, ADNULL = 8
// a typed array of twice the length holding a's values
function grow(a) { const b = new a.constructor(2 * a.length); b.set(a); return b }
