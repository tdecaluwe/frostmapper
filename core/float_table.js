/**
 * A hash table of keys of `arity` (1 or 2) doubles → a double: open
 * addressing (linear probing, load ≤ 0.7) in typed arrays, so a few million
 * entries cost tens of bytes each and no objects. A key's first double is
 * not -1 (the empty mark); get() is undefined when absent.
 */
export class FloatTable {
  #bits = new Float64Array(1)
  #words = new Uint32Array(this.#bits.buffer)

  constructor(arity = 1) {
    this.arity = arity
    this.#alloc(1 << 12)
  }

  #alloc(capacity) {
    this.mask = capacity - 1
    this.keys = new Float64Array(capacity * this.arity).fill(-1)
    this.vals = new Float64Array(capacity)
    this.size = 0
  }

  get byteLength() {
    return this.keys.byteLength + this.vals.byteLength
  }

  #hash(a, b) {
    const w = this.#words, d = this.#bits
    d[0] = a
    let h = Math.imul(w[0] ^ Math.imul(w[1], 0x9e3779b1), 0x85ebca6b)
    if (this.arity === 2) { d[0] = b; h = Math.imul(h ^ w[0] ^ Math.imul(w[1], 0x27d4eb2f), 0xc2b2ae35) }
    h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16
    return h & this.mask
  }

  #find(a, b) {
    const keys = this.keys, mask = this.mask
    if (this.arity === 1) {
      for (let i = this.#hash(a, 0); ; i = (i + 1) & mask) {
        const q = keys[i]
        if (q === a || q === -1) return i
      }
    }
    for (let i = this.#hash(a, b); ; i = (i + 1) & mask) {
      const q = keys[2 * i]
      if (q === a && keys[2 * i + 1] === b || q === -1) return i
    }
  }

  get(a, b = 0) {
    const i = this.#find(a, b)
    return this.keys[this.arity * i] === -1 ? undefined : this.vals[i]
  }

  // (b: 0 for one-double keys)
  set(a, b, value) {
    if ((this.size + 1) * 10 > (this.mask + 1) * 7) {
      const keys = this.keys, vals = this.vals, n = this.arity
      this.#alloc(2 * (this.mask + 1))
      for (let i = 0; i < vals.length; i++) if (keys[n * i] !== -1) this.set(keys[n * i], n === 2 ? keys[n * i + 1] : 0, vals[i])
    }
    const i = this.#find(a, b), n = this.arity
    if (this.keys[n * i] === -1) {
      this.keys[n * i] = a
      if (n === 2) this.keys[n * i + 1] = b
      this.size++
    }
    this.vals[i] = value
  }
}
