// Segments, chosen by a key's hash: each grows on its own, so growing copies
// a sliver of the table (no transient doubling of the whole).
const SEGMENT_BITS = 6
const SEGMENTS = 1 << SEGMENT_BITS
// A segment's least capacity, its largest load, and its growth factor: its
// load stays within 0.79…0.88 once grown (about 18 to 20 bytes per value of
// one-double keys and double values).
const MIN_CAPACITY = 8
const MAX_LOAD = .88
// (faster while small: each growth leaves a few objects as garbage)
const GROWTH = 1.12, SMALL_GROWTH = 1.3, SMALL = 2 ** 14
// A segment's largest size in bytes (address space reserved, not memory).
const MAX_BYTES = 2 ** 30

/**
 * A hash table of keys of `arity` (1 or 2) doubles → a number: open
 * addressing (linear probing) in typed arrays, keys and values apart (values
 * a Float64Array, or Int32Array for small integers: `Values`), so a few
 * million entries cost under 20 bytes each and no objects. A key's first
 * double is not -1 (the empty mark); get() is undefined when absent.
 */
export class FloatTable {
  #bits = new Float64Array(1)
  #words = new Uint32Array(this.#bits.buffer)

  constructor(arity = 1, Values = Float64Array) {
    this.arity = arity
    this.Values = Values
    this.clear()
  }

  /** Removes every entry (and gives back the memory at once). */
  clear() {
    this.size = 0
    // Per segment its keys and values, on resizable buffers, grown in place
    // (no new objects per growth: each would be old-generation garbage once
    // replaced); its capacity is values.length.
    const n = this.arity, V = this.Values
    if (this.keys) for (const a of [...this.keys, ...this.vals]) a.buffer.transfer(0)
    this.keys = Array.from({length: SEGMENTS}, () => new Float64Array(MIN_CAPACITY * n).fill(-1))
    this.vals = Array.from({length: SEGMENTS}, () => new V(MIN_CAPACITY))
    this.counts = new Uint32Array(SEGMENTS)
  }

  /** Gives back all its memory; it is not used after. */
  release() {
    for (const a of [...this.keys, ...this.vals]) a.buffer.transfer(0)
    this.keys = this.vals = null
    FloatTable.#scratchKeys = new Float64Array(0)
    FloatTable.#scratchValues = new Float64Array(0)
  }

  // A segment's entries while it grows (shared: one table grows at a time).
  static #scratchKeys = new Float64Array(0)
  static #scratchValues = new Float64Array(0)

  get byteLength() {
    let n = 0
    for (let s = 0; s < SEGMENTS; s++) n += this.keys[s].byteLength + this.vals[s].byteLength
    return n
  }

  #hash(a, b) {
    const w = this.#words, d = this.#bits
    d[0] = a
    let h = Math.imul(w[0] ^ Math.imul(w[1], 0x9e3779b1), 0x85ebca6b)
    if (this.arity === 2) { d[0] = b; h = Math.imul(h ^ w[0] ^ Math.imul(w[1], 0x27d4eb2f), 0xc2b2ae35) }
    h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16
    return h >>> 0
  }

  // A hash's home in a segment of `capacity` entries (its low bits, scaled).
  static #home(h, capacity) {
    return Math.floor(((h << SEGMENT_BITS) >>> 0) * capacity / 4294967296)
  }

  // The entry index of key (a, b) in segment s, or of the empty entry ending its probe.
  #find(s, h, a, b) {
    const k = this.keys[s], capacity = this.vals[s].length
    if (this.arity === 1) {
      for (let i = FloatTable.#home(h, capacity); ; i = i + 1 === capacity ? 0 : i + 1) {
        const q = k[i]
        if (q === a || q === -1) return i
      }
    }
    for (let i = FloatTable.#home(h, capacity); ; i = i + 1 === capacity ? 0 : i + 1) {
      const q = k[2 * i]
      if (q === a && k[2 * i + 1] === b || q === -1) return i
    }
  }

  get(a, b = 0) {
    const h = this.#hash(a, b), s = h >>> (32 - SEGMENT_BITS), i = this.#find(s, h, a, b)
    return this.keys[s][this.arity * i] === -1 ? undefined : this.vals[s][i]
  }

  // (b: 0 for one-double keys)
  set(a, b, value) {
    const h = this.#hash(a, b), s = h >>> (32 - SEGMENT_BITS), n = this.arity
    if ((this.counts[s] + 1) > MAX_LOAD * this.vals[s].length) this.#grow(s)
    const i = this.#find(s, h, a, b), k = this.keys[s]
    if (k[n * i] === -1) {
      k[n * i] = a
      if (n === 2) k[n * i + 1] = b
      this.counts[s]++
      this.size++
    }
    this.vals[s][i] = value
  }

  /** Removes a key (if present): whether it was. */
  delete(a, b = 0) {
    const h = this.#hash(a, b), s = h >>> (32 - SEGMENT_BITS), k = this.keys[s], v = this.vals[s], n = this.arity, capacity = v.length
    let i = this.#find(s, h, a, b)
    if (k[n * i] === -1) return false
    // Backward shift: an entry after the hole whose probe passed it moves into it.
    for (let j = i + 1 === capacity ? 0 : i + 1; k[n * j] !== -1; j = j + 1 === capacity ? 0 : j + 1) {
      const home = FloatTable.#home(this.#hash(k[n * j], n === 2 ? k[n * j + 1] : 0), capacity)
      if (i <= j ? home <= i || home > j : home <= i && home > j) {
        k.copyWithin(n * i, n * j, n * j + n)
        v[i] = v[j]
        i = j
      }
    }
    k.fill(-1, n * i, n * i + n)
    this.counts[s]--
    this.size--
    return true
  }

  /** Calls visit(a, b, value) for each entry (b: 0 for one-double keys); none may be added meanwhile. */
  forEach(visit) {
    const n = this.arity
    for (let s = 0; s < SEGMENTS; s++) {
      const k = this.keys[s], v = this.vals[s]
      for (let i = 0; i < v.length; i++) if (k[n * i] !== -1) visit(k[n * i], n === 2 ? k[n * i + 1] : 0, v[i])
    }
  }

  #grow(s) {
    const k = this.keys[s], v = this.vals[s], n = this.arity, length = v.length, capacity = Math.ceil((length < SMALL ? SMALL_GROWTH : GROWTH) * length)
    if (FloatTable.#scratchKeys.length < n * length) FloatTable.#scratchKeys = new Float64Array(Math.ceil(n * length * 1.5))
    if (FloatTable.#scratchValues.length < length) FloatTable.#scratchValues = new Float64Array(Math.ceil(length * 1.5))
    const ok = FloatTable.#scratchKeys, ov = FloatTable.#scratchValues
    ok.set(k)
    for (let i = 0; i < length; i++) ov[i] = v[i]
    k.buffer.transfer(0); v.buffer.transfer(0)
    const k2 = this.keys[s] = new Float64Array(capacity * n).fill(-1), v2 = this.vals[s] = new this.Values(capacity)
    { const k = k2, v = v2
    for (let i = 0; i < length; i++) {
      if (ok[n * i] === -1) continue
      const a = ok[n * i], b = n === 2 ? ok[n * i + 1] : 0
      let j = FloatTable.#home(this.#hash(a, b), capacity)
      while (k[n * j] !== -1) j = j + 1 === capacity ? 0 : j + 1
      k[n * j] = a
      if (n === 2) k[n * j + 1] = b
      v[j] = ov[i]
    }
  }}
}
