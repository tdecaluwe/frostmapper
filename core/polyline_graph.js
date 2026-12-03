import {CapacityError, TopologyError} from './errors.js'

// The hash of a vertex's key pair (numbers up to 2^53: both 32-bit halves of
// each), for the vertex table's slots.
const pointHash = (a, b) => {
  let h = Math.imul(a | 0, 73856093) ^ Math.imul((a / 4294967296) | 0, 83492791) ^ Math.imul(b | 0, 19349663) ^ Math.imul((b / 4294967296) | 0, 2654435761)
  h = Math.imul(h ^ (h >>> 16), 0x45d9f3b)
  return (h ^ (h >>> 16)) >>> 0
}

/**
 * A graph in which every vertex has at most two neighbours, so that it is a
 * set of open paths and cycles, walked into polylines. A vertex is
 * identified by a pair of keys (numbers up to 2^53): adding the same pair
 * twice yields the same vertex, which is how pieces added separately join.
 *
 * Fixed capacity, typed arrays, no allocation per vertex; reset() empties
 * it for reuse.
 */
export class PolylineGraph {
  vertices = 0

  /** @param capacity the most vertices (CapacityError beyond it) */
  constructor(capacity) {
    this.capacity = capacity
    this.tableSize = 2 ** Math.ceil(Math.log2(capacity * 2))
    this.keyA = new Float64Array(this.tableSize)
    this.keyB = new Float64Array(this.tableSize)
    this.ids = new Uint32Array(this.tableSize)
    this.xs = new Float64Array(capacity)
    this.ys = new Float64Array(capacity)
    this.a = new Int32Array(capacity)
    this.b = new Int32Array(capacity)
    this.boundary = new Uint8Array(capacity)
    this.seen = new Uint8Array(capacity)
    /** The vertex ids of the last walk. */
    this.order = new Uint32Array(capacity + 1)
  }

  get byteLength() {
    return ['keyA', 'keyB', 'ids', 'xs', 'ys', 'a', 'b', 'boundary', 'seen', 'order'].reduce((n, k) => n + this[k].byteLength, 0)
  }

  /** Empties the graph. */
  reset() {
    this.vertices = 0
    this.ids.fill(0)
    this.a.fill(-1)
    this.b.fill(-1)
    this.seen.fill(0)
  }

  /** The vertex of a key pair (in either order), or -1. */
  find(ka, kb) {
    if (ka > kb) [ka, kb] = [kb, ka]
    let slot = pointHash(ka, kb) & (this.tableSize - 1)
    while (this.ids[slot]) {
      if (this.keyA[slot] === ka && this.keyB[slot] === kb) return this.ids[slot] - 1
      slot = (slot + 1) & (this.tableSize - 1)
    }
    return -1
  }

  /** The vertex of a key pair, added at (x, y) if new; `boundary` marks it. */
  add(ka, kb, x, y, boundary = false) {
    if (ka > kb) [ka, kb] = [kb, ka]
    let slot = pointHash(ka, kb) & (this.tableSize - 1)
    while (this.ids[slot]) {
      if (this.keyA[slot] === ka && this.keyB[slot] === kb) return this.ids[slot] - 1
      slot = (slot + 1) & (this.tableSize - 1)
    }
    const id = this.vertices++
    if (id >= this.capacity) throw new CapacityError('PolylineGraph is full')
    this.keyA[slot] = ka
    this.keyB[slot] = kb
    this.ids[slot] = id + 1
    this.xs[id] = x
    this.ys[id] = y
    this.boundary[id] = boundary ? 1 : 0
    return id
  }

  /** Moves a vertex. */
  move(id, x, y) {
    this.xs[id] = x
    this.ys[id] = y
  }

  /** Joins two vertices (TopologyError when either already has two neighbours). */
  connect(a, b) {
    if (a === b) return
    for (const [i, j] of [[a, b], [b, a]]) {
      if (this.a[i] < 0) this.a[i] = j
      else if (this.b[i] < 0) this.b[i] = j
      else throw new TopologyError('A vertex of a PolylineGraph has more than two neighbours')
    }
  }

  /**
   * Walks the polyline through `first` (an end, or any vertex of a cycle),
   * marking its vertices seen; their ids are in `order`. A cycle repeats its
   * first vertex at the end.
   * @returns {count, closed}
   */
  walk(first) {
    let prev = -1, current = first, count = 0, closed = false
    while (current >= 0 && !this.seen[current]) {
      this.seen[current] = 1
      this.order[count++] = current
      const next = this.a[current] === prev ? this.b[current] : this.a[current]
      prev = current
      current = next
    }
    if (current === first) {
      closed = true
      this.order[count++] = first
    }
    return {count, closed}
  }

  /** A first vertex for each polyline not yet walked: open ends first, then cycles. */
  *starts() {
    for (let i = 0; i < this.vertices; i++) if (this.b[i] < 0 && !this.seen[i] && this.a[i] >= 0) yield i
    for (let i = 0; i < this.vertices; i++) if (!this.seen[i] && this.a[i] >= 0) yield i
  }

  release() {
    for (const k of ['keyA', 'keyB', 'ids', 'xs', 'ys', 'a', 'b', 'boundary', 'seen', 'order']) this[k] = null
  }
}
