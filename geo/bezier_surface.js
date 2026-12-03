import {QuadtreeMesh} from '../core/quadtree_mesh.js'
import {ContourVisibility} from './contour_visibility.js'

const finite = Number.isFinite

/**
 * PROTOTYPE: a scalar field over a plane as a continuous surface of cubic
 * triangular Bézier patches, read directly (values, bands) instead of
 * contoured, or contoured without further field evaluations.
 *
 * The triangles are those of a conforming QuadtreeMesh: each leaf fanned
 * from its centre through its corners and the corners of finer neighbours,
 * across the periodic seam too. Each vertex holds the field's value and
 * gradient. A triangle's patch is the cubic Bézier triangle whose edges are
 * the cubic Hermite curves between its vertices and whose centre control
 * point reproduces quadratics. An edge's curve depends only on its two
 * vertices, so neighbouring patches meet exactly: the surface is continuous
 * everywhere, with matching gradients at the vertices (across an edge the
 * gradient can turn slightly; a Clough–Tocher split would make it C¹).
 *
 * Refinement: top down, each leaf's own fan is checked against the field
 * (centroid and edge midpoints of each triangle) and split beyond
 * `tolerance`; then passes over the final conforming triangles split every
 * leaf with a failing triangle, until none fails. A cell smaller than
 * `minCellPixels` display pixels at the zoom of its values is not split
 * (nothing there is seen); nor beyond maxDepth. Where a vertex is undefined
 * (the field's domain ends), leaves are split down to boundaryDepth and the
 * patches touching it are undefined (at() → null).
 *
 * Coordinates are normalized to the extent ([0, 1]², x periodic when
 * periodicX). Grid coordinates are integers 0…N, N = 2^(maxDepth + 2), so
 * that every check point on an edge is a grid point (its field value cached
 * and shared).
 */
