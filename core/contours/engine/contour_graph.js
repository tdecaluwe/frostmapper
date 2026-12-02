import {PairHash} from '../../structs/pair_hash.js'
import {ContourBudgetError, ContourTopologyError} from '../../errors.js'

const finite = Number.isFinite

/**
 * One level's contour graph over the mesh triangles: a vertex where the
 * level crosses a mesh edge (found once per edge and level, keyed by the
 * edge's two mesh points, so neighbouring triangles share it), and an edge
 * across each triangle the level passes through. Every vertex has at most
 * two neighbours (`a`, `b`); paths are walked from them.
 *
 * Coordinates are normalized ([0, 1]²). Where the field is undefined, mesh
 * edges are cut at the domain boundary (once, for every level and pass).
 * With visibility enabled, roots are only bracketed until a component is
 * known to be visible (refineRoot), so invisible ones cost no solves.
 */
export class ContourGraph {
  vertices = 0
  cuts = new Map()
  anchors = new Map()
  /** Root solve iterations (the pass's). */
  rootIterations = 56

  /**
   * @param sampler the engine's FieldSampler
   * @param mesh the engine's QuadtreeMesh (vertex keys)
   * @param N, periodicX, steps the grid and ladder
   * @param maxVertices vertex budget per level (ContourBudgetError)
   * @param bracketed whether roots are refined lazily (visibility enabled)
   */
  constructor({sampler, mesh, N, periodicX, steps, maxVertices, bracketed}) {
    Object.assign(this, {sampler, mesh, N, periodicX, steps})
    this.capacity = maxVertices
    this.tableSize = 2 ** Math.ceil(Math.log2(maxVertices * 2))
    this.keyA = new Float64Array(this.tableSize)
    this.keyB = new Float64Array(this.tableSize)
    this.ids = new Uint32Array(this.tableSize)
    this.xs = new Float64Array(maxVertices)
    this.ys = new Float64Array(maxVertices)
    this.a = new Int32Array(maxVertices)
    this.b = new Int32Array(maxVertices)
    this.boundary = new Uint8Array(maxVertices)
    this.seen = new Uint8Array(maxVertices)
    this.order = new Uint32Array(maxVertices + 1)
    this.rootBrackets = bracketed ? new Float64Array(maxVertices * 6) : null
    this.rootRefined = bracketed ? new Uint8Array(maxVertices) : null
  }

  get byteLength() {
    return ['keyA', 'keyB', 'ids', 'xs', 'ys', 'a', 'b', 'boundary', 'seen', 'order'].reduce((n, k) => n + this[k].byteLength, 0)
  }

  get bracketByteLength() {
    return (this.rootBrackets?.byteLength || 0) + (this.rootRefined?.byteLength || 0)
  }

  /** Empties the graph for a new level. */
  reset() {
    this.vertices = 0
    this.anchors.clear()
    this.ids.fill(0)
    this.a.fill(-1)
    this.b.fill(-1)
    this.seen.fill(0)
  }

