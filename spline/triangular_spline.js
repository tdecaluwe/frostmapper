// TriangularSpline: a certified piecewise-cubic approximation s of a field f
// over a rectangle: a triangulation, one cubic Bernstein–Bézier patch per
// triangle (an element of S₃(Δ)), and per triangle a proof that |s − f| ≤ τ
// there (or a measured check where the field's 4th derivatives have no
// proved bound). Built by Builder (builder.js); this class holds only typed
// arrays and evaluates.
import {Builder} from './builder.js'
import {Domain} from './domain.js'
import {inBand} from './jump.js'
import {KCover} from './k_cover.js'
import {dagLocate} from './locate.js'

/** The data layout's version (toData / fromData). */
export const DATA_VERSION = 2
// the typed arrays of toData()'s result, and those the spline holds at run time
const DATA_ARRAYS = ['extent', 'vxy', 'lv', 'nb', 'id', 'np', 'pv', 'seed', 'ek', 'vf', 'cv', 'dv', 'ks', 'kl', 'roots']
const RUN_ARRAYS = ['extent', 'vxy', 'lv', 'nb', 'id', 'np', 'pv', 'seed', 'ek', 'lf', 'aff', 'ct', 'dv', 'ks', 'kl', 'roots']
// ek (per entry): bit 0 the entry has controls, bit 1 measured (not certified), bit 2 (data only) its corner controls
// are stored with the others (not the vertices' values)
const HAS = 1, NOK = 2, FULL = 4

export class TriangularSpline {
  /**
   * Builds the spline of `field` within `tolerance` over `extent` (default: the field's extent). The field (plain data
   * and callbacks; see README "Fields"):
   *   at([x, y]) → value (null or a throw: none there)            required
   *   extent: [x0, y0, x1, y1]                                    the plane (also the K cover's root)
   *   evalErr: δ ≥ |at(p) − f(p)|                                  default 1e-12
   *   K4({phi, a0, a1, b0, b1}) → [K40, K31, K22, K13, K04] | null  4th-partial bounds over a rectangle of the frame
   *                                                               rotated by phi
   *   K4Box([x0, y0, x1, y1]) → [lo, hi] | hi | null               the same as one scalar over an axis box (hi), with a
   *                                                               lower end lo that every box meeting it exceeds
   *   K4BoxRefine: false                                          use each box's own K4Box only (no dyadic cover)
   *   isotropic: true                                             K4Box bounds every directional 4th derivative
   *   K5Box(box) → number | null                                  every directional 5th derivative (with isotropic and
   *                                                               harmonic f: the hexagonal gradient stencil)
   *   domain: {curves: [...]} | {polygons: [{pts, interior}], band?} | {inside(p) → boolean}
   * Without K4 or K4Box every leaf is measured (uncertified).
   *   certificates: keep the builder for certificates and check() (memory: the whole build stays alive).
   *   maxYields: (a test hook) the certificate's yields taken per triangle; 1: the a-priori bound only.
   */
  static build(field, {tolerance = .003, extent = null, certificates = false, maxYields = Infinity} = {}) {
    const e = extent ?? field.extent ?? [0, 0, 1, 1], root = field.extent ?? e
    const minLen = Math.max(e[2] - e[0], e[3] - e[1]) / 4096
    const hooks = {at: p => field.at(p)}
    if (typeof field.K4 === 'function') hooks.K4 = r => field.K4(r)
    const dom = field.domain ?? null
    let domain = null, inside = null
    if (dom?.curves) domain = Domain.fromCurves(dom.curves, minLen / 4, {at: p => field.at(p), extent: root})
    else if (dom?.polygons) domain = new Domain(dom.polygons, dom.band ?? 0, minLen / 4)
    else if (typeof dom?.inside === 'function') inside = dom.inside
    let cover = null
    if (typeof field.K4Box === 'function') {
      cover = new KCover({cell: b => field.K4Box(b), refine: field.K4BoxRefine !== false}, root, minLen, domain)
      hooks.K4s = (box, need) => cover.query(box, need)
      hooks.K4cached = box => cover.cached(box)
      if (typeof field.K5Box === 'function') hooks.K5 = b => { let v; try { v = field.K5Box(b) } catch { v = null } return v >= 0 && v < Infinity ? v : null }
      hooks.kIso = !!field.isotropic
    }
    const B = new Builder(hooks, {tolerance, extent: [...e], evalErr: field.evalErr ?? 1e-12, certificates, domain, maxYields}).build()
    const run = B.splineData()
    for (const k of ['lv', 'id', 'pv', 'seed', 'dv', 'ks', 'kl', 'roots']) run[k] = narrow(run[k]) // as fromData holds them
    cover?.clear()
    run.clip = domain ? {kind: 'domain', domain: domain.toData()} : inside ? {kind: 'inside'} : null
    const s = new this(null, {inside, run})
    if (certificates) { const certs = B.certificates(); s.certificates = certs; s.check = () => B.check(certs) }
    return s
  }

