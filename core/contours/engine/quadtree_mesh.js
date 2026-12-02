import {ContourBudgetError} from '../../errors.js'

const finite = Number.isFinite
const GOLDEN = .6180339887498949

/**
 * The contour engine's conforming quadtree over the field's grid (0…N per
 * axis, N a power of two): the cells refined where the field bends or the
 * domain ends, the value bounds of each subtree, and extremum seeds (points
 * inserted on cell edges and at cell centres so small closed contours are
 * found). Each leaf is fanned into triangles from its centre through the
 * points of its edges, including the corners of finer neighbours, so the
 * triangulation conforms across cells (and across the seam when x wraps).
 *
 * The mesh is refined pass by pass; state() and loadState() move it to
 * another engine, which samples the field itself (a pure function).
 */
export class QuadtreeMesh {
  nodes = 1
  seedCount = 0
  nextSeedId = 0
  edgeSeeds = new Map()
  centerSeeds = new Map()

  /**
   * @param sampler the engine's FieldSampler
   * @param N, periodicX the grid
   * @param maxNodes node budget (ContourBudgetError when exceeded)
   * @param maxExtremumSeeds seed budget (seeds beyond it are counted, not created)
   * @param ladder {steps, minStep, maxStep, tolerance}: the engine's levels
   * @param extrema whether passes search extrema unless they say otherwise
   * @param visibility the engine's ContourVisibility (enabled, discoverySafety)
   * @param visible (points, level, safety) → whether a patch is visible, charged to the engine
   * @param stats the engine's statistics
   */
  constructor({sampler, N, periodicX, maxNodes, maxExtremumSeeds, ladder, extrema, visibility, visible, stats}) {
    Object.assign(this, {sampler, N, periodicX, maxExtremumSeeds, ladder, extrema, visibility, visible, stats})
    this.stride = N + 1
    this.children = new Uint32Array(maxNodes)
    this.lo = new Float32Array(maxNodes)
    this.hi = new Float32Array(maxNodes)
  }

  get byteLength() {
    return this.children.byteLength + this.lo.byteLength + this.hi.byteLength
  }

  // --- Refinement -------------------------------------------------------

  split(node) {
    if (this.nodes + 4 > this.children.length) throw new ContourBudgetError('Quadtree budget exhausted; last published atlas remains usable')
    const first = this.nodes
    this.children[node] = first
    this.nodes += 4
    return first
  }

