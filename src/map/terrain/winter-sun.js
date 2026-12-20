export const EARTH_RADIUS = 6371008.8
export const SOLSTICE = 23.44 * Math.PI / 180
const TILE_SIZE = 256
const OUTPUT_STEP = 4
export const SUN_TILE_SIZE = TILE_SIZE / OUTPUT_STEP
const MAX_DISTANCE = 400000
const MAX_ELEVATION = 9000
const STEP_MINUTES = 10

export const SUN_BANDS = [
 {minimum:0, label:'0 h', color:[43,35,78]},
 {minimum:Number.MIN_VALUE, label:'<2 h', color:[75,62,136]},
 {minimum:120, label:'2–<4 h', color:[112,91,170]},
 {minimum:240, label:'4–<6 h', color:[166,116,173]},
 {minimum:360, label:'6–<8 h', color:[219,147,145]},
 {minimum:480, label:'8–<10 h', color:[249,188,119]},
 {minimum:600, label:'10+ h', color:[255,230,149]}
]

// Sample the geometric sun in local solar time on the hemisphere's winter
// solstice. Splitting only the daylight interval preserves the flat horizon
// duration, even just south of the Arctic Circle or north of the Antarctic Circle.
export function winterSun(latitude) {
 const declination = latitude < 0 ? SOLSTICE : -SOLSTICE
 const sinLat = Math.sin(latitude), cosLat = Math.cos(latitude)
 const sinDec = Math.sin(declination), cosDec = Math.cos(declination)
 const horizon = -Math.tan(latitude) * Math.tan(declination)
 if (horizon >= 1) return {minutes:0, directions:[]}
 const limit = Math.acos(horizon), minutes = limit * 1440 / Math.PI
 const count = Math.ceil(minutes / STEP_MINUTES)
 const directions = Array.from({length:count}, (_, index) => {
  const hour = limit * (2 * (index + .5) / count - 1)
  const east = -cosDec * Math.sin(hour)
  const north = cosLat * sinDec - sinLat * cosDec * Math.cos(hour)
  const up = sinLat * sinDec + cosLat * cosDec * Math.cos(hour)
  const horizontal = Math.hypot(east, north)
  return {east:east / horizontal, north:north / horizontal, rise:up / horizontal}
 })
 return {minutes, directions}
}

const wrap = (x, period) => ((x % period) + period) % period
const terrainHeight = height => Math.max(0, height)

// `pause` (a pool job's ctx.yield) ends a step between bands of rows.
export async function terrainRayTile(z, x, y, elevation, sunlight, pause = async () => {}) {
 const tiles = new Map(), world = TILE_SIZE * 2 ** z
 const firstPixel = wrap(x, 2 ** z) * TILE_SIZE + 2.5
 function tile(level, column, row) {
  const wrapped = wrap(column, 2 ** level), key = `${level}/${wrapped}/${row}`
  if (!tiles.has(key)) tiles.set(key, {level, column:wrapped, row})
  return tiles.get(key)
 }

 const rows = []
 for (let row = 0; row < SUN_TILE_SIZE; row++) {
  if (row % SETUP_ROWS_PER_STEP === 0) await pause()
  const pixelY = y * TILE_SIZE + row * OUTPUT_STEP + 2.5
  const latitude = Math.atan(Math.sinh(Math.PI * (1 - 2 * pixelY / world)))
  const sinLat = Math.sin(latitude), cosLat = Math.cos(latitude)
  const sun = sunlight(latitude, pixelY)
  const spacing = 2 * Math.PI * EARTH_RADIUS * cosLat / world
  const rays = sun.directions.map(({east, north, rise}) => {
   const steps = []
   let level = z, scale = 1
   for (let distance = .75 * spacing; distance <= MAX_DISTANCE; distance += .75 * spacing * scale) {
    // At distance, use a coarser level of the same global terrain pyramid.
    if (level > 0 && distance >= 48 * spacing * scale) {
     level--
     scale *= 2
    }
    const arc = distance / EARTH_RADIUS, sinArc = Math.sin(arc), cosArc = Math.cos(arc)
    // An obstacle with this radius multiplier just touches the solar ray.
    const multiplier = 1 / (cosArc - rise * sinArc)
    if (multiplier <= 0 || EARTH_RADIUS * (multiplier - 1) > MAX_ELEVATION) break
    const sinTarget = sinLat * cosArc + cosLat * sinArc * north
    const targetY = Math.floor(world / scale * (.5 - Math.atanh(sinTarget) / (2 * Math.PI)))
    if (targetY < 0 || targetY >= world / scale) continue
    const deltaLongitude = Math.atan2(east * sinArc * cosLat, cosArc - sinLat * sinTarget)
    const start = (firstPixel + deltaLongitude * world / (2 * Math.PI)) / scale
    const stride = OUTPUT_STEP / scale
    const leftColumn = Math.floor(start / TILE_SIZE)
    const rightColumn = Math.floor((start + (SUN_TILE_SIZE - 1) * stride) / TILE_SIZE)
    const tileRow = Math.floor(targetY / TILE_SIZE)
    const left = tile(level, leftColumn, tileRow)
    const right = rightColumn === leftColumn ? left : tile(level, rightColumn, tileRow)
    steps.push({left, right, start:start - leftColumn * TILE_SIZE, stride,
     offset:(targetY % TILE_SIZE) * TILE_SIZE, multiplier, sinArc, cosArc,
     curvature:EARTH_RADIUS * (multiplier - 1)})
   }
   return steps
  })
  rows.push({...sun, rays})
 }

 const center = rows.some(row => row.rays.length) ? tile(z, x, y) : null
 // The worker shares a bounded elevation loader across its tile jobs.
 const loads = await Promise.allSettled([...tiles.values()].map(async entry => {
  entry.heights = await elevation(entry.level, entry.column, entry.row)
 }))
 const failed = loads.find(load => load.status === 'rejected')
 if (failed) throw failed.reason

 return {rows, center:center?.heights}
}

