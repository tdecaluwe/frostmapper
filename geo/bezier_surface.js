import {QuadtreeMesh} from '../core/quadtree_mesh.js'

const finite = Number.isFinite

/**
 * PROTOTYPE: a scalar field over a plane as a continuous surface of cubic
 * triangular Bézier patches, for reading values (and bands) directly instead
 * of contours.
 *
 * The triangles are those of a conforming QuadtreeMesh (each leaf fanned from
 * its centre through its corners and the corners of finer neighbours, across
 * the periodic seam too). Each vertex holds the field's value and gradient; a
 * triangle's patch is the cubic Bézier triangle whose edges are the cubic
 * Hermite curves between its vertices, and whose centre control point
 * reproduces quadratics. An edge's curve depends only on its two vertices, so
 * neighbouring patches meet exactly: the surface is continuous everywhere,
 * with matching gradients at the vertices.
 *
 * Leaves are split until each of their (centre-fanned) patches is within
 * `tolerance` of the field at check points (centroids and outer edge
 * midpoints), down to maxDepth; where a leaf's vertex is undefined, down to
 * boundaryDepth, and its patches touching it are undefined (at() → null).
 * Coordinates are normalized to the extent ([0, 1]², x periodic when
 * periodicX).
 */
export class BezierSurface {
  /**
   * @param field an object with at(p) → number | null, extent, periodicX (a DistortionField qualifies)
   * @param options.tolerance the largest error at the check points
   * @param options.minDepth, maxDepth, boundaryDepth the refinement bounds
   * @param options.gradientStep the central-difference step (normalized)
   * @param options.maxNodes the node capacity
   */
  constructor(field, {tolerance = .01, minDepth = 4, maxDepth = 18, boundaryDepth = 9, gradientStep = 1e-6, maxNodes = 1 << 21} = {}) {
    this.extent = field.extent.slice()
    this.periodicX = !!field.periodicX
    this.tolerance = tolerance
    const N = this.N = 2 ** (maxDepth + 1), e = this.extent
    this.stats = {evaluations: 0, vertices: 0, checks: 0, depthLimited: 0, maxDepth: 0}
    const sample = (u, v) => {
      if (this.periodicX) u -= Math.floor(u)
      this.stats.evaluations++
      let value
      try { value = field.at([e[0] + u * (e[2] - e[0]), e[1] + v * (e[3] - e[1])]) } catch { value = null }
      return finite(value) ? value : NaN
    }
    this.mesh = new QuadtreeMesh({N, periodicX: this.periodicX, maxNodes, maxSeeds: 0})
    // Values at grid points (checks reuse them), and vertex data [value,
    // d/dx, d/dy] (per grid unit) at the mesh's vertices.
    const values = new Map(), vertices = this.vertices = new Map()
    const key = (x, y) => y * (N + 1) + (this.periodicX ? ((x % N) + N) % N : x)
    const value = (x, y) => {
      const k = key(x, y)
      let v = values.get(k)
      if (v === undefined) values.set(k, v = sample(x / N, y / N))
      return v
    }
    const h = gradientStep
    const vertex = (x, y) => {
      const k = key(x, y)
      let d = vertices.get(k)
      if (d) return d
      const f = value(x, y), u = x / N, v = y / N
      if (!finite(f)) d = [NaN, 0, 0]
      else {
        // Central differences, one-sided where the field ends.
        const derivative = (a, b, step) => finite(a) && finite(b) ? (a - b) / (2 * step) : finite(a) ? (a - f) / step : finite(b) ? (f - b) / step : 0
        d = [f, derivative(sample(u + h, v), sample(u - h, v), h) / N, derivative(sample(u, v + h), sample(u, v - h), h) / N]
      }
      vertices.set(k, d)
      this.stats.vertices++
      return d
    }
    this.mesh.refine((node, x, y, size, depth) => {
      this.stats.maxDepth = Math.max(this.stats.maxDepth, depth)
      const s = size / 2, corners = [[x, y], [x + size, y], [x + size, y + size], [x, y + size]], center = [x + s, y + s]
      const data = [...corners, center].map(p => vertex(...p))
      this.mesh.setInterval(node, 0, 0)
      if (depth < minDepth) return true
      if (data.some(d => !finite(d[0]))) {
        const split = depth < boundaryDepth && data.some(d => finite(d[0]))
        return split
      }
      // The leaf's own fan: centre and each side; checked at the triangle's
      // centroid and its outer edge's midpoint.
      let worst = 0
      for (let i = 0; i < 4 && worst <= tolerance; i++) {
        const a = corners[i], b = corners[(i + 1) % 4], P = [center, a, b], D = [data[4], data[i], data[(i + 1) % 4]]
        for (const [l0, l1, l2] of [[1 / 3, 1 / 3, 1 / 3], [0, .5, .5]]) {
          const px = l0 * P[0][0] + l1 * P[1][0] + l2 * P[2][0], py = l0 * P[0][1] + l1 * P[1][1] + l2 * P[2][1]
          const truth = Number.isInteger(px) && Number.isInteger(py) ? value(px, py) : sample(px / N, py / N)
          this.stats.checks++
          const error = Math.abs(BezierSurface.patch(P, D, l0, l1, l2) - truth)
          worst = finite(error) ? Math.max(worst, error) : Infinity
        }
      }
      if (worst <= tolerance) return false
      if (depth >= maxDepth) { this.stats.depthLimited++; return false }
      return true
    })
    this.stats.nodes = this.mesh.nodes
    this.stats.byteLength = vertices.size * 3 * 4 + this.mesh.nodes * 4
    this.#field = sample
  }