  /** Refines the mesh for a pass (an entry of the engine's schedule). */
  refine(pass) {
    const {steps, tolerance: baseTolerance} = this.ladder, sampler = this.sampler
    const tolerance = pass.meshTolerance ?? (pass.tolerance ?? baseTolerance * (pass.toleranceMultiplier ?? 1)) / steps
    let depthLimited = 0
    const visit = (node, x, y, size, depth) => {
      const h = size / 2
      const coords = [[x, y], [x + size, y], [x + size, y + size], [x, y + size], [x + h, y], [x + size, y + h], [x + h, y + size], [x, y + h], [x + h, y + h]]
      const v = coords.map(p => sampler.value(...p)), valid = v.filter(finite), mixed = valid.length > 0 && valid.length < 9
      let error = 0
      if (valid.length === 9) {
        const deviations = [v[4] - (v[0] + v[1]) / 2, v[5] - (v[1] + v[2]) / 2, v[6] - (v[2] + v[3]) / 2, v[7] - (v[3] + v[0]) / 2, v[8] - (v[0] + v[1] + v[2] + v[3]) / 4]
        error = Math.max(...deviations.map(Math.abs))
      }
      // Below the visibility threshold, stop discovering features contained
      // inside this cell. Existing crossing contours are still extracted/fitted.
      const visible = depth < pass.minimumDepth || !valid.length || !this.visibility.enabled
        || this.visible(coords.map(p => [p[0] / this.N, p[1] / this.N]), Math.max(...valid) + tolerance, this.visibility.discoverySafety)
      if (!visible) this.stats.visibilityLimitedCells++
      const shouldSplit = depth < pass.minimumDepth || (visible && ((mixed && (depth < pass.boundaryDepth || Math.max(...valid) - Math.min(...valid) > .25 / steps)) || error > tolerance))
      if (shouldSplit && depth >= pass.maxDepth) depthLimited++
      if (shouldSplit && depth < pass.maxDepth && !this.children[node]) this.split(node)
      const child = this.children[node]
      if (child) {
        visit(child, x, y, h, depth + 1)
        visit(child + 1, x + h, y, h, depth + 1)
        visit(child + 2, x, y + h, h, depth + 1)
        visit(child + 3, x + h, y + h, h, depth + 1)
        this.lo[node] = Math.min(...this.lo.subarray(child, child + 4))
        this.hi[node] = Math.max(...this.hi.subarray(child, child + 4))
      } else {
        this.lo[node] = mixed ? -Infinity : valid.length ? Math.min(...valid) - tolerance : Infinity
        this.hi[node] = mixed ? Infinity : valid.length ? Math.max(...valid) + tolerance : -Infinity
      }
    }
    visit(0, 0, 0, this.N, 0)
    if (pass.extrema ?? this.extrema) this.#findExtrema(pass)
    else {
      this.edgeSeeds.clear()
      this.centerSeeds.clear()
      this.seedCount = 0
      this.stats.extremumSeeds = 0
    }
    // Neighbor subdivision can expose an edge extremum outside a coarse
    // leaf's stencil range. Bounds must include the conforming boundary.
    const bounds = (node, x, y, size) => {
      const h = size / 2, c = this.children[node]
      if (c) {
        bounds(c, x, y, h)
        bounds(c + 1, x + h, y, h)
        bounds(c + 2, x, y + h, h)
        bounds(c + 3, x + h, y + h, h)
        this.lo[node] = Math.min(...this.lo.subarray(c, c + 4))
        this.hi[node] = Math.max(...this.hi.subarray(c, c + 4))
        return
      }
      const values = [this.centerSeeds.get(node)?.[2] ?? sampler.value(x + h, y + h)]
      for (let side = 0; side < 4; side++) for (const p of this.edgePoints(x, y, size, side)) values.push(p[2] ?? sampler.value(...p))
      const valid = values.filter(finite), mixed = valid.length && valid.length < values.length
      this.lo[node] = mixed ? -Infinity : valid.length ? Math.min(...valid) - tolerance : Infinity
      this.hi[node] = mixed ? Infinity : valid.length ? Math.max(...valid) + tolerance : -Infinity
    }
    bounds(0, 0, 0, this.N)
    this.stats.nodes = this.nodes
    this.stats.depthLimited = depthLimited
  }