  #vertex(ka, kb, x, y, boundary = false) {
    if (ka > kb) [ka, kb] = [kb, ka]
    let slot = PairHash.of(ka, kb) & (this.tableSize - 1)
    while (this.ids[slot]) {
      if (this.keyA[slot] === ka && this.keyB[slot] === kb) return this.ids[slot] - 1
      slot = (slot + 1) & (this.tableSize - 1)
    }
    const id = this.vertices++
    if (id >= this.capacity) throw new ContourBudgetError('Single contour level exceeds graph budget; increase maxVertices or reduce the ladder range')
    this.keyA[slot] = ka
    this.keyB[slot] = kb
    this.ids[slot] = id + 1
    this.xs[id] = this.periodicX ? ((x % 1) + 1) % 1 : x
    this.ys[id] = y
    this.boundary[id] = boundary ? 1 : 0
    return id
  }

  #connect(a, b) {
    if (a === b) return
    for (const [i, j] of [[a, b], [b, a]]) {
      if (this.a[i] < 0) this.a[i] = j
      else if (this.b[i] < 0) this.b[i] = j
      else throw new ContourTopologyError('Non-manifold contour graph')
    }
  }

  // Canonical edge root: identical brackets and evaluation order on both
  // sides. A guarded secant prevents Newton jumping to another component.
  #root(p, q, level, boundary = false, customKeys = null) {
    let ka = customKeys?.[0] ?? this.mesh.vertexKey(p), kb = customKeys?.[1] ?? this.mesh.vertexKey(q)
    if (ka > kb) { [p, q] = [q, p]; [ka, kb] = [kb, ka] }
    const ax = p[0] / this.N, ay = p[1] / this.N, bx = q[0] / this.N, by = q[1] / this.N, av = p[2], bv = q[2]
    if (!finite(av) || !finite(bv) || (av >= level) === (bv >= level)) return -1
    // Root lookup first; expensive edge solves happen only once per level.
    let slot = PairHash.of(ka, kb) & (this.tableSize - 1)
    while (this.ids[slot]) {
      if (this.keyA[slot] === ka && this.keyB[slot] === kb) return this.ids[slot] - 1
      slot = (slot + 1) & (this.tableSize - 1)
    }
    const t = (level - av) / (bv - av)
    let x = ax + t * (bx - ax), y = ay + t * (by - ay)
    if (!this.rootBrackets) [x, y] = this.#solveRoot(ax, ay, bx, by, av, bv, level)
    const id = this.#vertex(ka, kb, x, y, boundary)
    if (this.rootBrackets) {
      this.rootBrackets.set([ax, ay, bx, by, av, bv], id * 6)
      this.rootRefined[id] = 0
    }
    return id
  }

  #solveRoot(ax, ay, bx, by, av, bv, level) {
    // Illinois regula falsi: superlinear on smooth fields, always bracketed.
    let ga = av - level, gb = bv - level, side = 0, t = ga / (ga - gb), x = ax + t * (bx - ax), y = ay + t * (by - ay)
    for (let i = 0; i < this.rootIterations; i++) {
      const g = this.sampler.direct(x, y) - level
      if (!finite(g) || Math.abs(g) < .001 / this.steps) break
      if ((g >= 0) === (ga >= 0)) { ax = x; ay = y; ga = g; if (side === 1) gb /= 2; side = 1 }
      else { bx = x; by = y; gb = g; if (side === -1) ga /= 2; side = -1 }
      if (Math.abs(bx - ax) + Math.abs(by - ay) < 1e-15) break
      t = Math.max(.001, Math.min(.999, ga / (ga - gb)))
      x = ax + t * (bx - ax)
      y = ay + t * (by - ay)
    }
    return [x, y]
  }

  /** Solves a bracketed vertex's root (once). */
  refineRoot(id, level) {
    if (!this.rootBrackets || this.rootRefined[id]) return
    const i = id * 6, b = this.rootBrackets, [x, y] = this.#solveRoot(b[i], b[i + 1], b[i + 2], b[i + 3], b[i + 4], b[i + 5], level)
    this.xs[id] = this.periodicX ? ((x % 1) + 1) % 1 : x
    this.ys[id] = y
    this.rootRefined[id] = 1
  }

  // Bisect from an invalid boundary endpoint toward its triangle's valid
  // vertex: the endpoint lands on the valid side of the domain boundary.
  /** Pulls a boundary vertex back inside the field's domain. */
  snapInside(id) {
    const anchor = this.anchors.get(id)
    if (!anchor) return
    let x = this.xs[id], y = this.ys[id]
    if (finite(this.sampler.direct(x, y))) return
    let ax = anchor[0], ay = anchor[1]
    if (this.periodicX) ax += Math.round(x - ax)
    for (let i = 0; i < 40; i++) {
      const mx = (ax + x) / 2, my = (ay + y) / 2
      if (finite(this.sampler.direct(mx, my))) { ax = mx; ay = my } else { x = mx; y = my }
    }
    this.xs[id] = this.periodicX ? ((ax % 1) + 1) % 1 : ax
    this.ys[id] = ay
  }

  #clip(valid, invalid) {
    let a = valid.slice(), b = invalid.slice()
    for (let i = 0; i < 32; i++) {
      const x = (a[0] + b[0]) / 2, y = (a[1] + b[1]) / 2, v = this.sampler.direct(x / this.N, y / this.N)
      if (finite(v)) a = [x, y, v]
      else b = [x, y, NaN]
    }
    return a
  }

  /** Adds a mesh triangle's crossings of `level` ([x, y, value] grid points). */
  triangle(points, level, serial) {
    const crossings = [], boundaryPoints = []
    for (let i = 0; i < 3; i++) {
      const p = points[i], q = points[(i + 1) % 3]
      if (!finite(p[2]) && !finite(q[2])) continue
      if (finite(p[2]) !== finite(q[2])) {
        // The key stays that of the original mesh edge after boundary clipping.
        // The domain boundary does not depend on the level: cut each mesh edge
        // once and reuse it for every level and pass.
        const keys = [this.mesh.vertexKey(p), this.mesh.vertexKey(q)], pValid = finite(p[2])
        const cutKey = keys[0] < keys[1] ? `${keys[0]}:${keys[1]}` : `${keys[1]}:${keys[0]}`
        let cut = this.cuts.get(cutKey)
        if (!cut) {
          cut = this.#clip(pValid ? p : q, pValid ? q : p)
          this.cuts.set(cutKey, cut)
        }
        boundaryPoints.push(cut)
        const id = this.#root(pValid ? p : cut, pValid ? cut : q, level, false, keys)
        if (id >= 0) crossings.push(id)
      } else {
        const id = this.#root(p, q, level)
        if (id >= 0) crossings.push(id)
      }
    }
    if (boundaryPoints.length === 2) {
      const id = this.#root(boundaryPoints[0], boundaryPoints[1], level, true, [-serial - 1, -serial - 1])
      // The chord between two boundary cuts can leave a curved domain: keep a
      // valid vertex of this triangle to pull the endpoint back inside.
      if (id >= 0) {
        crossings.push(id)
        const anchor = points.find(p => finite(p[2]))
        this.anchors.set(id, [anchor[0] / this.N, anchor[1] / this.N])
      }
    }
    if (crossings.length === 2) this.#connect(...crossings)
    else if (crossings.length === 4) {
      this.#connect(crossings[0], crossings[1])
      this.#connect(crossings[2], crossings[3])
    } else if (crossings.length !== 0) throw new ContourTopologyError(`Unresolved boundary topology: ${crossings.length}`)
  }

  /**
   * Walks the path through `first` (an end, or any vertex of a loop),
   * marking its vertices seen; their ids are in `order`. A loop repeats its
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

  /** Path starts in walking order: open ends first, then loops. */
  *starts() {
    for (let i = 0; i < this.vertices; i++) if (this.b[i] < 0 && !this.seen[i] && this.a[i] >= 0) yield i
    for (let i = 0; i < this.vertices; i++) if (!this.seen[i] && this.a[i] >= 0) yield i
  }

  release() {
    for (const k of ['keyA', 'keyB', 'ids', 'xs', 'ys', 'a', 'b', 'boundary', 'seen', 'order', 'rootBrackets', 'rootRefined']) this[k] = null
    this.cuts.clear()
    this.anchors.clear()
  }
}
