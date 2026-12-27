import assert from 'node:assert/strict'
import {performance} from 'node:perf_hooks'

function shortest(neighbors, n, start, goal = -1) {
 const dist = new Float64Array(n).fill(Infinity)
 const prev = new Array(n)
 const heap = []
 const push = (v, cost) => {
  let i = heap.length
  heap.push(null)
  while (i > 0 && heap[(i - 1) >> 1].cost > cost) {
   heap[i] = heap[(i - 1) >> 1]
   i = (i - 1) >> 1
  }
  heap[i] = {v, cost}
 }
 let scans = 0
 push(start, dist[start] = 0)
 while (heap.length) {
  const {v, cost} = heap[0]
  const last = heap.pop()
  if (heap.length) {
   let i = 0
   while (2 * i + 1 < heap.length) {
    let child = 2 * i + 1
    if (child + 1 < heap.length && heap[child + 1].cost < heap[child].cost) child++
    if (heap[child].cost >= last.cost) break
    heap[i] = heap[child]
    i = child
   }
   heap[i] = last
  }
  if (dist[v] !== cost) continue
  if (v === goal) break
  for (const edge of neighbors(v)) {
   scans++
   const next = cost + edge.cost
   if (next < dist[edge.to]) {
    dist[edge.to] = next
    prev[edge.to] = {...edge, from: v}
    push(edge.to, next)
   }
  }
 }
 return {dist, prev, scans}
}

function partition(graph, region) {
 const regions = new Map()
 const boundary = graph.map((edges, u) => edges.some(edge => region[u] !== region[edge.to]))
 // Include ingress as well as egress. Directed and diagonal seam edges survive.
 graph.forEach((edges, u) => edges.forEach(edge => {
  if (region[u] !== region[edge.to]) boundary[edge.to] = true
 }))
 graph.forEach((_, u) => {
  if (!regions.has(region[u])) regions.set(region[u], {nodes: [], portals: [], index: new Map()})
  const block = regions.get(region[u])
  block.index.set(u, block.nodes.length)
  block.nodes.push(u)
  if (boundary[u]) block.portals.push(u)
 })
 return {graph, region, regions, boundary}
}

const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0)

function inside(index, block, source, edgeCost) {
 const {graph} = index
 const {dist, prev, scans} = shortest(i => graph[block.nodes[i]].flatMap(edge => {
  const to = block.index.get(edge.to)
  return to === undefined ? [] : [{to, cost: edgeCost(edge)}]
 }), block.nodes.length, block.index.get(source))
 return {dist, prev, scans}
}

function preprocess(index, anchors) {
 const tables = new Map()
 let entries = 0
 for (const block of index.regions.values()) for (const from of block.portals) {
  const rows = anchors.map(anchor => inside(index, block, from, edge => dot(anchor, edge.features)).dist)
  tables.set(from, new Map(block.portals.map(to => {
   entries += anchors.length
   return [to, rows.map(row => row[block.index.get(to)])]
  })))
 }
 return {anchors, tables, entries}
}

function pathTo(prev, goal) {
 const path = []
 for (let edge = prev[goal]; edge; edge = prev[edge.from]) path.push(edge)
 return path.reverse()
}