export class BezierSurface {
  /**
   * @param field an object with at(p) → number | null, extent, periodicX and
   *   visibility (ContourVisibility options; a DistortionField qualifies)
   * @param options.tolerance the largest error at the check points
   * @param options.minDepth, maxDepth (≤ 24), boundaryDepth the refinement bounds
   * @param options.minCellPixels the smallest cell refined, in display pixels at its values' zoom (0: no limit)
   * @param options.gradientStep the central-difference step (normalized)
   * @param options.highestZoom, maxNodes
   */
  constructor(field, {
    tolerance = .003, minDepth = 4, maxDepth = 24, boundaryDepth = 12, minCellPixels = 1, gradientStep = 1e-6,
    highestZoom = 20, maxNodes = 1 << 22, visibility = field.visibility, undefinedUnresolved = true,
  } = {}) {
    if (!(maxDepth >= minDepth && maxDepth <= 24)) throw Error('Invalid surface depth')
    this.extent = field.extent.slice()
    this.periodicX = !!field.periodicX
    this.tolerance = tolerance
    const N = this.N = 2 ** (maxDepth + 2), e = this.extent, stats = this.stats = {evaluations: 0, vertices: 0, passes: 0, depthLimited: 0, pixelLimited: 0, maxDepth: 0}
    const view = visibility && minCellPixels > 0 ? new ContourVisibility({extent: e, highestZoom, ...visibility}) : null
    const sample = (u, v) => {
      if (this.periodicX) u -= Math.floor(u)
      stats.evaluations++
      let value
      try { value = field.at([e[0] + u * (e[2] - e[0]), e[1] + v * (e[3] - e[1])]) } catch { value = null }
      return finite(value) ? value : NaN
    }
    const mesh = this.mesh = new QuadtreeMesh({N, periodicX: this.periodicX, maxNodes, maxSeeds: 0})
    const values = new Map(), vertices = this.#vertices
    const key = this.#key
    // The field at a grid point (cached).
    const value = (x, y) => {
      const k = key(x, y)
      let v = values.get(k)
      if (v === undefined) values.set(k, v = sample(x / N, y / N))
      return v
    }
    // Vertex data [value, d/dx, d/dy] (per grid unit): central differences,
    // one-sided where the field ends. The step follows the finest cell using
    // the vertex (an eighth of it, at most gradientStep): the field's noise
    // (~1e-11) divided by the step, times the cell, stays negligible, and the
    // truncation error stays below the patch's own near singular points.
    // A vertex first used by a coarse cell is differenced again for a finer one.
    const steps = new Map()
    const vertex = (x, y, size) => {
      const k = key(x, y), h = Math.min(gradientStep, size / N / 8)
      let d = vertices.get(k)
      if (d && !(steps.get(k) > 2 * h)) return d
      const f = value(x, y), u = x / N, v = y / N
      if (!finite(f)) d = [NaN, 0, 0]
      else {
        const derivative = (a, b) => finite(a) && finite(b) ? (a - b) / (2 * h) : finite(a) ? (a - f) / h : finite(b) ? (f - b) / h : 0
        d = [f, derivative(sample(u + h, v), sample(u - h, v)) / N, derivative(sample(u, v + h), sample(u, v - h)) / N]
      }
      if (!vertices.has(k)) stats.vertices++
      vertices.set(k, d)
      steps.set(k, h)
      return d
    }
    // The largest error of triangles P (grid points) against the field: at
    // each one's centroid and edge midpoints (grid points, shared). Infinity
    // where a check point is undefined.
    const centroids = new Map()
    const worst = (triangles, size) => {
      let worst = 0
      for (const P of triangles) {
        const c = BezierSurface.#controls(P, P.map(p => vertex(p[0], p[1], size)))
        for (const [l0, l1, l2] of [[0, .5, .5], [.5, 0, .5], [.5, .5, 0]]) {
          const error = Math.abs(BezierSurface.#evaluate(c, l0, l1, l2) - value(l0 * P[0][0] + l1 * P[1][0] + l2 * P[2][0], l0 * P[0][1] + l1 * P[1][1] + l2 * P[2][1]))
          worst = finite(error) ? Math.max(worst, error) : Infinity
        }
        const cx = (P[0][0] + P[1][0] + P[2][0]) / 3, cy = (P[0][1] + P[1][1] + P[2][1]) / 3, ck = `${cx},${cy}`
        let truth = centroids.get(ck)
        if (truth === undefined) centroids.set(ck, truth = sample(cx / N, cy / N))
        const error = Math.abs(BezierSurface.#evaluate(c, 1 / 3, 1 / 3, 1 / 3) - truth)
        worst = finite(error) ? Math.max(worst, error) : Infinity
        if (worst > tolerance) return worst
      }
      return worst
    }
    // Whether a leaf is split: below the minimum depth; down to the boundary
    // depth where its corners or centre are partly undefined; else where a
    // triangle fails and the leaf may still be split.
    const unresolved = this.#unresolved
    const decide = (node, x, y, size, depth, triangles) => {
      if (depth < minDepth) return true
      const points = [[x, y], [x + size, y], [x + size, y + size], [x, y + size], [x + size / 2, y + size / 2]]
      const data = points.map(p => vertex(p[0], p[1], size))
      if (data.some(d => !finite(d[0]))) return data.some(d => finite(d[0])) && depth < boundaryDepth
      if (triangles.some(P => P.some(p => !finite(vertex(p[0], p[1], size)[0])))) return depth < boundaryDepth
      if (worst(triangles, size) <= tolerance) return false
      if (depth >= maxDepth) { stats.depthLimited++; unresolved.add(node); return false }
      if (view) {
        const top = Math.max(...data.map(d => d[0]))
        const pixels = view.pixels([[x / N, y / N], [(x + size) / N, y / N], [(x + size) / N, (y + size) / N], [x / N, (y + size) / N]], top)
        if (pixels < minCellPixels) { stats.pixelLimited++; if (undefinedUnresolved) unresolved.add(node); return false }
      }
      return true
    }
    // Top down: each leaf's own fan.
    mesh.refine((node, x, y, size, depth) => {
      stats.maxDepth = Math.max(stats.maxDepth, depth)
      mesh.setInterval(node, 0, 0)
      const c = [x + size / 2, y + size / 2], corners = [[x, y], [x + size, y], [x + size, y + size], [x, y + size]]
      return decide(node, x, y, size, depth, corners.map((a, i) => [c, a, corners[(i + 1) % 4]]))
    })
    // The final conforming triangles, until every one passes. Limits are
    // counted on the last pass only.
    for (let split = true; split;) {
      split = false
      stats.passes++
      stats.depthLimited = stats.pixelLimited = 0
      unresolved.clear()
      mesh.refine((node, x, y, size, depth) => {
        stats.maxDepth = Math.max(stats.maxDepth, depth)
        mesh.setInterval(node, 0, 0)
        if (!mesh.isLeaf(node)) return false
        const go = decide(node, x, y, size, depth, this.#fan(x, y, size))
        split ||= go
        return go
      })
    }
    stats.nodes = mesh.nodes
    // Float32 vertex data and the tree's child indices.
    stats.byteLength = vertices.size * 3 * 4 + mesh.nodes * 4
  }

  #vertices = new Map()
  #unresolved = new Set()
  #leaves = new Map()

  #key = (x, y) => y * (this.N + 1) + (this.periodicX ? ((x % this.N) + this.N) % this.N : x)

  // A leaf's conforming triangles [centre, p, q] (grid points).
  #fan(x, y, size) {
    const c = [x + size / 2, y + size / 2], out = []
    for (let side = 0; side < 4; side++) {
      const edge = this.mesh.gridEdgePoints(x, y, size, side)
      for (let j = 0; j < edge.length - 1; j++) out.push([c, edge[j], edge[j + 1]])
    }
    return out
  }

  /** The cubic Bézier triangle's control points over P (grid units) from vertex data D ([value, d/dx, d/dy]). */
  static #controls(P, D) {
    const along = (i, j) => (D[i][1] * (P[j][0] - P[i][0]) + D[i][2] * (P[j][1] - P[i][1])) / 3
    const f0 = D[0][0], f1 = D[1][0], f2 = D[2][0]
    const b210 = f0 + along(0, 1), b201 = f0 + along(0, 2), b120 = f1 + along(1, 0)
    const b021 = f1 + along(1, 2), b102 = f2 + along(2, 0), b012 = f2 + along(2, 1)
    const E = (b210 + b201 + b120 + b021 + b102 + b012) / 6, b111 = E + (E - (f0 + f1 + f2) / 3) / 2
    return [f0, f1, f2, b210, b201, b120, b021, b102, b012, b111]
  }

  static #evaluate(c, l0, l1, l2) {
    return c[0] * l0 ** 3 + c[1] * l1 ** 3 + c[2] * l2 ** 3
      + 3 * (c[3] * l0 * l0 * l1 + c[4] * l0 * l0 * l2 + c[5] * l1 * l1 * l0 + c[6] * l1 * l1 * l2 + c[7] * l2 * l2 * l0 + c[8] * l2 * l2 * l1)
      + 6 * c[9] * l0 * l1 * l2
  }

