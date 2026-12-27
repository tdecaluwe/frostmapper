import {performance} from 'node:perf_hooks'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'
import {MemoryStore} from '../src/tiles/stores.js'

class Heap {
 entries = []
 push(entry) {
  const q = this.entries
  let i = q.length
  q.push(entry)
  while (i && entry[0] < q[(i - 1) >> 1][0]) {
   const parent = (i - 1) >> 1
   q[i] = q[parent]
   i = parent
  }
  q[i] = entry
 }
 pop() {
  const q = this.entries, first = q[0], last = q.pop()
  if (!q.length) return first
  let i = 0
  while (2 * i + 1 < q.length) {
   let child = 2 * i + 1
   if (child + 1 < q.length && q[child + 1][0] < q[child][0]) child++
   if (q[child][0] >= last[0]) break
   q[i] = q[child]
   i = child
  }
  q[i] = last
  return first
 }
}

function search(graph, start, goal = -1, heuristic = () => 0) {
 const dist = new Float64Array(graph.size).fill(Infinity)
 const previous = goal < 0 ? null : new Int32Array(graph.size).fill(-1)
 const queue = new Heap()
 let settled = 0
 dist[start] = 0
 queue.push([heuristic(start), 0, start])
 while (queue.entries.length) {
  const [, cost, u] = queue.pop()
  if (dist[u] !== cost) continue
  settled++
  if (u === goal) break
  graph.neighbors(u, (v, weight) => {
   const next = cost + weight
   if (next >= dist[v]) return
   dist[v] = next
   if (previous) previous[v] = u
   queue.push([next + heuristic(v), next, v])
  })
 }
 if (!previous) return dist
 const path = []
 if (Number.isFinite(dist[goal])) {
  for (let i = goal; i >= 0; i = previous[i]) path.push(i)
 }
 return {cost: dist[goal], path: path.reverse(), settled}
}

// Prototype tile producer. Build distances over the complete connected study
// region, then chunk the result for storage. Running one Dijkstra per tile
// in isolation would give the wrong lower bound near boundaries.
async function preprocess(graph, landmarks, store, version, tileSize) {
 const distances = landmarks.map(node => search(graph, node))
 for (let y = 0; y < graph.width; y += tileSize) for (let x = 0; x < graph.width; x += tileSize) {
  const rows = Math.min(tileSize, graph.width - y), cols = Math.min(tileSize, graph.width - x)
  const values = new Float64Array(rows * cols * landmarks.length)
  let offset = 0
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
   const node = (y + j) * graph.width + x + i
   for (const table of distances) values[offset++] = table[node]
  }
  const key = `${x / tileSize}/${y / tileSize}`
  await store.put(key, {version, value: {cols, values}, bytes: values.byteLength}, {owner: 'routing'})
 }
}

async function loadHeuristic(graph, store, version, tileSize, count, goal) {
 const across = Math.ceil(graph.width / tileSize)
 const tiles = new Array(across ** 2)
 for (const key of await store.keys()) {
  const record = await store.get(key)
  const [x, y] = key.split('/').map(Number)
  if (record?.version === version) tiles[y * across + x] = record.value
 }
 const tileAt = (x, y) => tiles[Math.floor(y / tileSize) * across + Math.floor(x / tileSize)]
 const goalX = goal % graph.width, goalY = Math.floor(goal / graph.width)
 const target = tileAt(goalX, goalY)
 if (!target) return node => graph.distance(node, goal)
 const goalOffset = ((goalY % tileSize) * target.cols + goalX % tileSize) * count
 return node => {
  let bound = graph.distance(node, goal)
  const x = node % graph.width, y = Math.floor(node / graph.width)
  const tile = tileAt(x, y)
  if (!tile) return bound
  const offset = ((y % tileSize) * tile.cols + x % tileSize) * count
  for (let i = 0; i < count; i++) {
   const a = tile.values[offset + i], b = target.values[goalOffset + i]
   if (Number.isFinite(a) && Number.isFinite(b)) bound = Math.max(bound, Math.abs(a - b))
  }
  return bound
 }
}