export function receiverHeight(center, row, col) {
 return terrainHeight(center[(row * OUTPUT_STEP + 2) * TILE_SIZE + col * OUTPUT_STEP + 2])
}

const ROWS_PER_STEP = 2, SETUP_ROWS_PER_STEP = 4
export async function winterSunTile(z, x, y, elevation, pause = async () => {}) {
 const {rows, center} = await terrainRayTile(z, x, y, elevation, winterSun, pause)
 const result = new Float32Array(SUN_TILE_SIZE ** 2)
 const heights = new Float32Array(SUN_TILE_SIZE)
 const lit = new Uint8Array(SUN_TILE_SIZE), unknown = new Uint8Array(SUN_TILE_SIZE)
 const visibility = new Uint8Array(SUN_TILE_SIZE)
 for (let row = 0; row < SUN_TILE_SIZE; row++) {
  if (row % ROWS_PER_STEP === 0) await pause()
  const {minutes, rays} = rows[row]
  if (!rays.length) continue
  lit.fill(0)
  for (let col = 0; col < SUN_TILE_SIZE; col++) {
   heights[col] = receiverHeight(center, row, col)
   unknown[col] = !Number.isFinite(heights[col])
  }
  for (const steps of rays) {
   // Each ray step crosses the same DEM row for every receiver in this row.
   // Keep its two tile lookups outside the per-receiver loop.
   const clear = 0, missing = 1, shaded = 2
   visibility.fill(clear)
   let remaining = SUN_TILE_SIZE
   for (const {left, right, start, stride, offset, multiplier, curvature} of steps) {
    const leftHeights = left.heights, rightHeights = right.heights
    for (let col = 0; col < SUN_TILE_SIZE; col++) {
     if (visibility[col] === shaded) continue
     const pixel = Math.floor(start + col * stride)
     const sample = pixel < TILE_SIZE ? leftHeights[offset + pixel] : rightHeights[offset + pixel - TILE_SIZE]
     if (!Number.isFinite(sample)) visibility[col] = missing
     else if (sample > heights[col] * multiplier + curvature) {
      visibility[col] = shaded
      remaining--
     }
    }
    if (!remaining) break
   }
   for (let col = 0; col < SUN_TILE_SIZE; col++) {
    if (visibility[col] === clear) lit[col]++
    if (visibility[col] === missing) unknown[col] = 1
   }
  }
  for (let col = 0; col < SUN_TILE_SIZE; col++) {
   result[row * SUN_TILE_SIZE + col] = unknown[col] ? NaN : minutes * lit[col] / rays.length
  }
 }
 return result
}

export function paintWinterSun(minutes, bands=SUN_BANDS) {
 const pixels = new Uint8ClampedArray(minutes.length * 4)
 for (let i = 0; i < minutes.length; i++) {
  if (!Number.isFinite(minutes[i])) continue
  const band = bands.findLast(band => minutes[i] >= band.minimum)
  pixels.set(band.color, i * 4)
  pixels[i * 4 + 3] = 255
 }
 return pixels
}
