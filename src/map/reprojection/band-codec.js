// Band masks as contours: a compact, exact byte format for one tile's spans
// (the stored form, in IndexedDB).
//
// encodeBands(spans, width, height) → Uint8Array; decodeBands(bytes) → the same
// spans, bit-exact (Int32Array [x, y, w, band, …]), or null; bandHeader(bytes)
// → {version, width, height, count}. The spans are what bandSpans (band-mask.js)
// returns, null (no valued pixel) included.
//
// ── Model ──────────────────────────────────────────────────────────────────────
// A row of the mask is a step function on the pixels [0, W) with values in
// Z ∪ {∅} (∅: no value, the pixels no span covers). It is its first value b₀
// and its crossings 0 < c₁ < … < c_k < W, where the value changes, each with
// its step s_i = (value right of c_i) − (value left of it). Values are int32
// and ∅ is −2³¹; values and steps are taken modulo 2³² (int32 arithmetic), so
// every step is a nonzero int32 and b₀ + s₁ + … + s_i is the value after c_i.
// The spans of a row are its runs of value ≠ ∅, left to right: [c_i, c_(i+1))
// with c₀ = 0 and c_(k+1) = W. bandSpans' spans tile every row, and across a
// contour the band changes by ±1, so steps are ±1 but for rare jumps.
//
// The field is smooth, so a row's crossings are the previous row's contours,
// moved a little. A contour that continues is the sequence of its positions
// x₀, x₁, … and is coded by its second differences, Δ²x_n = x_n − 2x_(n−1) +
// x_(n−2): the prediction is constant slope, p = x_(n−1) + d with d = x_(n−1) −
// x_(n−2) (d = 0 for a contour born in the previous row). Sampling a straight
// line leaves Δ² ∈ {−1, 0, 1}; on real tiles it is so in 98 % of contour rows,
// 0 in half of them. Contours are born (a crossing no contour continues to)
// and end. The right edge x = W is a contour that never moves: births after
// the last contour are births before it.
//
// A steady row is the previous row with every contour at its prediction (all
// Δ² = 0, none born or ending), y one more and b₀ the same: a row of a uniform
// tile, or of contours running straight. Steady rows are counted, not coded.
// Rows are coded in the order of the spans (bandSpans appends the rows with
// no value of their own after the others), each against the row before it in
// that order; y and b₀ as changes, Δy − 1 and Δb₀.
//
// ── Bytes ──────────────────────────────────────────────────────────────────────
//   tile    := version:u8 (= 1) · W:varint · H:varint · N:varint · stream
//   N: the number of spans; N = 0: no valued pixel (decodes as null), and the
//   tile ends there. varint: unsigned LEB128 (7 bits per byte, low first).
//   stream  := bits, most significant first within a byte, zero padded to the
//              byte: groups, until N spans are decoded
//   group   := E₀(m) · row               m steady rows, then a coded row (left
//                                        out once the m steady rows end the N)
//   row     := head · contour-code for each contour of the previous row (by
//              position) · edge-code
//   head    := 0                         Δy = 1 and Δb₀ = 0
//            | 1 · E₀(z(Δy − 1)) · E₀(z(Δb₀))
//   contour-code, for a contour with prediction p:
//            0                           continues at p       (Δ² = 0)
//          | 10                          continues at p + 1   (Δ² = +1)
//          | 110                         continues at p − 1   (Δ² = −1)
//          | 1110                        ends
//          | 11110 · birth · contour-code a contour is born before it
//          | 11111 · ±(Δ², 2)            continues at p + Δ², |Δ²| ≥ 2
//   edge-code := 0 (the row ends) | 11110 · birth · edge-code
//   birth   := E₄(g − 1) · ±(s, 1)       a crossing at c = c' + g with step s
//                                        (c': this row's previous crossing, or 0)
//   ±(v, l) := sign bit (1: v < 0) · E₀(|v| − l)
//   E_k(v)  := Exp-Golomb of order k: u = v + 2^k in ⌊log₂u⌋ + 1 bits, after
//              ⌊log₂u⌋ − k zeros
//   z(v)    := 2v for v ≥ 0, −2v − 1 for v < 0
// Initially the previous row is y = −1, b₀ = 0, with no contour. A contour
// keeps its step while it continues. A coded row must decode to at least one
// span, crossings strictly increasing in (0, W), y in [0, H), and nothing but
// zero bits may follow the N-th span.
//
// Any span list with spans of width ≥ 1 inside [0, W) × [0, H), the spans of
// a row consecutive in the list, ordered and disjoint, touching spans in
// different bands, and bands other than −2³¹ is coded exactly; bandSpans' are
// (it merges touching spans of one band). encodeBands throws a RangeError on
// any other list, decodeBands on malformed bytes. An empty list codes as null.
//
// Which crossing continues which contour is the coder's choice and only
// changes the size: a contour continues to the next crossing of its step
// within MATCH = 8 pixels of its prediction; else that crossing is born if it
// comes first, or the contour ends.
//
// ── Measured (tests/band-codec-node.mjs has the exactness checks) ───────────
// Real tiles, OpenLayers' default grid of FROST:TRIPTYCHIAL / EPSG:3031, L0–8,
// 256·r pixels for r = 1, √2, 2, 2√2: 98 / 62 bytes a tile at the median, 852 /
// 431 at p95 (as Int32 spans, 16 bytes a span: 60–470× more); L0–4 at r = 1,
// 49 / 38 KB in all. Encoding takes 50–200 µs a tile. Decoding takes ~15 ns a
// span: 7–11 µs a median tile, 21–56 µs at p95 (node; Chromium alike), while
// the page receives transferred spans in ~4 µs, so the band worker returns
// spans and decodes stored tiles itself.

