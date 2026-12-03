import {CapacityError} from './errors.js'

/**
 * A conforming quadtree over an integer grid (0…N per axis, N a power of
 * two; x wraps at N when `periodicX`), with an interval per node and seed
 * points. Each leaf is fanned into triangles from its centre through the
 * points of its sides, including the corners of finer neighbours and the
 * seeds on them, so the triangulation conforms across cells (and across the
 * seam when x wraps).
 *
 * The mesh holds no field. Its owner decides where to split (refine), sets
 * leaf intervals, and supplies values where a triangle needs them
 * (triangles). An interval is the range of values a subtree can take:
 * triangles(level) skips every subtree whose interval excludes `level`.
 *
 * Points are [x, y] on the grid, or seeds [x, y, value, id]: a seed's id is
 * negative, stable, and its vertex key.
 */
export class QuadtreeMesh {
  nodes = 1
  seedCount = 0
  nextSeedId = 0
  #edgeSeeds = new Map()
  #centerSeeds = new Map()

  /**
   * @param N, periodicX the grid
   * @param maxNodes node capacity (CapacityError beyond it)
   * @param initialNodes the capacity allocated at first (default maxNodes); doubled as needed up to maxNodes
   * @param maxSeeds seed capacity (addSeed returns null beyond it)
   */
  constructor({N, periodicX = false, maxNodes, initialNodes = maxNodes, maxSeeds}) {
    Object.assign(this, {N, periodicX, maxSeeds, maxNodes})
    this.stride = N + 1
    const n = Math.min(initialNodes, maxNodes)
    this.children = new Uint32Array(n)
    this.lo = new Float32Array(n)
    this.hi = new Float32Array(n)
  }

  get byteLength() {
    return this.children.byteLength + this.lo.byteLength + this.hi.byteLength
  }

  // --- Structure --------------------------------------------------------

  /** Splits a leaf into four: its first child's index (children are SW, SE, NW, NE). */
  split(node) {
    if (this.nodes + 4 > this.children.length) {
      if (this.nodes + 4 > this.maxNodes) throw new CapacityError('Quadtree budget exhausted; last published atlas remains usable')
      const n = Math.min(this.maxNodes, 2 * this.children.length)
      for (const k of ['children', 'lo', 'hi']) { const grown = new this[k].constructor(n); grown.set(this[k]); this[k] = grown }
    }
    const first = this.nodes
    this.children[node] = first
    this.nodes += 4
    return first
  }

  isLeaf(node) {
    return !this.children[node]
  }

  /**
   * Visits the nodes depth first, parents before children:
   * visit(node, x, y, size, depth) → whether to visit the node's children.
   */
  walk(visit) {
    const step = (node, x, y, size, depth) => {
      if (!visit(node, x, y, size, depth)) return
      const h = size / 2, c = this.children[node]
      if (!c) return
      step(c, x, y, h, depth + 1)
      step(c + 1, x + h, y, h, depth + 1)
      step(c + 2, x, y + h, h, depth + 1)
      step(c + 3, x + h, y + h, h, depth + 1)
    }
    step(0, 0, 0, this.N, 0)
  }

  /**
   * Refines the tree top down: cell(node, x, y, size, depth) → whether to
   * split the node if it is a leaf. The callback sets the node's interval
   * (setInterval) as if it were a leaf; an inner node's is then replaced by
   * the union of its children's.
   */
  refine(cell) {
    const visit = (node, x, y, size, depth) => {
      if (cell(node, x, y, size, depth) && !this.children[node]) this.split(node)
      const h = size / 2, c = this.children[node]
      if (!c) return
      visit(c, x, y, h, depth + 1)
      visit(c + 1, x + h, y, h, depth + 1)
      visit(c + 2, x, y + h, h, depth + 1)
      visit(c + 3, x + h, y + h, h, depth + 1)
      this.#merge(node, c)
    }
    visit(0, 0, 0, this.N, 0)
  }