function overlayQuery(index, start, goal, edgeCost, coefficients, cache) {
 const {graph, regions, region, boundary} = index
 const {anchors, tables} = cache
 // For nonnegative feature vectors, scale each anchor down far enough that
 // every coefficient is at most the corresponding active coefficient.
 const scales = coefficients ? anchors.map(anchor => Math.min(
  ...anchor.flatMap((value, i) => value ? [coefficients[i] / value] : []),
 )) : []
 const exact = new Map()
 let localScans = 0, overlayScans = 0, passes = 0, firstBound
 function resolve(from) {
  const block = regions.get(region[from])
  const result = inside(index, block, from, edgeCost)
  localScans += result.scans
  exact.set(from, result)
 }
 // The pin connectors are local exact searches even if a pin is internal.
 resolve(start)
 const nodes = u => {
  if (!(boundary[u] || u === start || u === goal)) return []
  const block = regions.get(region[u])
  const row = exact.get(u)
  const shortcuts = block.portals.includes(goal) || region[u] !== region[goal]
   ? block.portals : [...block.portals, goal]
  const cross = graph[u].filter(edge => region[edge.to] !== region[u])
   .map(edge => ({to: edge.to, cost: edgeCost(edge)}))
  return cross.concat(shortcuts.filter(to => to !== u).map(to => {
   let cost = row?.dist[block.index.get(to)]
   if (cost === undefined) {
    const lower = tables.get(u)?.get(to) ?? []
    cost = 0
    for (let k = 0; k < scales.length && k < lower.length; k++) {
     const scale = scales[k]
     if (!scale) continue
     let bound = scale * lower[k]
     for (let j = 0; j < coefficients.length; j++) {
      const residual = Math.max(0, coefficients[j] - scale * anchors[k][j])
      if (residual) bound += residual * lower[j]
     }
     cost = Math.max(cost, bound)
    }
   }
   return {to, cost, internal: true}
  }))
 }
 while (true) {
  const result = shortest(nodes, graph.length, start, goal)
  overlayScans += result.scans
  passes++
  const cost = result.dist[goal]
  firstBound ??= cost
  if (cost === Infinity) return {cost, firstBound, localScans, overlayScans, passes, path: []}
  const candidate = pathTo(result.prev, goal)
  const missing = candidate.filter(edge => edge.internal && !exact.has(edge.from))
  if (missing.length) {
   for (const {from} of missing) if (!exact.has(from)) resolve(from)
   continue
  }
  const path = candidate.flatMap(edge => {
   if (!edge.internal) return [edge.to]
   const block = regions.get(region[edge.from])
   return pathTo(exact.get(edge.from).prev, block.index.get(edge.to)).map(step => block.nodes[step.to])
  })
  return {cost, firstBound, localScans, overlayScans, passes, path: [start, ...path]}
 }
}

// Grid nested dissection. In production use a graph separator and preserve
// every cross-region edge, even when the partition isn't rectangular.
function gridOrder(width, height) {
 const order = []
 function divide(x, y, w, h) {
  if (!w || !h) return
  if (w >= h) {
   const mid = w >> 1
   divide(x, y, mid, h)
   divide(x + mid + 1, y, w - mid - 1, h)
   for (let j = y; j < y + h; j++) order.push(j * width + x + mid)
  } else {
   const mid = h >> 1
   divide(x, y, w, mid)
   divide(x, y + mid + 1, w, h - mid - 1)
   for (let j = x; j < x + w; j++) order.push((y + mid) * width + j)
  }
 }
 divide(0, 0, width, height)
 return order
}

function hierarchy(graph, order) {
 const rank = new Int32Array(graph.length)
 order.forEach((v, i) => { rank[v] = i })
 const up = graph.map(() => new Map())
 const arcs = [], triangles = []
 const link = (a, b) => {
  const [lo, hi] = rank[a] < rank[b] ? [a, b] : [b, a]
  if (!up[lo].has(hi)) {
   up[lo].set(hi, arcs.length)
   arcs.push({lo, hi})
  }
  return up[lo].get(hi)
 }
 const originals = []
 graph.forEach((edges, u) => edges.forEach(edge => {
  const i = link(u, edge.to)
  originals.push([2 * i + Number(rank[u] > rank[edge.to]), edge])
 }))
 for (const low of order) {
  const higher = [...up[low]].sort(([a], [b]) => rank[a] - rank[b])
  for (let i = 0; i < higher.length; i++) for (let j = i + 1; j < higher.length; j++) {
   const [a, aLink] = higher[i], [b, bLink] = higher[j]
   triangles.push([aLink, bLink, link(a, b)])
  }
 }
 return {rank, up, arcs, triangles, originals}
}

function customize(hierarchy, edgeCost) {
 const {arcs, triangles, originals} = hierarchy
 const costs = new Float64Array(arcs.length * 2).fill(Infinity)
 const witnesses = new Array(costs.length)
 for (const [i, edge] of originals) costs[i] = Math.min(costs[i], edgeCost(edge))
 const relax = (i, a, b) => {
  if (costs[a] + costs[b] >= costs[i]) return
  costs[i] = costs[a] + costs[b]
  witnesses[i] = [a, b]
 }
 for (const [a, b, c] of triangles) {
  relax(2 * c, 2 * a + 1, 2 * b)
  relax(2 * c + 1, 2 * b + 1, 2 * a)
 }
 return {costs, witnesses}
}

