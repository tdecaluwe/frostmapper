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

class MinHeap {
 items = []
 push(item) {
  const items = this.items
  let i = items.length
  items.push(item)
  while (i > 0) {
   const parent = (i - 1) >> 1
   if (items[parent][0] <= item[0]) break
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
   if (child + 1 < items.length && items[child + 1][0] < items[child][0]) child++
   if (items[child][0] >= last[0]) break
   items[i] = items[child]
   i = child
  }
  items[i] = last
  return first
 }
}

export function findLeg(corridor, heights, weights) {
 const {nodes, rows, columns, start, end} = corridor
 if (!Number.isFinite(heights[start]) || !Number.isFinite(heights[end])) return null
 const costs = new Float64Array(nodes.length).fill(Infinity)
 const previous = new Int32Array(nodes.length).fill(-1)
 const queue = new MinHeap()
 costs[start] = 0
 queue.push([0, start])
 while (queue.items.length) {
  const [cost, index] = queue.pop()
  if (cost !== costs[index]) continue
  if (index === end) break
  const col = Math.floor(index / rows), row = index % rows
  for (let dc = -1; dc <= 1; dc++) for (let dr = -1; dr <= 1; dr++) {
   if ((!dc && !dr) || col + dc < 0 || col + dc >= columns || row + dr < 0 || row + dr >= rows) continue
   const next = index + dc * rows + dr
   if (!Number.isFinite(heights[next])) continue
   const distance = groundDistance(nodes[index], nodes[next])
   if (!distance) continue
   const change = heights[next] - heights[index]
   // The tiny distance term breaks ties on completely flat terrain.
   const edge = (weights.distance + 1e-6) * distance + weights.gain * Math.max(change, 0)
    + weights.steepness * (change / distance) ** 2 * distance
   if (cost + edge >= costs[next]) continue
   costs[next] = cost + edge
   previous[next] = index
   queue.push([costs[next], next])
  }
 }
 if (previous[end] < 0) return null
 const points = []
 for (let i = end; i !== -1; i = previous[i]) points.push(nodes[i])
 return points.reverse()
}
