// Segments, chosen by a key's hash: each grows on its own, so growing copies
// a sliver of the table (no transient doubling of the whole).
const SEGMENT_BITS = 6
const SEGMENTS = 1 << SEGMENT_BITS
// A segment's least capacity, its largest load, and its growth factor: its
// load stays within 0.64…0.8 once grown (16 to 25 bytes per value of
// one-double keys, against 23 to 46 for doubling at 0.7).
const MIN_CAPACITY = 8
const MAX_LOAD = .8
const GROWTH = 1.25

/**
 * A hash table of keys of `arity` (1 or 2) doubles → a double: open
 * addressing (linear probing) in typed arrays, a key and its value
 * interleaved, so a few million entries cost about 20 bytes each and no
 * objects. A key's first double is not -1 (the empty mark); get() is
 * undefined when absent.
 */
export class FloatTable {
  #bits = new Float64Array(1)
  #words = new Uint32Array(this.#bits.buffer)

  constructor(arity = 1) {
    this.arity = arity
    this.stride = arity + 1
    this.clear()
  }

  /** Removes every entry (and gives back the memory at once). */
  clear() {
    for (const e of this.segments ?? []) e.buffer.transfer(0)
    this.size = 0
    // Per segment its entries [key…, value] and capacity (entries).
    this.segments = Array.from({length: SEGMENTS}, () => new Float64Array(MIN_CAPACITY * this.stride).fill(-1))
    this.counts = new Uint32Array(SEGMENTS)
  }

  get byteLength() {
    let n = 0
    for (const s of this.segments) n += s.byteLength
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
    const e = this.segments[s], n = this.stride, capacity = e.length / n
    if (n === 2) {
      for (let i = FloatTable.#home(h, capacity); ; i = i + 1 === capacity ? 0 : i + 1) {
        const q = e[2 * i]
        if (q === a || q === -1) return i
      }
    }
    for (let i = FloatTable.#home(h, capacity); ; i = i + 1 === capacity ? 0 : i + 1) {
      const q = e[3 * i]
      if (q === a && e[3 * i + 1] === b || q === -1) return i
    }
  }

  get(a, b = 0) {
    const h = this.#hash(a, b), s = h >>> (32 - SEGMENT_BITS), i = this.#find(s, h, a, b), e = this.segments[s], n = this.stride
    return e[n * i] === -1 ? undefined : e[n * i + n - 1]
  }

  // (b: 0 for one-double keys)
  set(a, b, value) {
    const h = this.#hash(a, b), s = h >>> (32 - SEGMENT_BITS), n = this.stride
    let e = this.segments[s]
    if ((this.counts[s] + 1) > MAX_LOAD * (e.length / n)) e = this.#grow(s)
    const i = this.#find(s, h, a, b)
    if (e[n * i] === -1) {
      e[n * i] = a
      if (n === 3) e[n * i + 1] = b
      this.counts[s]++
      this.size++
    }
    e[n * i + n - 1] = value
  }

  /** Removes a key (if present): whether it was. */
  delete(a, b = 0) {
    const h = this.#hash(a, b), s = h >>> (32 - SEGMENT_BITS), e = this.segments[s], n = this.stride, capacity = e.length / n
    let i = this.#find(s, h, a, b)
    if (e[n * i] === -1) return false
    // Backward shift: an entry after the hole whose probe passed it moves into it.
    for (let j = i + 1 === capacity ? 0 : i + 1; e[n * j] !== -1; j = j + 1 === capacity ? 0 : j + 1) {
      const home = FloatTable.#home(this.#hash(e[n * j], n === 3 ? e[n * j + 1] : 0), capacity)
      if (i <= j ? home <= i || home > j : home <= i && home > j) {
        e.copyWithin(n * i, n * j, n * j + n)
        i = j
      }
    }
    e.fill(-1, n * i, n * i + n)
    this.counts[s]--
    this.size--
    return true
  }

  /** Calls visit(a, b, value) for each entry (b: 0 for one-double keys); none may be added meanwhile. */
  forEach(visit) {
    const n = this.stride
    for (const e of this.segments) for (let i = 0; i < e.length; i += n) if (e[i] !== -1) visit(e[i], n === 3 ? e[i + 1] : 0, e[i + n - 1])
  }

  #grow(s) {
    const old = this.segments[s], n = this.stride, capacity = Math.ceil(GROWTH * old.length / n)
    const e = this.segments[s] = new Float64Array(capacity * n).fill(-1)
    for (let i = 0; i < old.length; i += n) {
      if (old[i] === -1) continue
      const a = old[i], b = n === 3 ? old[i + 1] : 0
      let j = FloatTable.#home(this.#hash(a, b), capacity)
      while (e[n * j] !== -1) j = j + 1 === capacity ? 0 : j + 1
      e.set(old.subarray(i, i + n), n * j)
    }
    // Freed now, not when collected.
    old.buffer.transfer(0)
    return e
  }
}