function fixture(width, rugged = true) {
 const step = 100, diagonal = step * Math.SQRT2
 const passable = new Uint8Array(width * width).fill(1)
 const terrain = new Float32Array(width * width)
 for (let y = 0; y < width; y++) for (let x = 0; x < width; x++) {
  const node = y * width + x
  const ridge = Math.round(width / 3), block = Math.floor(x / ridge)
  const within = x % ridge
  const pass = block % 2 ? y > .72 * width : y < .28 * width
  if (rugged && within >= ridge - 8 && block < 2 && !pass) passable[node] = 0
  terrain[node] = rugged ? .65 * Math.abs(Math.sin(x * .03) * Math.cos(y * .021)) : 0
 }
 return {
  width, size: width * width,
  distance: (a, b) => step * Math.hypot(a % width - b % width, Math.floor(a / width) - Math.floor(b / width)),
  neighbors(u, visit) {
   if (!passable[u]) return
   const x = u % width, y = Math.floor(u / width)
   for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if ((!dx && !dy) || x + dx < 0 || x + dx >= width || y + dy < 0 || y + dy >= width) continue
    const v = u + dy * width + dx
    if (passable[v]) visit(v, (dx && dy ? diagonal : step) * (1 + (terrain[u] + terrain[v]) / 2))
   }
  },
 }
}

async function trial(width, rugged) {
 const graph = fixture(width, rugged), store = new MemoryStore()
 const landmarks = [0, width - 1, graph.size - width, graph.size - 1]
 const start = Math.floor(width / 2) * width + 4, goal = start + width - 9
 let mark = performance.now()
 await preprocess(graph, landmarks, store, 'synthetic-v1', 64)
 const prepMs = performance.now() - mark
 const usage = await store.usage()
 mark = performance.now()
 const heuristic = await loadHeuristic(graph, store, 'synthetic-v1', 64, landmarks.length, goal)
 const loadMs = performance.now() - mark
 const baseline = search(graph, start, goal)
 const run = h => {
  search(graph, start, goal, h)
  const times = []
  let result
  for (let i = 0; i < 5; i++) {
   const before = performance.now()
   result = search(graph, start, goal, h)
   times.push(performance.now() - before)
  }
  assert.ok(Math.abs(baseline.cost - result.cost) < 1e-7)
  let reconstructed = 0, distance = 0
  for (let i = 1; i < result.path.length; i++) {
   let cost = Infinity
   graph.neighbors(result.path[i - 1], (node, weight) => { if (node === result.path[i]) cost = weight })
   reconstructed += cost
   distance += graph.distance(result.path[i - 1], result.path[i])
  }
  assert.ok(Math.abs(reconstructed - result.cost) < 1e-7)
  return {settled: result.settled, routeKm: +(distance / 1000).toFixed(1), ms: +times.sort((a, b) => a - b)[2].toFixed(1)}
 }
 const rounded = value => +value.toFixed(1)
 // A partially available landmark index may change expansion order, not cost.
 const missingKey = `${Math.floor(width / 2 / 64)}/${Math.floor(width / 2 / 64)}`
 const partialStore = {keys: async () => (await store.keys()).filter(key => key !== missingKey), get: key => store.get(key)}
 const partial = await loadHeuristic(graph, partialStore, 'synthetic-v1', 64, landmarks.length, goal)
 assert.ok(Math.abs(search(graph, start, goal, partial).cost - baseline.cost) < 1e-7)
 return {
  straightKm: graph.distance(start, goal) / 1000, rugged,
  cost: rounded(baseline.cost), prepMs: rounded(prepMs), loadMs: rounded(loadMs), bytes: usage.bytes,
  straightLineAStar: run(node => graph.distance(node, goal)), landmarkAStar: run(heuristic),
 }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
 for (const [width, rugged] of [[256, true], [640, true], [640, false]]) {
  console.log(JSON.stringify(await trial(width, rugged)))
 }
}
