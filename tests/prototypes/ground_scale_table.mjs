// PROTOTYPE: per-projection ground scale as values, and pair fields
// combined from them.
//
// A pair's distortion is the difference of the two projections' ground
// scales at the same point, d = g_T - g_S (each log2 metres per unit of
// its own plane). Contours do not combine, values do: GroundScaleTable
// holds one projection's g over its plane (built once, reusable for every
// pair), and TablePairField evaluates a pair's d from two tables and one
// transform, for the contour builder.

const lerp = (a, b, t) => a + (b - a) * t

/**
 * A field's values over its extent, interpolated bilinearly on the leaves
 * of an adaptive quadtree, refined until the centre and edge midpoints of
 * every leaf are within `tolerance` of the interpolation. Where a leaf
 * would hold an undefined value (the domain boundary), at() returns
 * undefined: the caller evaluates the field itself there.
 */
export class GroundScaleTable {
  evaluations = 0

  /**
   * @param field an object with at(p), extent (plane coordinates)
   * @param options.tolerance the largest interpolation error at the checked points
   * @param options.minDepth, maxDepth the refinement bounds
   * @param options.boundaryDepth the deepest a leaf with an undefined value is split (beyond: undefined, the caller falls back)
   * @param options.singular known singular points [x, y, exponent] (plane coordinates): the table holds the
   *   field less exponent · log2 of the distance to each (and to its copies one period away), smooth there
   * @param options.period the plane's period in x (copies of the singular points), or 0
   */
  constructor(field, {tolerance = 1e-3, minDepth = 4, maxDepth = 20, boundaryDepth = 10, singular = [], period = 0} = {}) {
    this.extent = field.extent
    this.maxDepth = maxDepth
    this.singular = period ? singular.flatMap(([x, y, k]) => [[x - period, y, k], [x, y, k], [x + period, y, k]]) : singular
    const scale = Math.max(this.extent[2] - this.extent[0], this.extent[3] - this.extent[1])
    this.scale = scale
    const N = 2 ** maxDepth, values = new Map(), e = this.extent
    const value = (ix, iy) => {
      const key = iy * (N + 1) + ix
      let v = values.get(key)
      if (v === undefined) {
        this.evaluations++
        const p = [lerp(e[0], e[2], ix / N), lerp(e[1], e[3], iy / N)]
        v = field.at(p)
        v = v === null || !Number.isFinite(v) ? NaN : v - this.#singularPart(p)
        values.set(key, v)
      }
      return v
    }
    // Nodes: children (4 per node, -1 for none), and per leaf its corner
    // values (NaN: fall back to the field).
    let children = new Int32Array(4096), corners = new Float64Array(4096), nodes = 0
    const add = () => {
      if (nodes * 4 >= children.length) {
        const c = new Int32Array(children.length * 2); c.set(children); children = c
        const v = new Float64Array(corners.length * 2); v.set(corners); corners = v
      }
      children.fill(-1, nodes * 4, nodes * 4 + 4)
      corners.fill(NaN, nodes * 4, nodes * 4 + 4)
      return nodes++
    }
    const stack = [[add(), 0, 0, 0]]
    while (stack.length) {
      const [node, x, y, depth] = stack.pop(), size = N >> depth, half = size >> 1
      const a = value(x, y), b = value(x + size, y), c = value(x, y + size), d = value(x + size, y + size)
      let split = depth < minDepth
      if (!split) {
        const m = [value(x + half, y + half), value(x + half, y), value(x + half, y + size), value(x, y + half), value(x + size, y + half)]
        const expected = [(a + b + c + d) / 4, (a + b) / 2, (c + d) / 2, (a + c) / 2, (b + d) / 2]
        split = m.some((v, i) => !(Math.abs(v - expected[i]) <= tolerance))
      }
      const undefinedHere = [a, b, c, d].some(Number.isNaN)
      if (split && depth < (undefinedHere ? boundaryDepth : maxDepth)) {
        for (let q = 0; q < 4; q++) {
          const child = add()
          children[node * 4 + q] = child
          stack.push([child, x + (q & 1) * half, y + (q >> 1) * half, depth + 1])
        }
      } else if (!split) {
        corners.set([a, b, c, d], node * 4)
      }
    }
    this.children = children.slice(0, nodes * 4)
    this.corners = corners.slice(0, nodes * 4)
    this.nodes = nodes
  }

  // The singular part of the field at p: Σ exponent · log2(distance / scale).
  #singularPart(p) {
    let sum = 0
    for (const [x, y, k] of this.singular) sum += k * Math.log2(Math.hypot(p[0] - x, p[1] - y) / this.scale)
    return sum
  }

  get byteLength() {
    return this.children.byteLength + this.corners.byteLength
  }

  /** The value at p (plane coordinates), or undefined where the table cannot say. */
  at(p) {
    const e = this.extent
    let u = (p[0] - e[0]) / (e[2] - e[0]), v = (p[1] - e[1]) / (e[3] - e[1])
    if (!(u >= 0 && u <= 1 && v >= 0 && v <= 1)) return undefined
    let node = 0
    for (;;) {
      const first = this.children[node * 4]
      if (first < 0) break
      const qx = u >= .5 ? 1 : 0, qy = v >= .5 ? 1 : 0
      node = this.children[node * 4 + qx + 2 * qy]
      u = u * 2 - qx
      v = v * 2 - qy
    }
    const k = node * 4, a = this.corners[k], b = this.corners[k + 1], c = this.corners[k + 2], d = this.corners[k + 3]
    const r = lerp(lerp(a, b, u), lerp(c, d, u), v)
    return Number.isNaN(r) ? undefined : r + (this.singular.length ? this.#singularPart(p) : 0)
  }
}

/**
 * A pair's distortion d = g_T - g_S over one plane, from the two
 * projections' tables (and the pair's own field where a table cannot say):
 * one transform per evaluation, to the other plane. Same extent,
 * periodicity and visibility as the pair's DistortionField.
 */
export class TablePairField {
  pairFallbacks = 0

  /**
   * @param pair the pair's DistortionField (for extent, visibility and its coordinate)
   * @param own, other {table, field} of the plane's projection and of the other one
   * @param toOther transform from this plane to the other projection's plane
   * @param otherExtent the other plane's extent (points beyond its y range are undefined)
   */
  constructor(pair, own, other, toOther, otherExtent, sign) {
    Object.assign(this, {pair, own, other, toOther, otherExtent, sign, extent: pair.extent, periodicX: pair.periodicX, visibility: pair.visibility})
  }

  at(p) {
    let q
    try { q = this.toOther(p.slice(), undefined, 2) } catch { return null }
    if (!q || !Number.isFinite(q[0]) || !Number.isFinite(q[1])) return null
    // Just beyond the other plane's extent the pair can still be defined (its
    // stencil decides): the pair's own field in a thin margin, undefined beyond.
    const e = this.otherExtent, margin = (e[3] - e[1]) * 1e-3
    if (q[1] < e[1] || q[1] > e[3]) {
      if (q[1] < e[1] - margin || q[1] > e[3] + margin) return null
      this.pairFallbacks++
      return this.pair.at(p)
    }
    // Where a table cannot say (near the domain boundary or a singular
    // point, where the ground fields' stencils are least reliable): the
    // pair's own field.
    const a = this.own.table.at(p), b = a === undefined ? undefined : this.other.table.at(q)
    if (b === undefined) { this.pairFallbacks++; return this.pair.at(p) }
    // Target coordinates: d = g_own - g_other; source coordinates: d = g_other - g_own.
    return this.sign * (a - b)
  }
}
