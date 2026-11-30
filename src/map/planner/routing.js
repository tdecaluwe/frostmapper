import {doublingGrade, steepnessSurcharge} from './cost.js?v=route-cost-v1'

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
 const points = Array.from({length: steps + 1}, (_, i) => offset(angle * i / steps, bearing))
 points[0] = a
 points[steps] = b
 return {points, length: angle * R, offset}
}

export function makeCorridor(a, b) {
 const length = directLeg(a, b, 1).length
 const columns = Math.max(2, Math.min(96, Math.ceil(length / 40))) + 1
 const {points, offset} = directLeg(a, b, columns - 1)
 const spacing = length / (columns - 1)
 const half = Math.max(1, Math.min(24, Math.ceil(0.3 * (columns - 1))))
 const rows = 2 * half + 1
 const nodes = []
 for (let col = 0; col < columns; col++) {
  const p = points[col]
  const q = points[col === columns - 1 ? col - 1 : col + 1]
  const phi = p[1] * RAD, psi = q[1] * RAD, delta = wrap(q[0] - p[0]) * RAD
  const bearing = Math.atan2(Math.sin(delta) * Math.cos(psi),
   Math.cos(phi) * Math.sin(psi) - Math.sin(phi) * Math.cos(psi) * Math.cos(delta))
  for (let row = -half; row <= half; row++) {
   nodes.push(row === 0 ? p : offset(row * spacing / R, bearing + (col === columns - 1 ? -1 : 1) * Math.PI / 2, [p[0] * RAD, phi]))
  }
 }
 return {columns, rows, nodes, spacing, start: half, end: (columns - 1) * rows + half}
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

export function findLeg(corridor, heights, grades, weights) {
 const {nodes, rows, columns, start, end} = corridor
 if (!Number.isFinite(heights[start]) || !Number.isFinite(heights[end])) return null

 const trackThreshold = doublingGrade(weights.track)
 const terrainThreshold = doublingGrade(weights.terrain)
 const terrain = !weights.traverse && weights.terrain > 0
 let nodePenalties
 if (weights.traverse) {
  nodePenalties = heights.map((height, index) => {
   const progress = Math.floor(index / rows) / (columns - 1)
   const reference = heights[start] * (1 - progress) + heights[end] * progress
   return Math.abs(height - reference)
  })
 } else if (terrain) {
  nodePenalties = grades.map(grade => steepnessSurcharge(grade, terrainThreshold))
 }

 const costs = new Float64Array(nodes.length).fill(Infinity)
 const lengths = new Float64Array(nodes.length).fill(Infinity)
 const previous = new Int32Array(nodes.length).fill(-1)
 const queue = new MinHeap()
 costs[start] = lengths[start] = 0
 queue.push([0, 0, start])
 while (queue.items.length) {
  const [cost, length, index] = queue.pop()
  if (cost !== costs[index] || length !== lengths[index]) continue
  if (index === end) break
  const col = Math.floor(index / rows), row = index % rows
  for (let dc = -1; dc <= 1; dc++) for (let dr = -1; dr <= 1; dr++) {
   if ((!dc && !dr) || col + dc < 0 || col + dc >= columns || row + dr < 0 || row + dr >= rows) continue
   const next = index + dc * rows + dr
   if (!Number.isFinite(heights[next])) continue
   const distance = groundDistance(nodes[index], nodes[next])
   if (!distance) continue
   const averagePenalty = nodePenalties ? (nodePenalties[index] + nodePenalties[next]) / 2 : 0
   const change = Math.abs(heights[next] - heights[index])
   const edge = weights.traverse
    ? distance * averagePenalty
    : distance * (1 + averagePenalty + steepnessSurcharge(100 * change / distance, trackThreshold))
       + weights.elevation * change
   const nextCost = cost + edge, nextLength = length + distance
   if (!Number.isFinite(nextCost) || nextCost > costs[next] ||
    (nextCost === costs[next] && nextLength >= lengths[next])) continue
   costs[next] = nextCost
   lengths[next] = nextLength
   previous[next] = index
   queue.push([nextCost, nextLength, next])
  }
 }
 if (previous[end] < 0) return null
 const points = []
 for (let i = end; i !== -1; i = previous[i]) points.push(nodes[i])
 return points.reverse()
}
