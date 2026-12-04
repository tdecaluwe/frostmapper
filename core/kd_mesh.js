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
 * split's axes (1: x, 2: y, 3: both) and its first child; a split in both
 * axes makes 4 children in quadtree order (SW, SE, NW, NE). Only splits in
 * both axes are made so far (cells are squares of a power-of-two side);
 * the encoding leaves room for splits in one axis.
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

  /** Splits a leaf in both axes: its first child's index. */
  split(node) {
    if (this.nodes + 4 > this.children.length) {
      if (this.nodes + 4 > this.maxNodes) throw new CapacityError('KdMesh budget exhausted')
      this.children.buffer.resize(4 * Math.min(this.maxNodes, Math.max(this.nodes + 4, Math.ceil(1.25 * this.children.length))))
    }
    const first = this.nodes
    this.children[node] = first << 2 | KdMesh.XY
    this.nodes += 4
    return first
  }

  isLeaf(node) {
    return !this.children[node]
  }

  /** A split node's first child. */
  first(node) {
    return this.children[node] >>> 2
  }

  /**
   * Visits the nodes depth first, parents before children (SW, SE, NW, NE):
   * visit(node, x, y, size, depth, parent) → whether to visit its children.
   */
  walk(visit) {
    const step = (node, x, y, size, depth, parent) => {
      if (!visit(node, x, y, size, depth, parent)) return
      const c = this.children[node] >>> 2
      if (!c) return
      const h = size / 2
      step(c, x, y, h, depth + 1, node)
      step(c + 1, x + h, y, h, depth + 1, node)
      step(c + 2, x, y + h, h, depth + 1, node)
      step(c + 3, x + h, y + h, h, depth + 1, node)
    }
    step(0, 0, 0, this.N, 0, -1)
  }

  /**
   * Refines the tree top down: cell(node, x, y, size, depth, parent) →
   * whether to split the node if it is a leaf; then its children (new or
   * not) are visited.
   */
  refine(cell) {
    const visit = (node, x, y, size, depth, parent) => {
      if (cell(node, x, y, size, depth, parent) && !this.children[node]) this.split(node)
      const c = this.children[node] >>> 2
      if (!c) return
      const h = size / 2
      visit(c, x, y, h, depth + 1, node)
      visit(c + 1, x + h, y, h, depth + 1, node)
      visit(c + 2, x, y + h, h, depth + 1, node)
      visit(c + 3, x + h, y + h, h, depth + 1, node)
    }
    visit(0, 0, 0, this.N, 0, -1)
  }

  /** The leaf whose half-open cell holds grid point (x, y) (x wraps when periodic): {node, x, y, size}, or null outside. */
  leafAt(x, y) {
    if (this.periodicX) x = ((x % this.N) + this.N) % this.N
    if (!(x >= 0 && x < this.N && y >= 0 && y < this.N)) return null
    const children = this.children
    let node = 0, left = 0, bottom = 0, size = this.N, c
    while ((c = children[node])) {
      size /= 2
      const ix = x >= left + size ? 1 : 0, iy = y >= bottom + size ? 1 : 0
      node = (c >>> 2) + ix + 2 * iy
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
    const fixed = vertical ? (side === 1 ? x + size : x) : (side === 2 ? y + size : y)
    let pos = start
    while (pos < end) {
      const qx = vertical ? (side === 1 ? x + size + .25 : x - .25) : pos + .25
      const qy = vertical ? pos + .25 : (side === 2 ? y + size + .25 : y - .25)
      const other = this.leafAt(qx, qy), next = other ? Math.min(end, (vertical ? other.y : other.x) + other.size) : end
      out.push(vertical ? [fixed, pos] : [pos, fixed])
      pos = next
    }
    out.push(vertical ? [fixed, end] : [end, fixed])
    return side >= 2 ? out.reverse() : out
  }
}