  setInterval(node, lo, hi) {
    this.lo[node] = lo
    this.hi[node] = hi
  }

  /** Sets every leaf's interval, leaf(node, x, y, size) → [lo, hi], and the inner nodes' from them. */
  intervals(leaf) {
    const visit = (node, x, y, size) => {
      const h = size / 2, c = this.children[node]
      if (c) {
        visit(c, x, y, h)
        visit(c + 1, x + h, y, h)
        visit(c + 2, x, y + h, h)
        visit(c + 3, x + h, y + h, h)
        this.#merge(node, c)
        return
      }
      const [lo, hi] = leaf(node, x, y, size)
      this.lo[node] = lo
      this.hi[node] = hi
    }
    visit(0, 0, 0, this.N)
  }

  #merge(node, c) {
    this.lo[node] = Math.min(...this.lo.subarray(c, c + 4))
    this.hi[node] = Math.max(...this.hi.subarray(c, c + 4))
  }

  // --- Seeds ------------------------------------------------------------

  /** A seed at point [x, y, value], or null when the mesh holds maxSeeds. */
  addSeed(point) {
    if (this.seedsFull) return null
    this.seedCount++
    return [...point, -(2 ** 50) - this.nextSeedId++]
  }

  get seedsFull() {
    return this.seedCount >= this.maxSeeds
  }

  /** Whether a seed was looked for on grid segment p–q (setEdgeSeed). */
  edgeSearched(p, q) {
    return this.#edgeSeeds.has(this.#edgeKey(p, q))
  }

  /** Records the search on segment p–q: its seed, or null for none. */
  setEdgeSeed(p, q, seed) {
    this.#edgeSeeds.set(this.#edgeKey(p, q), seed)
  }

  /** Whether a seed was looked for in a leaf (setCenterSeed). */
  centerSearched(node) {
    return this.#centerSeeds.has(node)
  }

  /** Records the search in a leaf: its seed, which replaces the leaf's centre, or null for none. */
  setCenterSeed(node, seed) {
    this.#centerSeeds.set(node, seed)
  }

  /** A leaf's centre: its seed, or the grid point [x, y]. */
  center(node, x, y, size) {
    return this.#centerSeeds.get(node) ?? [x + size / 2, y + size / 2]
  }

  /** Forgets every seed and search. */
  clearSeeds() {
    this.#edgeSeeds.clear()
    this.#centerSeeds.clear()
    this.seedCount = 0
  }

  // --- Geometry ---------------------------------------------------------

  // Neighbor lookup requires no leaf maps or stored edge lists. Every leaf's
  // boundary is partitioned using both sides of the edge, including the seam.
  #leaf(x, y) {
    if (this.periodicX) x = ((x % this.N) + this.N) % this.N
    if (x < 0 || x >= this.N || y < 0 || y >= this.N) return null
    let node = 0, left = 0, bottom = 0, size = this.N
    while (this.children[node]) {
      size /= 2
      const ix = x >= left + size ? 1 : 0, iy = y >= bottom + size ? 1 : 0
      node = this.children[node] + ix + 2 * iy
      left += ix * size
      bottom += iy * size
    }
    return {node, x: left, y: bottom, size}
  }

  /**
   * A side's grid points of a cell (0 bottom, 1 right, 2 top, 3 left;
   * counter-clockwise): its corners and the corners of finer neighbours.
   */
  gridEdgePoints(x, y, size, side) {
    const out = [], vertical = side === 1 || side === 3, start = vertical ? y : x, end = start + size
    let pos = start
    while (pos < end) {
      const qx = vertical ? (side === 1 ? x + size + .25 : x - .25) : pos + .25
      const qy = vertical ? pos + .25 : (side === 2 ? y + size + .25 : y - .25)
      const other = this.#leaf(qx, qy), next = other ? Math.min(end, (vertical ? other.y : other.x) + other.size) : end
      const fixed = vertical ? (side === 1 ? x + size : x) : (side === 2 ? y + size : y)
      out.push(vertical ? [fixed, pos] : [pos, fixed])
      pos = next
    }
    const fixed = vertical ? (side === 1 ? x + size : x) : (side === 2 ? y + size : y)
    out.push(vertical ? [fixed, end] : [end, fixed])
    return side >= 2 ? out.reverse() : out
  }

  #edgeKey(p, q) {
    const a = this.vertexKey(p), b = this.vertexKey(q)
    return a < b ? `${a}:${b}` : `${b}:${a}`
  }

  /** A side's points of a cell (as gridEdgePoints), with the seeds on its segments. */
  edgePoints(x, y, size, side) {
    const base = this.gridEdgePoints(x, y, size, side), out = []
    for (let i = 0; i < base.length - 1; i++) {
      const p = base[i], q = base[i + 1]
      out.push(p)
      const seed = this.#edgeSeeds.get(this.#edgeKey(p, q))
      if (seed) {
        const v = seed.slice()
        if (this.periodicX) v[0] += Math.round((p[0] - v[0]) / this.N) * this.N
        out.push(v)
      }
    }
    out.push(base.at(-1))
    return out
  }

  /** A stable key of a point: its grid index, or a seed's id. */
  vertexKey(p) {
    if (p[3] !== undefined) return p[3]
    return p[1] * this.stride + (this.periodicX && p[0] === this.N ? 0 : p[0])
  }

  /**
   * Calls `triangle([centre, p, q], serial)` for each triangle of the leaves
   * whose intervals contain `level`, its points with values: seeds carry
   * theirs, value(x, y) gives the others'. `serial` counts from 0 in a fixed
   * order.
   */
  triangles(level, value, triangle) {
    let serial = 0
    const visit = (node, x, y, size) => {
      if (level < this.lo[node] || level > this.hi[node]) return
      const h = size / 2, child = this.children[node]
      if (child) {
        visit(child, x, y, h)
        visit(child + 1, x + h, y, h)
        visit(child + 2, x, y + h, h)
        visit(child + 3, x + h, y + h, h)
        return
      }
      const center = this.#centerSeeds.get(node) ?? [x + h, y + h, value(x + h, y + h)]
      for (let side = 0; side < 4; side++) {
        const edge = this.edgePoints(x, y, size, side)
        for (let j = 0; j < edge.length - 1; j++) {
          const p = edge[j], q = edge[j + 1]
          triangle([center, p.length >= 3 ? p : [...p, value(...p)], q.length >= 3 ? q : [...q, value(...q)]], serial++)
        }
      }
    }
    visit(0, 0, 0, this.N)
  }

  // --- State ------------------------------------------------------------

  /** The tree, intervals and seeds (transferable). */
  state() {
    return {
      nodes: this.nodes, children: this.children.slice(0, this.nodes), lo: this.lo.slice(0, this.nodes), hi: this.hi.slice(0, this.nodes),
      edgeSeeds: [...this.#edgeSeeds], centerSeeds: [...this.#centerSeeds], seedCount: this.seedCount, nextSeedId: this.nextSeedId,
    }
  }

  loadState(state) {
    this.nodes = state.nodes
    if (state.nodes > this.children.length) for (const k of ['children', 'lo', 'hi']) this[k] = new this[k].constructor(Math.min(this.maxNodes, Math.max(state.nodes, 2 * this.children.length)))
    this.children.fill(0)
    this.children.set(state.children)
    this.lo.set(state.lo)
    this.hi.set(state.hi)
    this.#edgeSeeds = new Map(state.edgeSeeds)
    this.#centerSeeds = new Map(state.centerSeeds)
    this.seedCount = state.seedCount
    this.nextSeedId = state.nextSeedId
  }

  release() {
    this.children = null
    this.lo = null
    this.hi = null
    this.#edgeSeeds.clear()
    this.#centerSeeds.clear()
  }
}
