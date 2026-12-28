import {distanceCost, doublingGrade, steepnessSurcharge} from './cost.js?v=route-scorer-combined-v1'

const R = 6371008.8
const RAD = Math.PI / 180
const wrap = lon => ((lon + 540) % 360) - 180

export function groundDistance(a, b) {
 const hav = Math.sin((b[1] - a[1]) * RAD / 2) ** 2
  + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin((b[0] - a[0]) * RAD / 2) ** 2
 return 2 * R * Math.asin(Math.sqrt(Math.max(0, Math.min(1, hav))))
}

export function directLeg(a, b, steps = 32) {
 const x = a[0] * RAD, y = a[1] * RAD, lat = b[1] * RAD
 const delta = wrap(b[0] - a[0]) * RAD
 const east = Math.cos(lat) * Math.sin(delta)
 const north = Math.cos(y) * Math.sin(lat) - Math.sin(y) * Math.cos(lat) * Math.cos(delta)
 const dot = Math.sin(y) * Math.sin(lat) + Math.cos(y) * Math.cos(lat) * Math.cos(delta)
 const angle = Math.atan2(Math.hypot(east, north), dot)
 const bearing = Math.atan2(east, north)
 const offset = (distance, heading, origin = [x, y]) => {
  const [lon, lat] = origin
  const phi = Math.asin(Math.max(-1, Math.min(1,
   Math.sin(lat) * Math.cos(distance) + Math.cos(lat) * Math.sin(distance) * Math.cos(heading))))
  const lambda = lon + Math.atan2(Math.sin(heading) * Math.sin(distance) * Math.cos(lat),
   Math.cos(distance) - Math.sin(lat) * Math.sin(phi))
  return [wrap(lambda / RAD), phi / RAD]
 }
 // The exact endpoints replace the first and last offsets.
 const wholeSteps = Number.isInteger(steps) && steps >= 0
 const points = wholeSteps
  ? new Array(steps + 1)
  : Array.from({length: steps + 1}, (_, i) => offset(angle * i / steps, bearing))
 if (wholeSteps) {
  for (let i = 1; i < steps; i++) points[i] = offset(angle * i / steps, bearing)
 }
 points[0] = a
 points[steps] = b
 return {points, length: angle * R, at: t => offset(angle * t, bearing), offset}
}

const MAX_COARSE_NODES = 24_000
const MAX_REFINEMENT_NODES = 18_000

export function makeCorridor(a, b, margins) {
 const length = directLeg(a, b, 1).length
 const intervals = Math.max(2, Math.min(96, Math.ceil(length / 40)))
 const spacing = length / intervals
 const half = Math.min(24, Math.ceil(0.3 * intervals))
 const cap = Math.min(8, Math.ceil(0.1 * intervals))
 margins ??= [cap, cap, half, half]
 const [before, after, left, right] = margins
 const columns = before + intervals + after + 1, rows = left + right + 1
 const {at, offset} = directLeg(a, b, 1)
 const nodes = []
 for (let col = 0; col < columns; col++) {
  const step = col - before
  const p = step === 0 ? a : step === intervals ? b : at(step / intervals)
  const q = at((step + 1) / intervals)
  const phi = p[1] * RAD, psi = q[1] * RAD, delta = wrap(q[0] - p[0]) * RAD
  const bearing = Math.atan2(Math.sin(delta) * Math.cos(psi),
   Math.cos(phi) * Math.sin(psi) - Math.sin(phi) * Math.cos(psi) * Math.cos(delta))
  for (let row = -left; row <= right; row++) {
   nodes.push(row === 0 ? p : offset(row * spacing / R, bearing + Math.PI / 2, [p[0] * RAD, phi]))
  }
 }
 return {columns, rows, nodes, spacing, margins, start: before * rows + left, end: (before + intervals) * rows + left}
}

// Grow only sides reached by A* before it settles the finish. Keep existing
// grid locations at the same resolution so a wider pass can reuse the terrain
// tiles and still consider the path from the narrower pass.
export function expandCorridor(corridor, frontier) {
 if (!frontier.size) return null
 const {nodes, columns, rows, margins, start, end} = corridor
 const intervals = columns - 1 - margins[0] - margins[1]
 const growth = margins.map((size, side) => frontier.has(side) ? Math.max(size, 4) : 0)
 while (growth.some(Boolean)) {
  const next = margins.map((size, side) => size + growth[side])
  if ((intervals + 1 + next[0] + next[1]) * (1 + next[2] + next[3]) <= MAX_COARSE_NODES) {
   return makeCorridor(nodes[start], nodes[end], next)
  }
  for (let side = 0; side < growth.length; side++) growth[side] = Math.floor(growth[side] / 2)
 }
 return null
}