  // Optimize only flagged deep cells and stencil-bracketed interior extrema.
  // Edge extrema are shared by BOTH cells, preserving mesh conformity.
  // Searches are kept across passes (null: searched, none found). A seed's
  // id is stable, so cached boundary cuts keyed by it stay valid.
  #findExtrema(pass) {
    const {steps, minStep, maxStep} = this.ladder, sampler = this.sampler, N = this.N
    const create = point => {
      if (this.seedCount >= this.maxExtremumSeeds) {
        this.stats.omittedExtremumSeeds = (this.stats.omittedExtremumSeeds || 0) + 1
        return null
      }
      this.seedCount++
      return [...point, -(2 ** 50) - this.nextSeedId++]
    }
    const golden = (p, q, sign) => {
      const f = t => sampler.direct((p[0] + t * (q[0] - p[0])) / N, (p[1] + t * (q[1] - p[1])) / N)
      let a = 0, b = 1, c = b - (b - a) * GOLDEN, d = a + (b - a) * GOLDEN, fc = f(c), fd = f(d)
      for (let i = 0; i < 24; i++) {
        if ((sign === 1 && Math.min(fc, fd) < minStep / steps - .001 / steps) || (sign === -1 && Math.max(fc, fd) > maxStep / steps + .001 / steps)) {
          this.stats.scaleStoppedSearches++
          break
        }
        if (sign === 1 && this.visibility.enabled && i % 4 === 0 && finite(fc) && finite(fd)) {
          const region = []
          for (let j = 0; j <= 4; j++) {
            const t = a + (b - a) * j / 4
            region.push([(p[0] + t * (q[0] - p[0])) / N, (p[1] + t * (q[1] - p[1])) / N])
          }
          if (!this.visible(region, Math.min(fc, fd), this.visibility.discoverySafety)) {
            this.stats.visibilityStoppedSearches++
            break
          }
        }
        if (sign * fc < sign * fd) { b = d; d = c; fd = fc; c = b - (b - a) * GOLDEN; fc = f(c) }
        else { a = c; c = d; fc = fd; d = a + (b - a) * GOLDEN; fd = f(d) }
      }
      const t = sign * fc < sign * fd ? c : d, value = sign * fc < sign * fd ? fc : fd
      return [p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1]), value]
    }
    const visit = (node, x, y, size, depth) => {
      if (this.seedCount >= this.maxExtremumSeeds) {
        this.stats.omittedExtremumSeeds = (this.stats.omittedExtremumSeeds || 0) + 1
        return
      }
      const h = size / 2, c = this.children[node]
      if (c) {
        visit(c, x, y, h, depth + 1)
        visit(c + 1, x + h, y, h, depth + 1)
        visit(c + 2, x, y + h, h, depth + 1)
        visit(c + 3, x + h, y + h, h, depth + 1)
        return
      }
      if (this.visibility.enabled) {
        const values = [sampler.value(x, y), sampler.value(x + size, y), sampler.value(x, y + size), sampler.value(x + size, y + size), sampler.value(x + h, y + h)].filter(finite)
        if (values.length && !this.visible([[x / N, y / N], [(x + size) / N, y / N], [(x + size) / N, (y + size) / N], [x / N, (y + size) / N]], Math.max(...values) + .25 / steps, this.visibility.discoverySafety)) {
          this.stats.visibilitySkippedExtrema++
          return
        }
      }
      if (depth >= pass.maxDepth - 1) {
        for (let side = 0; side < 4; side++) {
          const edge = this.#baseEdgePoints(x, y, size, side)
          for (let i = 0; i < edge.length - 1; i++) {
            if (this.seedCount >= this.maxExtremumSeeds) return
            const p = edge[i], q = edge[i + 1], key = this.#edgeSeedKey(p, q)
            if (this.edgeSeeds.has(key)) continue
            this.edgeSeeds.set(key, null)
            const pv = sampler.value(...p), qv = sampler.value(...q)
            if (!finite(pv) || !finite(qv)) continue
            for (const sign of [1, -1]) {
              const seed = golden(p, q, sign), bound = sign === 1 ? Math.min(pv, qv) : Math.max(pv, qv)
              if (finite(seed[2]) && sign * (bound - seed[2]) > .002 / steps) {
                const created = create(seed)
                if (created) this.edgeSeeds.set(key, created)
                break
              }
            }
          }
        }
      }
      if (this.centerSeeds.has(node)) return
      this.centerSeeds.set(node, null)
      const v = sampler.value(x + h, y + h), corners = [sampler.value(x, y), sampler.value(x + size, y), sampler.value(x, y + size), sampler.value(x + size, y + size)]
      if (!finite(v) || !corners.every(finite)) return
      const sign = v < Math.min(...corners) ? 1 : v > Math.max(...corners) ? -1 : 0
      if (!sign) return
      let best = [x + h, y + h, v], step = h / 2
      for (let i = 0; i < 80 && step > size * 1e-5; i++) {
        if ((sign === 1 && best[2] < minStep / steps - .001 / steps) || (sign === -1 && best[2] > maxStep / steps + .001 / steps)) {
          this.stats.scaleStoppedSearches++
          break
        }
        if (sign === 1 && this.visibility.enabled && i % 4 === 0) {
          const r = step * 2, region = [[-r, -r], [r, -r], [r, r], [-r, r]].map(([dx, dy]) => [(best[0] + dx) / N, (best[1] + dy) / N])
          if (!this.visible(region, best[2], this.visibility.discoverySafety)) {
            this.stats.visibilityStoppedSearches++
            break
          }
        }
        let improved = false
        for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [-1, 1], [1, -1], [1, 1]]) {
          const px = best[0] + dx * step, py = best[1] + dy * step
          if (px <= x || px >= x + size || py <= y || py >= y + size) continue
          const value = sampler.direct(px / N, py / N)
          if (finite(value) && sign * (value - best[2]) < 0) { best = [px, py, value]; improved = true }
        }
        if (!improved) step /= 2
      }
      if (sign * (v - best[2]) > .002 / steps) {
        const created = create(best)
        if (created) this.centerSeeds.set(node, created)
      }
    }
    visit(0, 0, 0, N, 0)
    this.stats.extremumSeeds = this.seedCount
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

  #baseEdgePoints(x, y, size, side) {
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

  #edgeSeedKey(p, q) {
    const a = this.vertexKey(p), b = this.vertexKey(q)
    return a < b ? `${a}:${b}` : `${b}:${a}`
  }

  /** A side's points of a cell (0 bottom, 1 right, 2 top, 3 left; counter-clockwise), with edge seeds. */
  edgePoints(x, y, size, side) {
    const base = this.#baseEdgePoints(x, y, size, side), out = []
    for (let i = 0; i < base.length - 1; i++) {
      const p = base[i], q = base[i + 1]
      out.push(p)
      const seed = this.edgeSeeds.get(this.#edgeSeedKey(p, q))
      if (seed) {
        const v = seed.slice()
        if (this.periodicX) v[0] += Math.round((p[0] - v[0]) / this.N) * this.N
        out.push(v)
      }
    }
    out.push(base.at(-1))
    return out
  }

  /** A stable key of a mesh point: its grid index, or a seed's id. */
  vertexKey(p) {
    if (p[3] !== undefined) return p[3]
    return p[1] * this.stride + (this.periodicX && p[0] === this.N ? 0 : p[0])
  }

  /**
   * Calls `triangle(points, serial)` for each triangle of the leaves whose
   * bounds contain `level`: [centre, p, q] with values, `serial` counting
   * from 0 in a fixed order.
   */
  triangles(level, triangle) {
    const sampler = this.sampler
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
      const center = this.centerSeeds.get(node) ?? [x + h, y + h, sampler.value(x + h, y + h)]
      for (let side = 0; side < 4; side++) {
        const edge = this.edgePoints(x, y, size, side)
        for (let j = 0; j < edge.length - 1; j++) {
          const p = edge[j], q = edge[j + 1]
          triangle([center, p.length >= 3 ? p : [...p, sampler.value(...p)], q.length >= 3 ? q : [...q, sampler.value(...q)]], serial++)
        }
      }
    }
    visit(0, 0, 0, this.N)
  }

  // --- State ------------------------------------------------------------

  /** The refined mesh and extremum seeds (transferable). Field values are not included. */
  state() {
    return {
      nodes: this.nodes, children: this.children.slice(0, this.nodes), lo: this.lo.slice(0, this.nodes), hi: this.hi.slice(0, this.nodes),
      edgeSeeds: [...this.edgeSeeds], centerSeeds: [...this.centerSeeds], seedCount: this.seedCount, nextSeedId: this.nextSeedId,
    }
  }

  loadState(state) {
    this.nodes = state.nodes
    this.children.fill(0)
    this.children.set(state.children)
    this.lo.set(state.lo)
    this.hi.set(state.hi)
    this.edgeSeeds = new Map(state.edgeSeeds)
    this.centerSeeds = new Map(state.centerSeeds)
    this.seedCount = state.seedCount
    this.nextSeedId = state.nextSeedId
  }

  release() {
    this.children = null
    this.lo = null
    this.hi = null
    this.edgeSeeds.clear()
    this.centerSeeds.clear()
  }
}
