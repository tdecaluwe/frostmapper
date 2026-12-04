// KdMesh: the encoding, traversal order, leaf lookup and conforming sides
// (both sides of every shared segment see the same points, across the
// periodic seam too), against a brute-force scan of random trees: splits in
// x, y or both, so leaves are rectangles.
import assert from 'node:assert/strict'
import {KdMesh} from '../../core/kd_mesh.js'
import {CapacityError} from '../../core/errors.js'

let seed = 7
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647

for (const periodicX of [false, true]) {
  const N = 64, mesh = new KdMesh({N, periodicX, maxNodes: 1 << 14, initialNodes: 4})
  // Random refinement, three passes.
  for (let pass = 0; pass < 4; pass++) mesh.refine((node, x, y, w, h) => {
    if (!mesh.isLeaf(node) || random() >= .45) return 0
    const axes = (w > 1 ? 1 : 0) | (h > 1 ? 2 : 0), pick = [3, 1, 2][Math.floor(3 * random())] & axes
    return pick || axes
  })
  // Encoding: first << 2 | axes; 4 children for both axes, else 2.
  const leaves = [], kinds = new Set()
  mesh.walk((node, x, y, w, h, depth, parent) => {
    const c = mesh.children[node]
    if (c) {
      kinds.add(c & 3)
      assert.equal(mesh.first(node), c >>> 2)
      assert.equal(mesh.axes(node), c & 3)
      assert.equal(mesh.count(node), (c & 3) === KdMesh.XY ? 4 : 2)
    }
    if (parent >= 0) assert.ok(node >= mesh.first(parent) && node < mesh.first(parent) + mesh.count(parent))
    else assert.equal(node, 0)
    if (!c) leaves.push([node, x, y, w, h])
    return true
  })
  assert.deepEqual([...kinds].sort(), [1, 2, 3])
  // The leaves tile the grid (children in order: W, E; S, N; SW, SE, NW,
  // NE), and leafAt.
  const owner = new Int32Array(N * N).fill(-1)
  for (const [node, x, y, w, h] of leaves) for (let i = x; i < x + w; i++) for (let j = y; j < y + h; j++) {
    assert.equal(owner[j * N + i], -1)
    owner[j * N + i] = node
    const found = mesh.leafAt(i + .5, j + .5)
    assert.deepEqual(found, {node, x, y, w, h})
  }
  assert.ok(owner.every(n => n >= 0))
  if (periodicX) assert.equal(mesh.leafAt(-.5, .5).node, owner[N - 1])
  else assert.equal(mesh.leafAt(-.5, .5), null)
  // Conforming sides: each side's points are its ends and every corner of a
  // neighbour on it; a neighbour's opposite side has the same points there.
  const sideOf = (x, y, w, h, side) => mesh.gridEdgePoints(x, y, w, h, side).map(p => p.join())
  for (const [, x, y, w, h] of leaves) {
    for (let side = 0; side < 4; side++) {
      const pts = mesh.gridEdgePoints(x, y, w, h, side)
      // counter-clockwise, ends are the cell's corners
      const corners = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]
      assert.deepEqual(pts[0], corners[side])
      assert.deepEqual(pts.at(-1), corners[(side + 1) % 4])
      // brute force: positions along the side where the neighbouring cells change
      const vertical = side % 2 === 1, length = vertical ? h : w, expect = new Set([0, length])
      for (let t = 1; t < length; t++) {
        const at = (s) => vertical ? [side === 1 ? x + w + .5 : x - .5, y + s] : [x + s, side === 2 ? y + h + .5 : y - .5]
        const a = at(t - .5), b = at(t + .5)
        const la = mesh.leafAt(...a), lb = mesh.leafAt(...b)
        if (la && lb && la.node !== lb.node) expect.add(t)
      }
      const got = pts.map(p => vertical ? p[1] - y : p[0] - x).map(t => Math.abs(t))
      assert.deepEqual(new Set(got), expect, `side ${side} of ${x},${y},${w},${h}`)
    }
    // shared segments: the right neighbour's left side, within this right
    // side, holds this right side's points there
    const right = mesh.leafAt(x + w + .5, y + .5)
    if (right && right.h <= h && (periodicX || x + w < N)) {
      const mine = new Set(sideOf(x, y, w, h, 1).map(s => { const [px, py] = s.split(',').map(Number); return `${periodicX ? px % N : px},${py}` }))
      for (const p of sideOf(right.x, right.y, right.w, right.h, 3)) assert.ok(mine.has(p), `${p} on ${x},${y},${w},${h}`)
    }
    // and the top neighbour's bottom side the same
    const top = mesh.leafAt(x + .5, y + h + .5)
    if (top && top.w <= w) {
      const mine = new Set(sideOf(x, y, w, h, 2))
      for (const p of sideOf(top.x, top.y, top.w, top.h, 0)) assert.ok(mine.has(p), `${p} on ${x},${y},${w},${h}`)
    }
  }
}

// Capacity.
const small = new KdMesh({N: 8, maxNodes: 9})
small.split(0)
small.split(1)
assert.throws(() => small.split(2), CapacityError)
const pair = new KdMesh({N: 8, maxNodes: 5})
pair.split(0, KdMesh.X)
pair.split(1, KdMesh.Y)
assert.throws(() => pair.split(2, KdMesh.X), CapacityError)
console.log('kd mesh ok')