function gridIndex(corridor, index) {
 return corridor.gridIndices?.[index] ?? index
}

export function corridorProgress(corridor, index) {
 const column = i => Math.floor(gridIndex(corridor, i) / corridor.rows)
 const start = column(corridor.start), end = column(corridor.end)
 return end === start ? 0 : Math.max(0, Math.min(1, (column(index) - start) / (end - start)))
}

function interpolateNode(corridor, col, row) {
 const {nodes, rows, columns} = corridor
 if (Number.isInteger(col) && Number.isInteger(row)) return nodes[col * rows + row]
 const left = Math.min(Math.floor(col), columns - 2), bottom = Math.min(Math.floor(row), rows - 2)
 const a = nodes[left * rows + bottom], b = nodes[(left + 1) * rows + bottom]
 const c = nodes[left * rows + bottom + 1], d = nodes[(left + 1) * rows + bottom + 1]
 const x = col - left, y = row - bottom
 const blend = (a, b, c, d) => (a * (1 - x) + b * x) * (1 - y) + (c * (1 - x) + d * x) * y
 return [
  wrap(a[0] + blend(0, wrap(b[0] - a[0]), wrap(c[0] - a[0]), wrap(d[0] - a[0]))),
  blend(a[1], b[1], c[1], d[1]),
 ]
}

// Keep one cell of the previous grid on either side of the path. Store
// only that band, even when the fine grid would span millions of nodes.
export function makeRefinementCorridor(corridor, path, minimumSpacing) {
 const base = corridor.base ?? corridor
 const pathIndices = new Map(corridor.nodes.map((point, i) => [point, gridIndex(corridor, i)]))
 const maxSubdivision = Math.min(4, Math.ceil(corridor.spacing / minimumSpacing))
 for (let subdivision = maxSubdivision; subdivision >= 2; subdivision--) {
  const rows = (corridor.rows - 1) * subdivision + 1
  const columns = (corridor.columns - 1) * subdivision + 1
  const indexByCell = new Map()
  for (const point of path) {
   const cell = pathIndices.get(point)
   const col = Math.floor(cell / corridor.rows) * subdivision
   const row = (cell % corridor.rows) * subdivision
   for (let c = Math.max(0, col - subdivision); c <= Math.min(columns - 1, col + subdivision); c++) {
    for (let r = Math.max(0, row - subdivision); r <= Math.min(rows - 1, row + subdivision); r++) {
     const index = c * rows + r
     if (!indexByCell.has(index)) indexByCell.set(index, indexByCell.size)
    }
   }
   if (indexByCell.size > MAX_REFINEMENT_NODES) break
  }
  if (indexByCell.size > MAX_REFINEMENT_NODES) continue
  const scale = (corridor.scale ?? 1) * subdivision
  const gridIndices = Array.from(indexByCell.keys())
  const nodes = gridIndices.map(cell => interpolateNode(base, Math.floor(cell / rows) / scale, (cell % rows) / scale))
  const endpoint = index => {
   const cell = gridIndex(corridor, index)
   return indexByCell.get((Math.floor(cell / corridor.rows) * rows + cell % corridor.rows) * subdivision)
  }
  return {base, scale, columns, rows, nodes, gridIndices, indexByCell, spacing: base.spacing / scale,
   start: endpoint(corridor.start), end: endpoint(corridor.end)}
 }
 return null
}

function comesFirst(a, b) {
 return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])
}

class MinHeap {
 items = []
 push(item) {
  const items = this.items
  let i = items.length
  items.push(item)
  while (i > 0) {
   const parent = (i - 1) >> 1
   if (!comesFirst(item, items[parent])) break
   items[i] = items[parent]
   i = parent
  }
  items[i] = item
 }
 pop() {
  const items = this.items, first = items[0], last = items.pop()
  if (!items.length) return first
  let i = 0
  while (2 * i + 1 < items.length) {
   let child = 2 * i + 1
   if (child + 1 < items.length && comesFirst(items[child + 1], items[child])) child++
   if (!comesFirst(items[child], last)) break
   items[i] = items[child]
   i = child
  }
  items[i] = last
  return first
 }
}

