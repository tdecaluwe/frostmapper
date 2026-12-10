// The builder's records. Each class gives every instance one fixed shape (all
// fields declared in the constructor), so property accesses stay monomorphic.

/**
 * A vertex gradient: the functional g = Σ_k (gx[k], gy[k])·f(node ids[k])
 * and its certified error E = [|g_x − ∂_x f|, |g_y − ∂_y f|] (null: not
 * computed yet; [∞, ∞]: measured, uncertified).
 *   k, sig  the ring a fitted gradient read (k graph steps) and its signature
 *   fd      an own stencil (fixed once), hex: the hexagonal stencil
 *   meas    measured (K unknown): no error bound
 *   vw      no sample at the vertex: the value's extrapolation weights
 *   s       per axis the stencil's step
 *   up      a cheaper stencil's upgrade: {mode, E} (the error it would have)
 *   watch   the vertices whose edges a fitted gradient depends on
 */
export class Grad { constructor(ids, gx, gy, k, sig) { this.ids = ids; this.gx = gx; this.gy = gy; this.k = k; this.sig = sig; this.fd = undefined; this.hex = undefined
  this.meas = undefined; this.vw = undefined; this.E = undefined; this.s = undefined; this.up = undefined; this.watch = undefined } }

/** The incidence set of every isolated node (gradient stencil points, cut points): shared and always empty. */
export const NOVT = Object.freeze([])

/**
 * A triangle: corners v, the triangles that replaced it (kids, null while a
 * leaf), its depth and the triangles it replaced (par).
 *   seenK     a walk's visit stamp
 *   cert      a certified triangle's controls and bound (the delta certificate)
 *   nokPatch  a measured triangle's patch (its children's convergence test)
 *   pieces    a clipped or cut leaf's pieces (pieceKey: their corners)
 *   piece     a piece (jpiece: of a jump cut; host: its leaf)
 */
export class Tri { constructor(v, kids, depth, par = null) { this.v = v; this.kids = kids; this.depth = depth; this.par = par; this.seenK = 0
  this.cert = null; this.nokPatch = null; this.pieces = null; this.pieceKey = null; this.piece = false; this.jpiece = false; this.host = null } }

/** A replaced triangle's record after the build: what the locate structure reads. */
export class Done { constructor(r) { this.v = r.v; this.kids = r.kids; this.depth = r.depth } }

// The sample cache: (x, y) → value (null where the field has none). Open addressing over the coordinates' bits (linear
// probing, doubled at 3/4 full); keys compare as SameValueZero (−0 = 0, NaN = NaN).
const SB = new Float64Array(2), SI = new Int32Array(SB.buffer)
export class SCache {
  constructor() { this.cap = 1024; this.n = 0; this.K = new Float64Array(2048); this.V = new Float64Array(1024); this.S = new Uint8Array(1024) }
  find(x, y) { // the slot holding (x, y), or the empty slot where it would go
    SB[0] = x === 0 ? 0 : x !== x ? NaN : x; SB[1] = y === 0 ? 0 : y !== y ? NaN : y
    let h = Math.imul(SI[0] ^ Math.imul(SI[1], 0x85EBCA77), 0x9E3779B1) ^ Math.imul(SI[2] ^ Math.imul(SI[3], 0xC2B2AE3D), 0x27D4EB2F); h ^= h >>> 15; h = Math.imul(h, 0x2C1B3C6D); h ^= h >>> 12
    const m = this.cap - 1, K = this.K, S = this.S
    for (let i = h & m; ; i = (i + 1) & m) { if (S[i] === 0) return i; const a = K[2 * i], b = K[2 * i + 1]; if ((a === x || a !== a && x !== x) && (b === y || b !== b && y !== y)) return i } }
  get(x, y) { const i = this.find(x, y), s = this.S[i]; return s === 0 ? undefined : s === 2 ? null : this.V[i] }
  set(x, y, v) { let i = this.find(x, y); if (this.S[i] === 0) { if (4 * (this.n + 1) > 3 * this.cap) { this.grow(); i = this.find(x, y) } this.n++; this.K[2 * i] = x; this.K[2 * i + 1] = y }
    if (v === null) this.S[i] = 2; else { this.S[i] = 1; this.V[i] = v } }
  grow() { const K = this.K, V = this.V, S = this.S, c = this.cap; this.cap = 2 * c; this.K = new Float64Array(4 * c); this.V = new Float64Array(2 * c); this.S = new Uint8Array(2 * c)
    for (let i = 0; i < c; i++) if (S[i]) { const j = this.find(K[2 * i], K[2 * i + 1]); this.K[2 * j] = K[2 * i]; this.K[2 * j + 1] = K[2 * i + 1]; this.V[j] = V[i]; this.S[j] = S[i] } }
  get size() { return this.n }
}
