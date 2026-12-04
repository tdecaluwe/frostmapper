// KdMesh: the encoding, traversal order, leaf lookup and conforming sides
// (both sides of every shared segment see the same points, across the
// periodic seam too), against a brute-force scan of random trees.
import assert from 'node:assert/strict'
import {KdMesh} from '../../core/kd_mesh.js'
import {CapacityError} from '../../core/errors.js'

let seed = 7
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647

for (const periodicX of [false, true]) {
  const N = 64, mesh = new KdMesh({N, periodicX, maxNodes: 1 << 14, initialNodes: 4})
  // Random refinement, three passes.
  for (let pass = 0; pass < 3; pass++) mesh.refine((node, x, y, size) => mesh.isLeaf(node) && size > 1 && random() < .45)
  // Encoding: first << 2 | XY, children allocated in fours.
  const leaves = []
  mesh.walk((node, x, y, size, depth, parent) => {
    const c = mesh.children[node]
    if (c) { assert.equal(c & 3, KdMesh.XY); assert.equal(mesh.first(node), c >>> 2); assert.equal((mesh.first(node) - 1) % 4, 0) }
    if (parent >= 0) assert.ok(node >= mesh.first(parent) && node < mesh.first(parent) + 4)
    else assert.equal(node, 0)
    if (!c) leaves.push([node, x, y, size])
    return true
  })
  // Children in quadtree order (SW, SE, NW, NE), and leafAt.
  const owner = new Int32Array(N * N).fill(-1)
  for (const [node, x, y, size] of leaves) for (let i = x; i < x + size; i++) for (let j = y; j < y + size; j++) {
    assert.equal(owner[j * N + i], -1)
    owner[j * N + i] = node
    const found = mesh.leafAt(i + .5, j + .5)
    assert.deepEqual(found, {node, x, y, size})
  }
  assert.ok(owner.every(n => n >= 0))
  if (periodicX) assert.equal(mesh.leafAt(-.5, .5).node, owner[N - 1])
  else assert.equal(mesh.leafAt(-.5, .5), null)
  // Conforming sides: each side's points are its ends and every corner of a
  // neighbour on it; a neighbour's opposite side has the same points there.
  const sideOf = (x, y, size, side) => mesh.gridEdgePoints(x, y, size, side).map(p => p.join())
  for (const [, x, y, size] of leaves) {
    for (let side = 0; side < 4; side++) {
      const pts = mesh.gridEdgePoints(x, y, size, side)
      // counter-clockwise, ends are the cell's corners
      const corners = [[x, y], [x + size, y], [x + size, y + size], [x, y + size]]
      assert.deepEqual(pts[0], corners[side])
      assert.deepEqual(pts.at(-1), corners[(side + 1) % 4])
      // brute force: positions along the side where the neighbouring cells change
      const vertical = side % 2 === 1, expect = new Set([0, size])
      for (let t = 1; t < size; t++) {
        const at = (s) => vertical ? [side === 1 ? x + size + .5 : x - .5, y + s] : [x + s, side === 2 ? y + size + .5 : y - .5]
        const a = at(t - .5), b = at(t + .5)
        const la = mesh.leafAt(...a), lb = mesh.leafAt(...b)
        if (la && lb && la.node !== lb.node) expect.add(t)
      }
      const got = pts.map(p => vertical ? p[1] - y : p[0] - x).map(t => Math.abs(t))
      assert.deepEqual(new Set(got), expect, `side ${side} of ${x},${y},${size}`)
    }
    // shared segments: the right neighbour's left side holds this right side's points within it
    const right = mesh.leafAt(x + size + .5, y + .5)
    if (right && right.size <= size && (periodicX || x + size < N)) {
      const mine = new Set(sideOf(x, y, size, 1).map(s => { const [px, py] = s.split(',').map(Number); return `${periodicX ? px % N : px},${py}` }))
      for (const p of sideOf(right.x, right.y, right.size, 3)) assert.ok(mine.has(p), `${p} on ${x},${y},${size}`)
    }
  }
}

// Capacity.
const small = new KdMesh({N: 8, maxNodes: 9})
small.split(0)
small.split(1)
assert.throws(() => small.split(2), CapacityError)
console.log('kd mesh ok')