function* searchLeg(corridor, heights, grades, weights, traceEdge, frontier, sliceMs) {
 const {nodes, rows, columns, start, end, indexByCell} = corridor
 if (!Number.isFinite(heights[start]) || !Number.isFinite(heights[end])) return null

 const travelCost = distanceCost(weights)
 const terrainThreshold = doublingGrade(weights.terrain)
 const terrain = !weights.traverse && weights.terrain > 0
 let nodePenalties
 if (!traceEdge && weights.traverse) {
  nodePenalties = heights.map((height, index) => {
   const progress = corridorProgress(corridor, index)
   const reference = heights[start] * (1 - progress) + heights[end] * progress
   return Math.abs(height - reference)
  })
 } else if (!traceEdge && terrain) {
  nodePenalties = grades.map(grade => steepnessSurcharge(grade, terrainThreshold))
 }

 const costs = new Float64Array(nodes.length).fill(Infinity)
 const lengths = new Float64Array(nodes.length).fill(Infinity)
 const previous = new Int32Array(nodes.length).fill(-1)
 const settled = new Uint8Array(nodes.length)
 // Distance and net elevation change are lower bounds on the remaining
 // travel cost. Traverse has no such cost bound, but optimizes distance
 // among equal-cost paths, so distance still guides the tie-breaker.
 const estimates = new Float64Array(nodes.length).fill(NaN)
 const enqueue = (index, length, cost) => {
  let distance = estimates[index]
  if (Number.isNaN(distance)) estimates[index] = distance = groundDistance(nodes[index], nodes[end])
  const remaining = weights.traverse ? 0 : distance + weights.elevation * Math.abs(heights[index] - heights[end])
  queue.push([cost + remaining, length + distance, index, cost, length])
 }
 const queue = new MinHeap()
 costs[start] = lengths[start] = 0
 enqueue(start, 0, 0)
 let pops = 0, deadline = performance.now() + sliceMs
 while (queue.items.length) {
  if (sliceMs !== Infinity && ++pops % 32 === 0 && performance.now() >= deadline) {
   yield
   deadline = performance.now() + sliceMs
  }
  const [, , index, cost, length] = queue.pop()
  if (cost !== costs[index] || length !== lengths[index]) continue
  if (index === end) break
  settled[index] = 1
  const cell = gridIndex(corridor, index)
  const col = Math.floor(cell / rows), row = cell % rows
  if (frontier) {
   if (col === 0) frontier.add(0)
   if (col === columns - 1) frontier.add(1)
   if (row === 0) frontier.add(2)
   if (row === rows - 1) frontier.add(3)
  }
  for (let dc = -1; dc <= 1; dc++) for (let dr = -1; dr <= 1; dr++) {
   if ((!dc && !dr) || col + dc < 0 || col + dc >= columns || row + dr < 0 || row + dr >= rows) continue
   const nextCell = cell + dc * rows + dr
   const next = indexByCell ? indexByCell.get(nextCell) : nextCell
   if (next === undefined || settled[next] || cost > costs[next] || !Number.isFinite(heights[next])) continue
   const traced = traceEdge?.(index, next, undefined, costs[next] - cost)
   if (traceEdge && !traced) continue
   const distance = traced?.length ?? groundDistance(nodes[index], nodes[next])
   if (!distance) continue
   const averagePenalty = nodePenalties ? (nodePenalties[index] + nodePenalties[next]) / 2 : 0
   const change = Math.abs(heights[next] - heights[index])
   const edge = traced?.cost ?? (weights.traverse
    ? distance * averagePenalty
    : travelCost(distance, change, averagePenalty))
   const nextCost = cost + edge, nextLength = length + distance
   if (!Number.isFinite(nextCost) || nextCost > costs[next] ||
    (nextCost === costs[next] && nextLength >= lengths[next])) continue
   costs[next] = nextCost
   lengths[next] = nextLength
   previous[next] = index
   enqueue(next, nextLength, nextCost)
  }
 }
 if (previous[end] < 0) return null
 const points = []
 for (let i = end; i !== -1; i = previous[i]) points.push(nodes[i])
 return points.reverse()
}

export function findLeg(corridor, heights, grades, weights, traceEdge, frontier) {
 return searchLeg(corridor, heights, grades, weights, traceEdge, frontier, Infinity).next().value
}

export async function findLegInWorker(corridor, field, weights, traceEdge, frontier, pause, cancelled) {
 const search = searchLeg(corridor, field.heights, field.grades, weights, traceEdge, frontier, pause ? 12 : Infinity)
 for (let step = search.next(); ; step = search.next()) {
  if (step.done) return step.value
  await pause()
  if (cancelled()) return null
 }
}