  /** From toData()'s result. A spline clipped by a domain predicate (field.domain.inside) needs it again: {inside}. */
  static fromData(data, {inside = null} = {}) { return new this(data, {inside}) }

  constructor(data, {inside = null, run = null} = {}) {
    if (!run) {
      if (data?.version !== DATA_VERSION) throw Error(`TriangularSpline: data version ${data?.version ?? 1}, expected ${DATA_VERSION} (rebuild the spline)`)
      run = decode(data)
    }
    // data: the non-array members (stats, tolerance, anything a caller added, e.g. timings)
    this.data = {}; if (data) for (const [k, v] of Object.entries(data)) if (!ArrayBuffer.isView(v) && k !== 'band' && k !== 'clip') this.data[k] = v
    this.data.version = DATA_VERSION
    for (const k of RUN_ARRAYS) if (run[k] !== undefined) this[k] = run[k]
    this.tolerance = run.tolerance
    this.n0 = run.n0
    this.stats = run.stats
    this.data.tolerance = run.tolerance; this.data.stats = run.stats
    const NL = this.id.length
    if (!this.aff) entries(this)
    const E = this.extent
    this.G = Math.max(1, Math.ceil(Math.sqrt(NL))); this.gx = this.G / (E[2] - E[0]); this.gy = this.G / (E[3] - E[1])
    // jump bands, by leaf (triangle id)
    const b = this.bandData = run.band; this.bands = new Map()
    for (let k = 0; k < b.leaf.length; k++) this.bands.set(b.leaf[k], {Q: [0, 1, 2, 3].map(i => [b.q[8 * k + 2 * i], b.q[8 * k + 2 * i + 1]]), w: b.w[k], or: b.or[k], box: Array.from(b.box.subarray(4 * k, 4 * k + 4))})
    // clip: the domain polygon, or the field's domain predicate
    this.clipData = run.clip ?? null
    this.clip = null
    if (run.clip?.kind === 'domain') { const d = Domain.fromData(run.clip.domain); this.clip = p => !d.outV(p[0], p[1]) }
    else if (run.clip?.kind === 'inside') {
      if (typeof inside !== 'function') throw Error('TriangularSpline: this spline is clipped by its field\'s domain predicate; pass {inside}')
      this.clip = p => { let r; try { r = inside(p) } catch { r = false } return r === true }
    }
    this.certificates = undefined; this.check = undefined
  }