export const BAND_CODEC_VERSION = 1
const NONE = -2147483648, K = 4, MATCH = 8

// ── Bit writer ───────────────────────────────────────────────────────────────
class BitWriter {
  constructor(size = 256) { this.bytes = new Uint8Array(size); this.length = 0; this.acc = 0; this.n = 0 }
  byte(v) { if (this.length === this.bytes.length) { const g = new Uint8Array(2 * this.length); g.set(this.bytes); this.bytes = g } this.bytes[this.length++] = v }
  varint(v) { while (v >= 128) { this.byte(v % 128 + 128); v = Math.floor(v / 128) } this.byte(v) }
  // up to 24 bits (v < 2^count)
  bits(v, count) {
    this.acc = this.acc * (1 << count) + v; this.n += count
    while (this.n >= 8) { this.n -= 8; const top = Math.floor(this.acc / 2 ** this.n); this.byte(top); this.acc -= top * 2 ** this.n }
  }
  // Exp-Golomb of order k, any v < 2^52
  golomb(v, k) {
    const u = v + 2 ** k; let len = 0; while (2 ** (len + 1) <= u) len++
    for (let z = len - k; z > 0; z -= Math.min(z, 24)) this.bits(0, Math.min(z, 24))
    for (let i = len; i >= 0; i -= 24) { const c = Math.min(24, i + 1); this.bits(Math.floor(u / 2 ** (i + 1 - c)) % (1 << c), c) }
  }
  signed(v, least) { this.bits(v < 0 ? 1 : 0, 1); this.golomb(Math.abs(v) - least, 0) }
  zigzag(v) { this.golomb(v >= 0 ? 2 * v : -2 * v - 1, 0) }
  finish() { if (this.n) this.bits(0, 8 - this.n); return this.bytes.slice(0, this.length) }
}

/** The tile's bytes: `spans` (packed x, y, w, band, as bandSpans returns them, or null) of a width × height tile. */
export function encodeBands(spans, width, height) {
  if (!(Number.isInteger(width) && width >= 1 && Number.isInteger(height) && height >= 1)) throw new RangeError('Invalid tile size')
  const out = new BitWriter(64 + (spans ? spans.length >> 1 : 0))
  out.byte(BAND_CODEC_VERSION); out.varint(width); out.varint(height)
  if (!spans || !spans.length) { out.varint(0); return out.finish() }
  if (spans.length % 4) throw new RangeError('Spans are packed by four')
  out.varint(spans.length / 4)
  // contours of the previous row (position, displacement, step) and of this one
  let ox = [], od = [], os = [], nx = [], ns = []
  let py = -1, pb = 0, steady = 0
  for (let i = 0; i < spans.length;) {
    // this row's crossings
    const y = spans[i + 1]
    if (!(Number.isInteger(y) && y >= 0 && y < height)) throw new RangeError(`Span row ${y} outside the tile`)
    nx.length = 0; ns.length = 0
    let b0 = NONE, end = 0, band = NONE
    for (; i < spans.length && spans[i + 1] === y; i += 4) {
      const x = spans[i], w = spans[i + 2], b = spans[i + 3]
      if (!(Number.isInteger(x) && Number.isInteger(w) && w >= 1 && x >= end && x + w <= width)) throw new RangeError(`Span ${x}+${w} out of order or outside row ${y}`)
      if (!(Number.isInteger(b) && b > NONE && b <= 2147483647)) throw new RangeError(`Band ${b} not an int32 above −2³¹`)
      if (x > end) { if (end > 0) { nx.push(end); ns.push((NONE - band) | 0) } band = NONE }
      if (x === 0) b0 = b
      else if (b === band) throw new RangeError(`Touching spans of one band in row ${y}`)
      else { nx.push(x); ns.push((b - band) | 0) }
      band = b; end = x + w
    }
    if (end < width) { nx.push(end); ns.push((NONE - band) | 0) }
    // a steady row: counted
    if (y === py + 1 && b0 === pb && nx.length === ox.length) {
      let a = 0; while (a < nx.length && nx[a] === ox[a] + od[a] && ns[a] === os[a]) a++
      if (a === nx.length) { steady++; py = y; for (a = 0; a < nx.length; a++) ox[a] = nx[a]; continue }
    }
    out.golomb(steady, 0); steady = 0
    // head
    if (y === py + 1 && b0 === pb) out.bits(0, 1)
    else { out.bits(1, 1); out.zigzag(y - py - 1); out.zigzag((b0 - pb) | 0) }
    py = y; pb = b0
    // contours: continued (Δ²), ended or born, in order; then the right edge
    const nd = new Array(nx.length).fill(0)
    let j = 0, last = 0
    const birth = () => { out.bits(30, 5); out.golomb(nx[j] - last - 1, K); out.signed(ns[j], 1); last = nx[j++] }
    for (let a = 0; a < ox.length; a++) {
      const p = ox[a] + od[a]
      for (;;) {
        if (j < nx.length && ns[j] === os[a] && Math.abs(nx[j] - p) <= MATCH) {
          const r = nx[j] - p
          if (r === 0) out.bits(0, 1); else if (r === 1) out.bits(2, 2); else if (r === -1) out.bits(6, 3)
          else { out.bits(31, 5); out.signed(r, 2) }
          nd[j] = nx[j] - ox[a]; last = nx[j++]; break
        }
        if (j < nx.length && nx[j] < p) { birth(); continue }
        out.bits(14, 4); break // ends
      }
    }
    while (j < nx.length) birth()
    out.bits(0, 1)
    ox = nx.slice(); os = ns.slice(); od = nd
  }
  if (steady) out.golomb(steady, 0)
  return out.finish()
}