function hierarchicalQuery(hierarchy, metric, start, goal) {
 const {up, arcs} = hierarchy
 const {costs, witnesses} = metric
 const advance = (v, reverse) => [...up[v]].map(([to, id]) => {
  const i = 2 * id + reverse
  return {to, cost: costs[i], i}
 })
 const a = shortest(v => advance(v, 0), up.length, start)
 const b = shortest(v => advance(v, 1), up.length, goal)
 let cost = Infinity, peak
 for (let v = 0; v < up.length; v++) if (a.dist[v] + b.dist[v] < cost) {
  cost = a.dist[v] + b.dist[v]
  peak = v
 }
 if (peak === undefined) return {cost, path: [], scans: a.scans + b.scans}
 const path = [start]
 function unpack(i) {
  const pair = witnesses[i]
  if (pair) {
   unpack(pair[0])
   unpack(pair[1])
  } else {
   const {lo, hi} = arcs[i >> 1]
   path.push(i % 2 ? lo : hi)
  }
 }
 for (const step of pathTo(a.prev, peak)) unpack(step.i)
 for (const step of pathTo(b.prev, peak).reverse()) unpack(step.i)
 return {cost, path, scans: a.scans + b.scans}
}

function fixture() {
 const width = 48, height = 32, size = width * height
 const region = [], graph = []
 const altitude = Array.from({length: size}, (_, i) => Math.round(3 * Math.sin((i % width) * .7)))
 for (let u = 0; u < size; u++) {
  const x = u % width, y = Math.floor(u / width)
  region[u] = Math.floor(x / 8) + 6 * Math.floor(y / 8)
  graph[u] = []
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
   const nx = x + dx, ny = y + dy
   if ((!dx && !dy) || nx < 0 || nx >= width || ny < 0 || ny >= height) continue
   const h = Math.min(x, nx), v = u + dy * width + dx
   const steep = (h === 14 && Math.max(y, ny) > 6) || (h === 30 && Math.min(y, ny) < 25)
   graph[u].push({to: v, features: [dx && dy ? 3 : 2, Math.abs(altitude[u] - altitude[v]), steep ? 1 : 0]})
  }
 }
 return {width, graph, altitude, index: partition(graph, region)}
}

const {width, graph, altitude, index} = fixture()
const anchors = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 0, 4], [1, 0, 24], [1, 2, 0], [1, 2, 24]]
const mark = performance.now()
const cache = preprocess(index, anchors)
console.log(JSON.stringify({regions: index.regions.size, entries: cache.entries, float64Bytes: 8 * cache.entries, prepMs: Math.round(performance.now() - mark)}))
const structure = hierarchy(graph, gridOrder(width, graph.length / width))
console.log(JSON.stringify({hierarchyArcs: structure.arcs.length, customizationTriangles: structure.triangles.length}))
const start = 15 * width + 2, goal = start + 43
const geom = 2 * Math.hypot((start % width) - (goal % width), Math.floor(start / width) - Math.floor(goal / width))
const verify = (s, t, cost, weights) => {
 const reference = shortest(u => graph[u].map(edge => ({to: edge.to, cost: cost(edge)})), graph.length, s, t)
 const routed = overlayQuery(index, s, t, cost, weights, cache)
 assert.equal(routed.cost, reference.dist[t])
 assert.ok(routed.firstBound <= routed.cost)
 const beginning = performance.now()
 const metric = customize(structure, cost)
 const customizeMs = +(performance.now() - beginning).toFixed(1)
 const hierarchical = hierarchicalQuery(structure, metric, s, t)
 assert.equal(hierarchical.cost, routed.cost)
 for (const candidate of [routed, hierarchical]) {
  if (routed.cost === Infinity) {
   assert.deepEqual(candidate.path, [])
   continue
  }
  const unpacked = candidate.path.slice(1).reduce((total, v, i) => total + cost(graph[candidate.path[i]].find(edge => edge.to === v)), 0)
  assert.equal(unpacked, candidate.cost)
 }
 return {routed, flatScans: reference.scans, hierarchyScans: hierarchical.scans, customizeMs}
}
for (const weights of [[1, 0, 0], [1, 0, 24], [1, 2, 24], [1, 4, 60]]) {
 const {routed, flatScans, hierarchyScans, customizeMs} = verify(start, goal, edge => dot(weights, edge.features), weights)
 const {path, ...metrics} = routed
 console.log(JSON.stringify({weights, endpointBound: geom + weights[1] * Math.abs(altitude[start] - altitude[goal]), flatScans, hierarchyScans, customizeMs, ...metrics}))
}
for (let i = 0; i < 20; i++) {
 const s = (i * 127 + 7) % graph.length, t = (i * 313 + 91) % graph.length
 const weights = [1, i % 5, i * 3]
 verify(s, t, edge => dot(weights, edge.features), weights)
 // Arbitrary nonnegative directed weights. Reuse partition, use zero bounds.
 verify(s, t, edge => (edge.to % 9) * (i % 3), null)
}
verify(start, goal, edge => edge.to === goal ? Infinity : 1, null)
console.log('45 exact-cost, admissibility, and path reconstruction checks passed')