  // Where the walk is blocked (a hull edge, the came-from edge on a sliver) or cycles: the insertion DAG. Returns a leaf index.
  #fallback(px, py) {
    if (!this.leafOf) { const id = this.id; this.leafOf = new Map(); for (let i = 0; i < id.length; i++) this.leafOf.set(id[i], i) }
    return this.leafOf.get(dagLocate(this.vxy, this.dv, this.ks, this.kl, this.roots, this.n0, this.extent, px, py))
  }

  /** The leaf (triangle id) holding (x, y), within the extent: a straight walk across leaf edges from a seed leaf, the insertion DAG where the walk is blocked. */
  locate(px, py) { return this.id[this.#leafAt(px, py)] }

  /** The index (0 … leafCount − 1, as leafCorners and leafEntries take it) of the leaf holding (x, y), within the extent. */
  leafIndex(px, py) { return this.#leafAt(px, py) }

  // the leaf index holding (px, py)
  #leafAt(px, py) {
    const E = this.extent, G = this.G, NB = this.nb, V = this.vxy, LV = this.lv, NL = this.id.length
    const i = Math.min(G - 1, Math.max(0, Math.floor((px - E[0]) * this.gx))), j = Math.min(G - 1, Math.max(0, Math.floor((py - E[1]) * this.gy)))
    let t = this.seed[j * G + i], from = -1
    for (let step = 0; step < 4 * NL; step++) {
      const o = 3 * t; let moved = false
      for (let e = 0; e < 3; e++) {
        const n = NB[o + e]; if (n < 0 || n === from) continue
        const a = 2 * LV[o + e], b = 2 * LV[o + (e + 1) % 3]
        if ((V[b] - V[a]) * (py - V[a + 1]) - (V[b + 1] - V[a + 1]) * (px - V[a]) < 0) { from = t; t = n; moved = true; break }
      }
      if (!moved) { // stopped: p is in t, or the walk was blocked
        for (let e = 0; e < 3; e++) { const a = 2 * LV[o + e], b = 2 * LV[o + (e + 1) % 3]; if ((V[b] - V[a]) * (py - V[a + 1]) - (V[b + 1] - V[a + 1]) * (px - V[a]) < 0) return this.#fallback(px, py) }
        return t
      }
    }
    return this.#fallback(px, py) // a walk that cycles
  }

  // the value at p and whether it was extrapolated (a clipped leaf's sliver beyond its pieces): [value, extrapolated] or null
  #eval(p) {
    const E = this.extent
    let px = p[0], py = p[1]
    const ex = 1e-12 * (E[2] - E[0]), ey = 1e-12 * (E[3] - E[1]) // rounding at the extent's edge: on it
    if (!(px >= E[0] - ex && px <= E[2] + ex && py >= E[1] - ey && py <= E[3] + ey)) return null
    px = Math.min(E[2], Math.max(E[0], px)); py = Math.min(E[3], Math.max(E[1], py))
    const li = this.#leafAt(px, py); let i = this.lf[li]; if (i < 0) return null
    const bd = this.bands.get(this.id[li]); if (bd && inBand(bd, px, py)) return null // the band about a jump
    if (this.clip && !this.clip(p)) return null
    const AFF = this.aff, CT = this.ct; let o = 6 * i, extrap = false
    let l1 = AFF[o] + AFF[o + 1] * px + AFF[o + 2] * py, l2 = AFF[o + 3] + AFF[o + 4] * px + AFF[o + 5] * py, l0 = 1 - l1 - l2
    const n = this.np[li]
    if (n) { // pieces: the one holding p, else the nearest (by its least barycentric), extrapolated
      let bi = i, bm = Math.min(l0, l1, l2), b1 = l1, b2 = l2
      for (let k = i + 1; k < i + n; k++) { const q = 6 * k, m1 = AFF[q] + AFF[q + 1] * px + AFF[q + 2] * py, m2 = AFF[q + 3] + AFF[q + 4] * px + AFF[q + 5] * py, m = Math.min(1 - m1 - m2, m1, m2); if (m > bm) { bm = m; bi = k; b1 = m1; b2 = m2 } }
      i = bi; o = 6 * i; l1 = b1; l2 = b2; l0 = 1 - l1 - l2
      if (bm < 0) extrap = true
    } else if (l0 < 0 || l1 < 0 || l2 < 0) { // rounding at a leaf edge (amplified on thin leaves): clamped into the leaf
      l0 = Math.max(0, l0); l1 = Math.max(0, l1); l2 = Math.max(0, l2); const z = l0 + l1 + l2; l0 /= z; l1 /= z; l2 /= z }
    const c = 10 * i
    // Bernstein order: 300 210 201 120 111 102 030 021 012 003
    const v = l0 * l0 * l0 * CT[c] + 3 * l0 * l0 * (l1 * CT[c + 1] + l2 * CT[c + 2]) + 3 * l0 * (l1 * l1 * CT[c + 3] + 2 * l1 * l2 * CT[c + 4] + l2 * l2 * CT[c + 5]) + l1 * l1 * l1 * CT[c + 6] + 3 * l1 * l1 * l2 * CT[c + 7] + 3 * l1 * l2 * l2 * CT[c + 8] + l2 * l2 * l2 * CT[c + 9]
    return [v, extrap, i]
  }

  /** s(p), p = [x, y]: null outside the extent, outside the field's domain, in an unresolved leaf or in a jump's band. */
  at(p) { const r = this.#eval(p); return r === null ? null : r[0] }

  /** true where at(p) comes from a certified patch, false from a measured (uncertified) one or an extrapolated sliver, null where at(p) is null. */
  certified(p) { const r = this.#eval(p); return r === null ? null : !r[1] && !(this.ek[r[2]] & NOK) }

  /** Plain data: structured-cloneable (postMessage); its typed arrays' buffers can be transferred (transferables()). */
  toData() { return encode(this) }
  /** The buffers of a toData() result, for postMessage's transfer list. */
  static transferables(data) {
    const out = []; for (const k of DATA_ARRAYS) if (ArrayBuffer.isView(data[k])) out.push(data[k].buffer)
    for (const v of Object.values(data.band)) out.push(v.buffer)
    if (data.clip?.domain) for (const P of data.clip.domain.polys) out.push(P.pts.buffer)
    return [...new Set(out)]
  }
  /** Bytes held by the typed arrays used at run time (the compatibility views below, once read, not counted). */
  get bytes() { let n = 0; for (const k of RUN_ARRAYS) if (ArrayBuffer.isView(this[k])) n += this[k].byteLength; return n }

  // Views in the earlier layout, built on first read: per leaf its corners (tv, 6 per leaf, leaf order); per triangle id
  // its first entry (leaf, −1: none) and piece count (npc, 0: unclipped); per entry 1 where measured (nok).
  get tv() { if (!this._tv) { const V = this.vxy, LV = this.lv, tv = this._tv = new Float64Array(2 * LV.length); for (let k = 0; k < LV.length; k++) { tv[2 * k] = V[2 * LV[k]]; tv[2 * k + 1] = V[2 * LV[k] + 1] } } return this._tv }
  get leaf() { if (!this._leaf) this.#byTriangle(); return this._leaf }
  get npc() { if (!this._npc) this.#byTriangle(); return this._npc }
  get nok() { if (!this._nok) { const ek = this.ek, n = this._nok = new Uint8Array(ek.length); for (let i = 0; i < ek.length; i++) n[i] = ek[i] & NOK ? 1 : 0 } return this._nok }
  #byTriangle() { const id = this.id; let m = 0; for (let i = 0; i < id.length; i++) if (id[i] > m) m = id[i]
    const leaf = this._leaf = new Int32Array(m + 1).fill(-1), npc = this._npc = new Int32Array(m + 1)
    for (let i = 0; i < id.length; i++) { leaf[id[i]] = this.lf[i]; npc[id[i]] = this.np[i] } }

  // Leaves and entries, for renderers that walk the mesh (README "Leaves and entries"). Leaf indices are 0 … leafCount − 1
  // (the order of id); an entry is a leaf's own triangle or one piece of a clipped leaf, its patch's controls at
  // ct[10e … 10e + 10) and its barycentric map at aff[6e … 6e + 6).
  /** The number of leaves. */
  get leafCount() { return this.id.length }
  /** The corners of leaf index i, counter-clockwise, as [x0, y0, x1, y1, x2, y2] written into `out` at `o`. */
  leafCorners(i, out = new Float64Array(6), o = 0) {
    const V = this.vxy, LV = this.lv
    for (let k = 0; k < 3; k++) { const v = 2 * LV[3 * i + k]; out[o + 2 * k] = V[v]; out[o + 2 * k + 1] = V[v + 1] }
    return out
  }
  /** The entries of leaf index i, [first, first + max(1, pieces)): first −1 where it has no patch, pieces 0 where it is not clipped. */
  leafEntries(i) { return {first: this.lf[i], pieces: this.np[i]} }
  /** Whether entry e's patch is measured (not certified). */
  entryMeasured(e) { return (this.ek[e] & NOK) !== 0 }
}

// The entries' barycentric maps (from their corners: the same expressions as the builder's) and each leaf's first entry
// with controls (lf, −1: none).
function entries(s) {
  const V = s.vxy, LV = s.lv, NP = s.np, PV = s.pv, ek = s.ek, NL = s.id.length, NE = ek.length
  const aff = s.aff = new Float64Array(6 * NE), lf = s.lf = new Int32Array(NL).fill(-1)
  let e = 0, p = 0
  for (let i = 0; i < NL; i++) {
    const n = NP[i] || 1
    for (let k = 0; k < n; k++, e++) {
      let a, b, c
      if (NP[i]) { a = PV[3 * p]; b = PV[3 * p + 1]; c = PV[3 * p + 2]; p++ } else { a = LV[3 * i]; b = LV[3 * i + 1]; c = LV[3 * i + 2] }
      if (!(ek[e] & HAS)) continue
      if (lf[i] < 0) lf[i] = e
      const Xa = V[2 * a], Ya = V[2 * a + 1], Xb = V[2 * b], Yb = V[2 * b + 1], Xc = V[2 * c], Yc = V[2 * c + 1], det = (Xb - Xa) * (Yc - Ya) - (Xc - Xa) * (Yb - Ya), o = 6 * e
      aff[o] = (-Xa * (Yc - Ya) + (Xc - Xa) * Ya) / det; aff[o + 1] = (Yc - Ya) / det; aff[o + 2] = -(Xc - Xa) / det
      aff[o + 3] = (-(Xb - Xa) * Ya + Xa * (Yb - Ya)) / det; aff[o + 4] = -(Yb - Ya) / det; aff[o + 5] = (Xb - Xa) / det
    }
  }
}

// the corner vertices of every entry, in entry order: [a, b, c] per entry
function entryCorners(s) {
  const LV = s.lv, NP = s.np, PV = s.pv, NL = s.id.length, out = new Int32Array(3 * s.ek.length)
  let e = 0, p = 0
  for (let i = 0; i < NL; i++) { const n = NP[i] || 1
    for (let k = 0; k < n; k++, e++) { for (let q = 0; q < 3; q++) out[3 * e + q] = NP[i] ? PV[3 * p + q] : LV[3 * i + q]; if (NP[i]) p++ } }
  return out
}

// Bernstein order 300 210 201 120 111 102 030 021 012 003: the corner controls are 0, 6, 9
const CORNER = [0, 6, 9], INNER = [1, 2, 3, 4, 5, 7, 8]

// toData(): the corner controls as one value per vertex (vf) wherever every entry's corner control at that vertex is
// that value bit for bit (ek bit 2 clear: 7 more controls in cv), else all 10 in cv (bit 2 set)
function encode(s) {
  const ek = s.ek, NE = ek.length, ct = s.ct, NV = s.vxy.length / 2, EC = entryCorners(s)
  const vf = new Float64Array(NV).fill(NaN), seen = new Uint8Array(NV)
  for (let e = 0; e < NE; e++) if (ek[e] & HAS) for (let q = 0; q < 3; q++) { const v = EC[3 * e + q]; if (!seen[v]) { seen[v] = 1; vf[v] = ct[10 * e + CORNER[q]] } }
  const out = new Uint8Array(NE); let n = 0
  for (let e = 0; e < NE; e++) { out[e] = ek[e]; if (!(ek[e] & HAS)) continue
    let full = false; for (let q = 0; q < 3; q++) if (!Object.is(vf[EC[3 * e + q]], ct[10 * e + CORNER[q]])) full = true
    if (full) out[e] |= FULL; n += full ? 10 : 7 }
  const cv = new Float64Array(n); n = 0
  for (let e = 0; e < NE; e++) { if (!(ek[e] & HAS)) continue
    if (out[e] & FULL) for (let q = 0; q < 10; q++) cv[n++] = ct[10 * e + q]; else for (const q of INNER) cv[n++] = ct[10 * e + q] }
  const nb = neighbours(s.lv, NV)
  const d = {}
  for (const [k, v] of Object.entries(s.data)) d[k] = v
  Object.assign(d, {version: DATA_VERSION, tolerance: s.tolerance, stats: s.stats, extent: s.extent, vxy: s.vxy, lv: narrow(s.lv), id: narrow(s.id),
    np: narrow(s.np), pv: narrow(s.pv), seed: narrow(s.seed), ek: out, vf, cv, n0: s.n0, dv: narrow(s.dv), ks: narrow(s.ks), kl: narrow(s.kl), roots: narrow(s.roots), band: s.bandData, clip: s.clipData})
  // the neighbours across leaf edges are the leaves sharing that edge: stored only where that rule does not give them
  for (let k = 0; k < nb.length; k++) if (nb[k] !== s.nb[k]) { d.nb = s.nb; break }
  return d
}

// an array of non-negative integers in the narrowest unsigned type that holds them (the same array if none narrower)
function narrow(a) { let m = 0; for (let i = 0; i < a.length; i++) if (a[i] > m) m = a[i]
  const C = m < 256 ? Uint8Array : m < 65536 ? Uint16Array : Uint32Array
  return a instanceof C ? a : C.from(a) }

// per leaf edge e (corners e, e + 1) the other leaf on that edge, −1 on the hull
function neighbours(lv, NV) {
  const NL = lv.length / 3, nb = new Int32Array(3 * NL).fill(-1), edge = new Map()
  for (let t = 0; t < NL; t++) for (let e = 0; e < 3; e++) { const a = lv[3 * t + e], b = lv[3 * t + (e + 1) % 3], k = a < b ? a * NV + b : b * NV + a, o = edge.get(k)
    if (o === undefined) edge.set(k, 3 * t + e); else { nb[3 * t + e] = Math.floor(o / 3); nb[o] = t } }
  return nb
}

// fromData(): the run-time arrays (ct rebuilt, aff and lf by entries())
function decode(d) {
  const ek = new Uint8Array(d.ek.length), NE = ek.length, ct = new Float64Array(10 * NE)
  const run = {tolerance: d.tolerance, stats: d.stats, extent: d.extent, vxy: d.vxy, lv: d.lv, nb: d.nb ?? neighbours(d.lv, d.vxy.length / 2), id: d.id, np: Uint16Array.from(d.np), pv: d.pv, seed: d.seed, ek, ct, n0: d.n0, dv: d.dv, ks: d.ks, kl: d.kl, roots: d.roots, band: d.band, clip: d.clip}
  const EC = entryCorners({lv: d.lv, np: run.np, pv: d.pv, id: d.id, ek})
  const vf = d.vf, cv = d.cv; let n = 0
  for (let e = 0; e < NE; e++) { const k = d.ek[e]; ek[e] = k & (HAS | NOK); if (!(k & HAS)) continue
    if (k & FULL) for (let q = 0; q < 10; q++) ct[10 * e + q] = cv[n++]
    else { for (let q = 0; q < 3; q++) ct[10 * e + CORNER[q]] = vf[EC[3 * e + q]]; for (const q of INNER) ct[10 * e + q] = cv[n++] } }
  return run
}