function header(bytes) {
  if (!(bytes instanceof Uint8Array) || !bytes.length) throw new RangeError('Not a band tile')
  if (bytes[0] !== BAND_CODEC_VERSION) throw new RangeError(`Band tile version ${bytes[0]} unsupported`)
  let pos = 1
  const varint = () => {
    let v = 0, scale = 1
    for (;;) { if (pos >= bytes.length || scale > 2 ** 49) throw new RangeError('Truncated band tile'); const b = bytes[pos++]; v += (b & 127) * scale; if (b < 128) return v; scale *= 128 }
  }
  const width = varint(), height = varint(), count = varint()
  return {version: bytes[0], width, height, count, offset: pos}
}

/** {version, width, height, count} of a tile's bytes (count: spans, 0 for no valued pixel). */
export function bandHeader(bytes) { const {version, width, height, count} = header(bytes); return {version, width, height, count} }

// Decoder scratch: the contours of two rows (position, displacement, step).
let CX = new Int32Array(64), CD = new Int32Array(64), CS = new Int32Array(64), NX = new Int32Array(64), ND = new Int32Array(64), NS = new Int32Array(64)
// By the next three bits, a continuing contour's code: its length and Δ² (0, 10, 110).
const LENGTH = new Int32Array([1, 1, 1, 1, 2, 2, 3, 0]), MOVE = new Int32Array([0, 0, 0, 0, 1, 1, -1, 0])
// The bit reader's state while a rare code is read outside the decoder's loop (whose own state is in locals).
const R = {bytes: null, end: 0, pos: 0, acc: 0, n: 0}
function bit() {
  if (R.n === 0) { R.acc = (R.pos < R.end ? R.bytes[R.pos] : 0) << 24; R.pos++; R.n = 8 }
  const b = R.acc >>> 31; R.acc <<= 1; R.n--; return b
}
function golomb(k) {
  let z = 0; while (bit() === 0) if (++z > 40) throw new RangeError('Invalid band tile')
  let u = 1; for (let i = z + k; i > 0; i--) u = 2 * u + bit()
  return u - 2 ** k
}
const zigzag = () => { const u = golomb(0); return u % 2 ? -(u + 1) / 2 : u / 2 }
const signed = least => { const negative = bit(), v = golomb(0) + least; return negative ? -v : v }

