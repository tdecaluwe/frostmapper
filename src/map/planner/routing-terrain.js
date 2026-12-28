// Smooth only the terrain cells a fine routing corridor can sample. Each
// block carries the same halo as a full smoothed tile, including at seams.
import {smoothingSteps} from '../terrain/smoothing.js?v=scheduler-v1'
import {groundSpacing, padHeights, SLOPE_HALO} from '../terrain/slope.js?v=scheduler-v1'
import {decodeTerrarium, elevationFromSource, sourceKeyOf} from '../terrain/elevation.js?v=scheduler-v1'

export const ROUTING_BLOCK = 32
const TILE = 256
const BLOCKS = TILE / ROUTING_BLOCK
const HALO = SLOPE_HALO
const neighbours = [-1, 0, 1].flatMap(dy => [-1, 0, 1].map(dx => [dx, dy]))

// Keep the source image shared while its four elevation quadrants and their
// halos are being requested. Each route owns its in-flight loads.
export function createRoutingElevation(ctx) {
 const sources = new Map(), pending = new Map(), heights = new Map()
 const remember = (cache, key, value, limit) => {
  cache.delete(key)
  cache.set(key, value)
  if (cache.size > limit) cache.delete(cache.keys().next().value)
  return value
 }
 async function source(key, z, x, y) {
  if (sources.has(key)) return remember(sources, key, sources.get(key), 16)
  let loading = pending.get(key)
  if (!loading) {
   loading = (async () => {
    const {png, key: resolved} = await ctx.request('elevation-tile', {z, x, y, owner: 'routing'})
    const pixels = await decodeTerrarium(png, {wait: ctx.wait})
    return remember(sources, key, {pixels, resolved}, 16)
   })().finally(() => pending.delete(key))
   pending.set(key, loading)
  }
  return loading
 }
 return async (z, x, y) => {
  const width = 2 ** z
  x = ((x % width) + width) % width
  y = Math.max(0, Math.min(width - 1, y))
  const key = `${z}/${x}/${y}`
  if (heights.has(key)) return remember(heights, key, heights.get(key), 64)
  const {pixels, resolved} = await source(sourceKeyOf(z, x, y), z, x, y)
  const cached = heights.get(key)
  return cached ?? remember(heights, key, elevationFromSource(pixels, resolved, z, x, y), 64)
 }
}

export function collectRoutingBlocks(tiles, samples, spacing, size) {
 // Cover each segment between adjacent nodes and the pixels needed by
 // bilinear interpolation. This also gives the route smoother some room.
 for (const sample of samples) {
  if (!sample) continue
  const pad = Math.ceil(1.5 * spacing / sample.metersPerPixel) + 2
  const {left, top} = sample
  for (let y = Math.max(0, Math.floor((top - pad) / ROUTING_BLOCK));
   y <= Math.min(size / ROUTING_BLOCK - 1, Math.floor((top + pad) / ROUTING_BLOCK)); y++) {
   for (let x = Math.floor((left - pad) / ROUTING_BLOCK);
    x <= Math.floor((left + pad) / ROUTING_BLOCK); x++) {
    const wx = ((x * ROUTING_BLOCK) % size + size) % size
    const py = y * ROUTING_BLOCK
    const tile = tiles.get(`${Math.floor(wx / TILE)}/${Math.floor(py / TILE)}`)
    if (tile) (tile.blocks ??= new Set()).add((y % BLOCKS) * BLOCKS + (wx % TILE) / ROUTING_BLOCK)
   }
  }
 }
}