  // A leaf's patches (cached): per triangle its points and control points, or null where undefined.
  #patches(node, x, y, size) {
    let patches = this.#leaves.get(node)
    if (patches) return patches
    patches = this.#fan(x, y, size).map(P => {
      const D = P.map(p => this.#vertices.get(this.#key(p[0], p[1])))
      return {P, c: !this.#unresolved.has(node) && D.every(d => d && finite(d[0])) ? BezierSurface.#controls(P, D) : null}
    })
    this.#leaves.set(node, patches)
    return patches
  }

  /** The surface's value at a normalized point, or null where it is undefined. */
  at(u, v) {
    const N = this.N, children = this.mesh.children
    if (this.periodicX) u -= Math.floor(u)
    if (!(u >= 0 && u <= 1 && v >= 0 && v <= 1)) return null
    const gx = Math.min(u * N, N * (1 - 1e-15)), gy = Math.min(v * N, N * (1 - 1e-15))
    let node = 0, x = 0, y = 0, size = N
    while (children[node]) {
      size /= 2
      const ix = gx >= x + size ? 1 : 0, iy = gy >= y + size ? 1 : 0
      node = children[node] + ix + 2 * iy
      x += ix * size
      y += iy * size
    }
    for (const {P, c} of this.#patches(node, x, y, size)) {
      const det = (P[1][0] - P[0][0]) * (P[2][1] - P[0][1]) - (P[2][0] - P[0][0]) * (P[1][1] - P[0][1])
      const l1 = ((gx - P[0][0]) * (P[2][1] - P[0][1]) - (P[2][0] - P[0][0]) * (gy - P[0][1])) / det
      const l2 = ((P[1][0] - P[0][0]) * (gy - P[0][1]) - (gx - P[0][0]) * (P[1][1] - P[0][1])) / det, l0 = 1 - l1 - l2
      if (l0 < -1e-12 || l1 < -1e-12 || l2 < -1e-12) continue
      return c ? BezierSurface.#evaluate(c, l0, l1, l2) : null
    }
    return null
  }
}