/** The spans of a tile's bytes (Int32Array [x, y, w, band, …]), or null where it has no valued pixel. */
export function decodeBands(bytes) {
  const {width: W, height: H, count, offset} = header(bytes)
  if (!count) return null
  if (CX.length <= W) { CX = new Int32Array(W + 1); CD = new Int32Array(W + 1); CS = new Int32Array(W + 1); NX = new Int32Array(W + 1); ND = new Int32Array(W + 1); NS = new Int32Array(W + 1) }
  let cx = CX, cd = CD, cs = CS, nx = NX, nd = ND, ns = NS
  const out = new Int32Array(4 * count), end = bytes.length, total = 4 * count
  R.bytes = bytes; R.end = end
  // bit reader: acc holds n bits, left-aligned; refilled to at least 25
  let pos = offset, acc = 0, n = 0, o = 0, y = -1, b0 = 0, k = 0
  // the previous row's spans are out[from, o); still: its contours are all vertical (d = 0)
  let from = 0, still = false
  while (o < total) {
    while (n <= 24) { acc = (acc | (pos < end ? bytes[pos] : 0) << (24 - n)); pos++; n += 8 }
    // steady rows: every contour at its prediction
    let steady = 0
    if (acc < 0) { acc <<= 1; n-- } else { R.pos = pos; R.acc = acc; R.n = n; steady = golomb(0); pos = R.pos; acc = R.acc; n = R.n }
    for (; steady > 0; steady--) {
      if (++y >= H) throw new RangeError('Invalid band tile')
      const size = o - from
      if (o + size > total) throw new RangeError('Invalid band tile')
      if (still) { for (let q = from; q < o; q += 4) { out[q + size] = out[q]; out[q + size + 1] = y; out[q + size + 2] = out[q + 2]; out[q + size + 3] = out[q + 3] } from = o; o += size; continue }
      let band = b0, start = 0, last = 0
      from = o
      for (let j = 0; j <= k; j++) {
        let x = W
        if (j < k) { x = cx[j] += cd[j]; if (x <= last || x >= W) throw new RangeError('Invalid band tile'); last = x }
        if (band !== NONE) { out[o] = start; out[o + 1] = y; out[o + 2] = x - start; out[o + 3] = band; o += 4 }
        if (j < k) { band = (band + cs[j]) | 0; start = x }
      }
    }
    if (o === total) break
    while (n <= 24) { acc = (acc | (pos < end ? bytes[pos] : 0) << (24 - n)); pos++; n += 8 }
    const moved = acc >>> 31; acc <<= 1; n--; y++
    if (moved) { R.pos = pos; R.acc = acc; R.n = n; y += zigzag(); b0 = (b0 + zigzag()) | 0; pos = R.pos; acc = R.acc; n = R.n }
    if (y < 0 || y >= H) throw new RangeError('Invalid band tile')
    let m = 0, last = 0
    for (let a = 0; a <= k; a++) {
      for (;;) {
        if (n < 5) while (n <= 24) { acc = (acc | (pos < end ? bytes[pos] : 0) << (24 - n)); pos++; n += 8 }
        const t = acc >>> 29
        if (t < 7 && a < k) { // continues at p (0), p + 1 (10), p − 1 (110)
          const x = cx[a] + cd[a] + MOVE[t], len = LENGTH[t]
          acc <<= len; n -= len
          if (x <= last || x >= W) throw new RangeError('Invalid band tile')
          nx[m] = x; nd[m] = x - cx[a]; ns[m++] = cs[a]; last = x; break
        }
        if (t < 4) { acc = acc << 1; n--; break } // the right edge: the row ends
        const code = acc >>> 27
        if (code < 28 || code < 30 && a === k) throw new RangeError('Invalid band tile')
        if (code < 30) { acc = acc << 4; n -= 4; break } // ends
        acc = acc << 5; n -= 5
        R.pos = pos; R.acc = acc; R.n = n
        let x, step
        if (code === 30) { x = last + golomb(K) + 1; step = signed(1) } // born before it
        else if (a < k) { x = cx[a] + cd[a] + signed(2); step = cs[a] } // continues, |Δ²| ≥ 2
        else throw new RangeError('Invalid band tile')
        pos = R.pos; acc = R.acc; n = R.n
        if (x <= last || x >= W) throw new RangeError('Invalid band tile')
        nx[m] = x; nd[m] = code === 30 ? 0 : x - cx[a]; ns[m++] = step; last = x
        if (code === 31) break
      }
    }
    // the row's spans: its runs of value ≠ ∅
    let band = b0, start = 0
    const before = o
    for (let j = 0; j <= m; j++) {
      const x = j < m ? nx[j] : W
      if (band !== NONE) {
        if (o === total) throw new RangeError('Invalid band tile')
        out[o] = start; out[o + 1] = y; out[o + 2] = x - start; out[o + 3] = band; o += 4
      }
      if (j < m) { band = (band + ns[j]) | 0; start = x }
    }
    if (o === before) throw new RangeError('Invalid band tile')
    from = before; still = true
    for (let j = 0; j < m; j++) if (nd[j] !== 0) { still = false; break }
    let t = cx; cx = nx; nx = t; t = cd; cd = nd; nd = t; t = cs; cs = ns; ns = t; k = m
  }
  // all of the stream read, and only zero padding after it
  R.bytes = null
  if (pos - (n >> 3) !== end || acc) throw new RangeError('Invalid band tile')
  return out
}
