import {elevation} from '../terrain/elevation.js?v=planner-v1'
import {directLeg, makeCorridor, findLeg} from './routing.js?v=planner-v1'

let latest, running = false
const legs = new Map()

async function terrain(corridor, cancelled) {
 const {nodes, spacing} = corridor
 const latitude = nodes[Math.floor(nodes.length / 2)][1] * Math.PI / 180
 // Sample at roughly the grid spacing and cap requests to a small region.
 const z = Math.min(15, Math.max(0, Math.ceil(Math.log2(156543 * Math.cos(latitude) / spacing))))
 const size = 256 * 2 ** z, tiles = new Map()
 const samples = nodes.map(([lon, lat]) => {
  if (Math.abs(lat) > 85.05112878) return null
  const x = ((lon + 180) / 360) * size - 0.5
  const y = Math.max(0, Math.min(size - 1, (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) * size / 2 - 0.5))
  const left = Math.floor(x), top = Math.floor(y)
  const pixels = [[left, top], [left + 1, top], [left, top + 1], [left + 1, top + 1]].map(([px, py]) => {
   px = (px + size) % size
   py = Math.min(size - 1, py)
   const tx = Math.floor(px / 256), ty = Math.floor(py / 256), key = tx + '/' + ty
   if (!tiles.has(key)) tiles.set(key, {tx, ty})
   return [tiles.get(key), (py % 256) * 256 + px % 256]
  })
  return {pixels, fx: x - left, fy: y - top}
 })
 const requests = [...tiles.values()]
 if (requests.length > 64) throw Error('Terrain corridor spans too many tiles. Add an intermediate waypoint.')
 let cursor = 0
 await Promise.all(Array.from({length: Math.min(4, requests.length)}, async () => {
  while (!cancelled() && cursor < requests.length) {
   const tile = requests[cursor++]
   try { tile.data = await elevation(z, tile.tx, tile.ty) } catch {}
  }
 }))
 return samples.map(sample => {
  if (!sample) return NaN
  const [a, b, c, d] = sample.pixels.map(([tile, index]) => tile.data?.[index])
  const {fx, fy} = sample
  return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy
 })
}

async function solve(job) {
 const {id, points, weights} = job, paths = [], failed = []
 const cancelled = () => latest?.id !== id
 for (let i = 0; i + 1 < points.length && !cancelled(); i++) {
  const a = points[i], b = points[i + 1], direct = directLeg(a, b)
  const key = JSON.stringify([a, b, weights])
  let result = legs.get(key)
  if (!result) {
   if (direct.length < 1) result = direct.points
   else {
    try {
     const corridor = makeCorridor(a, b)
     result = findLeg(corridor, await terrain(corridor, cancelled), weights)
    } catch {}
   }
   if (result && !cancelled()) {
    legs.set(key, result)
    if (legs.size > 32) legs.delete(legs.keys().next().value)
   }
  }
  paths.push(result || direct.points)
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
