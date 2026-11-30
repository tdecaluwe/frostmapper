import {elevation} from '../terrain/elevation.js?v=planner-v1'
import {directLeg, makeCorridor, findLeg} from './routing.js?v=terrain-routing-v1'
import {refineLeg} from './refine-leg.js?v=terrain-routing-v1'

let latest, running = false
const legs = new Map()

async function terrain(corridor, cancelled) {
 const {nodes, spacing} = corridor
 const latitude = nodes[Math.floor(nodes.length / 2)][1] * Math.PI / 180
 // Sample at roughly the grid spacing and cap requests to a small region.
 const z = Math.min(15, Math.max(0, Math.ceil(Math.log2(156543 * Math.cos(latitude) / spacing))))
 const size = 256 * 2 ** z, tiles = new Map()
 const locate = ([lon, lat], collect = false) => {
  if (Math.abs(lat) > 85.05112878) return null
  const x = ((lon + 180) / 360) * size - 0.5
  const y = Math.max(0, Math.min(size - 1, (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) * size / 2 - 0.5))
  const left = Math.floor(x), top = Math.floor(y)
  const pixels = [[left, top], [left + 1, top], [left, top + 1], [left + 1, top + 1]].map(([px, py]) => {
   px = (px + size) % size
   py = Math.min(size - 1, py)
   const tx = Math.floor(px / 256), ty = Math.floor(py / 256), key = tx + '/' + ty
   if (collect && !tiles.has(key)) tiles.set(key, {tx, ty})
   return [tiles.get(key), (py % 256) * 256 + px % 256]
  })
  return {pixels, fx: x - left, fy: y - top, metersPerPixel: 156543.03392804097 * Math.cos(lat * Math.PI / 180) / 2 ** z}
 }
 const samples = nodes.map(node => locate(node, true))
 const requests = [...tiles.values()]
 if (requests.length > 64) throw Error('Terrain corridor spans too many tiles. Add an intermediate waypoint.')
 let cursor = 0
 await Promise.all(Array.from({length: Math.min(4, requests.length)}, async () => {
  while (!cancelled() && cursor < requests.length) {
   const tile = requests[cursor++]
   try { tile.data = await elevation(z, tile.tx, tile.ty) } catch {}
  }
 }))
 const heights = new Float64Array(samples.length).fill(NaN)
 const grades = new Float64Array(samples.length).fill(NaN)
 const read = sample => {
  if (!sample) return null
  const [a, b, c, d] = sample.pixels.map(([tile, index]) => tile?.data?.[index])
  const {fx, fy, metersPerPixel} = sample
  const height = (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy
  if (!Number.isFinite(height)) return null
  // Differentiate the bilinear DEM in both directions for heading-independent slope.
  const dx = (b - a) * (1 - fy) + (d - c) * fy
  const dy = (c - a) * (1 - fx) + (d - b) * fx
  return {height, grade: 100 * Math.hypot(dx, dy) / metersPerPixel}
 }
 samples.forEach((sample, i) => {
  const point = read(sample)
  if (point) {
   heights[i] = point.height
   grades[i] = point.grade
  }
 })
 // Score shortcuts inside the downloaded DEM at half-pixel spacing. Take
 // the smallest local spacing so this remains conservative at high latitude.
 const pixelSpacing = samples.reduce((min, sample) => sample ? Math.min(min, sample.metersPerPixel) : min, spacing)
 return {heights, grades, traceSpacing: pixelSpacing / 2, sample: point => read(locate(point))}
}

async function solve(job) {
 const {id, points, weights} = job, paths = [], failed = []
 const cancelled = () => latest?.id !== id
 for (let i = 0; i + 1 < points.length && !cancelled(); i++) {
  let a = points[i], b = points[i + 1]
  // Solve each pair in a stable direction so reversing the waypoints also
  // reverses the chosen path, even when the grid has multiple equal optima.
  const reverse = a[0] > b[0] || (a[0] === b[0] && a[1] > b[1])
  if (reverse) [a, b] = [b, a]
  const direct = directLeg(a, b)
  const key = JSON.stringify([a, b, weights])
  let result = legs.get(key)
  if (!result) {
   if (direct.length < 1) result = direct.points
   else {
    try {
     const corridor = makeCorridor(a, b)
     const field = await terrain(corridor, cancelled)
     if (!cancelled()) {
      const rough = findLeg(corridor, field.heights, field.grades, weights)
      if (rough) result = refineLeg(rough, field, corridor, weights)
     }
    } catch {}
   }
   if (result && !cancelled()) {
    legs.set(key, result)
    if (legs.size > 32) legs.delete(legs.keys().next().value)
   }
  }
  const path = result || direct.points
  paths.push(reverse ? path.slice().reverse() : path)
  failed.push(!result)
 }
 if (!cancelled()) self.postMessage({id, paths, failed})
}

self.onmessage = async ({data}) => {
 latest = data
 if (running) return
 running = true
 try {
  while (latest) {
   const job = latest
   try { await solve(job) } catch { if (latest === job) self.postMessage({id: job.id, error: true}) }
   if (latest === job) latest = null
  }
 } finally { running = false }
}
