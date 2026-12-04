import {CapacityError} from './errors.js'

/**
 * A conforming kd tree over an integer grid (0…N per axis, N a power of
 * two; x wraps at N when `periodicX`). A leaf is fanned from its centre
 * through the points of its sides, the corners of finer neighbours
 * included, so the triangulation conforms across cells (and across the
 * seam when x wraps).
 *
 * The mesh holds no field: its owner decides where to split.
 *
 * Encoding: children[node] is 0 for a leaf, else `first << 2 | split`, the
 * split's axes (1: x, 2: y, 3: both) and its first child: a split in x
 * makes 2 children (W, E), in y 2 (S, N), in both 4 in quadtree order (SW,
 * SE, NW, NE). Cells are rectangles (a one-axis split halves one side).
 */
export class KdMesh {
  static X = 1
  static Y = 2
  static XY = 3

  nodes = 1

  /**
   * @param N, periodicX the grid
   * @param maxNodes node capacity (CapacityError beyond it; below 2^30)
   * @param initialNodes the capacity allocated at first; grown in place (by a quarter) as needed up to maxNodes
   * @param children an existing tree's (its nodes all used; maxNodes defaults to their count)
   */
  constructor({N, periodicX = false, children = null, maxNodes = children?.length, initialNodes = maxNodes}) {
    if (!(maxNodes <= 2 ** 30)) throw Error('KdMesh: maxNodes must be below 2^30')
    Object.assign(this, {N, periodicX, maxNodes})
    // (A view tracking a resizable buffer: grown in place.)
    this.children = children ?? new Uint32Array(new ArrayBuffer(4 * Math.min(initialNodes, maxNodes), {maxByteLength: 4 * maxNodes}))
    if (children) this.nodes = children.length
  }

  get byteLength() {
    return this.children.byteLength
  }

  /** Splits a leaf in `split`'s axes (1: x, 2: y, 3: both): its first child's index. */
  split(node, split = KdMesh.XY) {
    const count = split === KdMesh.XY ? 4 : 2
    if (this.nodes + count > this.children.length) {
      if (this.nodes + count > this.maxNodes) throw new CapacityError('KdMesh budget exhausted')
      this.children.buffer.resize(4 * Math.min(this.maxNodes, Math.max(this.nodes + count, Math.ceil(1.25 * this.children.length))))
    }
    const first = this.nodes
    this.children[node] = first << 2 | split
    this.nodes += count
    return first
  }

  isLeaf(node) {
    return !this.children[node]
  }

  /** A split node's first child. */
  first(node) {
    return this.children[node] >>> 2
  }

  /** A split node's child count (2 or 4). */
  count(node) {
    return (this.children[node] & 3) === KdMesh.XY ? 4 : 2
  }

  /** A split node's axes (1: x, 2: y, 3: both). */
  axes(node) {
    return this.children[node] & 3
  }

  /** A split node's children with their rectangles: [node, x, y, w, h]. */
  static kids(c, x, y, w, h) {
    const first = c >>> 2, split = c & 3
    if (split === KdMesh.X) return [[first, x, y, w / 2, h], [first + 1, x + w / 2, y, w / 2, h]]
    if (split === KdMesh.Y) return [[first, x, y, w, h / 2], [first + 1, x, y + h / 2, w, h / 2]]
    const a = w / 2, b = h / 2
    return [[first, x, y, a, b], [first + 1, x + a, y, a, b], [first + 2, x, y + b, a, b], [first + 3, x + a, y + b, a, b]]
  }

  /**
   * Visits the nodes depth first, parents before children:
   * visit(node, x, y, w, h, depth, parent) → whether to visit its children.
   * depth: the number of splits above it.
   */
  walk(visit) {
    const step = (node, x, y, w, h, depth, parent) => {
      if (!visit(node, x, y, w, h, depth, parent)) return
      const c = this.children[node]
      if (!c) return
      for (const [k, kx, ky, kw, kh] of KdMesh.kids(c, x, y, w, h)) step(k, kx, ky, kw, kh, depth + 1, node)
    }
    step(0, 0, 0, this.N, this.N, 0, -1)
  }

  /**
   * Refines the tree top down: cell(node, x, y, w, h, depth, parent) → how
   * to split the node if it is a leaf (0/false: not; true or 3: both axes;
   * 1: x; 2: y); then its children (new or not) are visited.
   */
  refine(cell) {
    const visit = (node, x, y, w, h, depth, parent) => {
      const split = cell(node, x, y, w, h, depth, parent)
      if (split && !this.children[node]) this.split(node, split === true ? KdMesh.XY : split)
      const c = this.children[node]
      if (!c) return
      for (const [k, kx, ky, kw, kh] of KdMesh.kids(c, x, y, w, h)) visit(k, kx, ky, kw, kh, depth + 1, node)
    }
    visit(0, 0, 0, this.N, this.N, 0, -1)
  }

  /** The leaf whose half-open cell holds grid point (x, y) (x wraps when periodic): {node, x, y, w, h}, or null outside. */
  leafAt(x, y) {
    if (this.periodicX) x = ((x % this.N) + this.N) % this.N
    if (!(x >= 0 && x < this.N && y >= 0 && y < this.N)) return null
    const children = this.children
    let node = 0, left = 0, bottom = 0, w = this.N, h = this.N, c
    while ((c = children[node])) {
      const split = c & 3
      let ix = 0, iy = 0
      if (split & 1) { w /= 2; ix = x >= left + w ? 1 : 0; left += ix * w }
      if (split & 2) { h /= 2; iy = y >= bottom + h ? 1 : 0; bottom += iy * h }
      node = (c >>> 2) + (split === 3 ? ix + 2 * iy : ix + iy)
    }
    return {node, x: left, y: bottom, w, h}
  }

  /**
   * A side's grid points of a cell w × h (0 bottom, 1 right, 2 top, 3 left;
   * counter-clockwise): its corners and the corners of finer neighbours.
   */
  gridEdgePoints(x, y, w, h, side) {
    const out = [], vertical = side === 1 || side === 3, start = vertical ? y : x, end = start + (vertical ? h : w)
    const fixed = vertical ? (side === 1 ? x + w : x) : (side === 2 ? y + h : y)
    let pos = start
    while (pos < end) {
      const qx = vertical ? (side === 1 ? x + w + .25 : x - .25) : pos + .25
      const qy = vertical ? pos + .25 : (side === 2 ? y + h + .25 : y - .25)
      const other = this.leafAt(qx, qy), next = other ? Math.min(end, vertical ? other.y + other.h : other.x + other.w) : end
      out.push(vertical ? [fixed, pos] : [pos, fixed])
      pos = next
    }
    out.push(vertical ? [fixed, end] : [end, fixed])
    return side >= 2 ? out.reverse() : out
  }
}