  #field

  /**
   * The cubic Bézier triangle over points P (grid units) with vertex data D
   * ([value, d/dx, d/dy]), at barycentric coordinates (l0, l1, l2).
   */
  static patch(P, D, l0, l1, l2) {
    const along = (i, j) => (D[i][1] * (P[j][0] - P[i][0]) + D[i][2] * (P[j][1] - P[i][1])) / 3
    const f0 = D[0][0], f1 = D[1][0], f2 = D[2][0]
    const b210 = f0 + along(0, 1), b201 = f0 + along(0, 2), b120 = f1 + along(1, 0)
    const b021 = f1 + along(1, 2), b102 = f2 + along(2, 0), b012 = f2 + along(2, 1)
    const E = (b210 + b201 + b120 + b021 + b102 + b012) / 6, b111 = E + (E - (f0 + f1 + f2) / 3) / 2
    return f0 * l0 ** 3 + f1 * l1 ** 3 + f2 * l2 ** 3
      + 3 * (b210 * l0 * l0 * l1 + b201 * l0 * l0 * l2 + b120 * l1 * l1 * l0 + b021 * l1 * l1 * l2 + b102 * l2 * l2 * l0 + b012 * l2 * l2 * l1)
      + 6 * b111 * l0 * l1 * l2
  }

  /** The surface's value at a normalized point, or null where it is undefined. */
  at(u, v) {
    const N = this.N, mesh = this.mesh
    if (this.periodicX) u -= Math.floor(u)
    if (!(u >= 0 && u <= 1 && v >= 0 && v <= 1)) return null
    const gx = Math.min(u * N, N * (1 - 1e-15)), gy = Math.min(v * N, N * (1 - 1e-15))
    let node = 0, x = 0, y = 0, size = N
    while (mesh.children[node]) {
      size /= 2
      const ix = gx >= x + size ? 1 : 0, iy = gy >= y + size ? 1 : 0
      node = mesh.children[node] + ix + 2 * iy
      x += ix * size
      y += iy * size
    }
    const c = [x + size / 2, y + size / 2], key = (px, py) => py * (N + 1) + (this.periodicX ? ((px % N) + N) % N : px)
    const data = p => this.vertices.get(key(p[0], p[1]))
    for (let side = 0; side < 4; side++) {
      const edge = mesh.gridEdgePoints(x, y, size, side)
      for (let j = 0; j < edge.length - 1; j++) {
        const P = [c, edge[j], edge[j + 1]]
        const det = (P[1][0] - P[0][0]) * (P[2][1] - P[0][1]) - (P[2][0] - P[0][0]) * (P[1][1] - P[0][1])
        const l1 = ((gx - P[0][0]) * (P[2][1] - P[0][1]) - (P[2][0] - P[0][0]) * (gy - P[0][1])) / det
        const l2 = ((P[1][0] - P[0][0]) * (gy - P[0][1]) - (gx - P[0][0]) * (P[1][1] - P[0][1])) / det, l0 = 1 - l1 - l2
        if (l0 < -1e-12 || l1 < -1e-12 || l2 < -1e-12) continue
        const D = P.map(data)
        if (D.some(d => !d || !finite(d[0]))) return null
        return BezierSurface.patch(P, D, l0, l1, l2)
      }
    }
    return null
  }
}