export async function routingField(z, x, y, blocks, loadTile, pause, schedule) {
 const edge = new Set()
 for (const block of blocks) {
  const col = block % BLOCKS, row = Math.floor(block / BLOCKS)
  for (const [dx, dy] of neighbours) {
   if ((!dx || col === (dx < 0 ? 0 : BLOCKS - 1)) && (!dy || row === (dy < 0 ? 0 : BLOCKS - 1)))
    edge.add((dy + 1) * 3 + dx + 1)
  }
 }
 const tiles = await Promise.all(neighbours.map(([dx, dy], i) => {
  if (!dx && !dy) return loadTile(z, x, y)
  if (!edge.has(i) || y + dy < 0 || y + dy >= 2 ** z) return null
  return loadTile(z, x + dx, y + dy).catch(error => {
   if (error?.name === 'AbortError') throw error
   return null
  })
 }))
 if (schedule) {
  const output = await schedule(padHeights(tiles), z, y, blocks)
  if (output) return output
 }
 return computeRoutingField(padHeights(tiles), z, y, blocks, pause)
}

export async function computeRoutingField(input, z, y, blocks, pause) {
 const stride = TILE + 2 * HALO
 const n = ROUTING_BLOCK + 2 * HALO
 const heights = new Float32Array(TILE * TILE).fill(NaN)
 const grades = new Float32Array(TILE * TILE).fill(NaN)
 const spacing = Float32Array.from({length: stride}, (_, row) => groundSpacing(z, y * TILE + row - HALO))
 const window = new Float32Array(n * n)
 let nextYield = performance.now() + 10
 for (const block of blocks) {
  const left = block % BLOCKS * ROUTING_BLOCK, top = Math.floor(block / BLOCKS) * ROUTING_BLOCK
  for (let row = 0; row < n; row++) {
   const offset = (top + row) * stride + left
   window.set(input.subarray(offset, offset + n), row * n)
  }
  const generator = smoothingSteps(window, n, spacing.subarray(top, top + n))
  let step = generator.next()
  while (!step.done) {
   if (pause && performance.now() >= nextYield) {
    await pause()
    nextYield = performance.now() + 10
   }
   step = generator.next()
  }
  const smoothed = step.value
  for (let row = 0; row < ROUTING_BLOCK; row++) {
   const scale = 1 / (8 * spacing[top + row + HALO])
   for (let col = 0; col < ROUTING_BLOCK; col++) {
    const i = (top + row) * TILE + left + col
    const p = (row + HALO) * n + col + HALO
    const a = smoothed[p-n-1], b = smoothed[p-n], c = smoothed[p-n+1]
    const d = smoothed[p-1], e = smoothed[p+1]
    const f = smoothed[p+n-1], g = smoothed[p+n], h = smoothed[p+n+1]
    heights[i] = smoothed[p]
    grades[i] = Math.hypot((c+2*e+h)-(a+2*d+f), (f+2*g+h)-(a+2*b+c)) * scale
   }
  }
 }
 return {heights, grades}
}

export function createTerrainWorkers(ctx) {
 if (!globalThis.Worker || (globalThis.navigator?.hardwareConcurrency ?? 2) < 4) return null
 const lanes = []
 let serial = 0, disabled = false
 const dispose = () => {
  disabled = true
  for (const {worker, active} of lanes) {
   worker.terminate()
   for (const {resolve} of active.values()) resolve(null)
   active.clear()
  }
 }
 const schedule = (input, z, y, blocks) => {
  if (disabled) return null
  try {
   if (!lanes.length) for (let i = 0; i < 2; i++) {
    const worker = new Worker(new URL('./routing-smoothing-worker.js?v=parallel-route-v1', import.meta.url), {type: 'module'})
    const active = new Map()
    const slot = {worker, active, work: 0}
    lanes.push(slot)
    worker.onerror = worker.onmessageerror = dispose
    worker.onmessage = ({data: {id, output}}) => {
     const task = active.get(id)
     if (!task) return
     active.delete(id)
     slot.work -= task.work
     task.resolve(output)
    }
   }
   const lane = lanes.reduce((best, next) => best.work <= next.work ? best : next)
   const id = ++serial
   const work = blocks?.size ?? 64
   lane.work += work
   const promise = new Promise(resolve => lane.active.set(id, {resolve, work}))
   lane.worker.postMessage({id, input, z, y, blocks}, blocks ? [input.buffer] : [])
   return ctx.wait(promise)
  } catch {
   dispose()
   return null
  }
 }
 return {schedule, dispose}
}
