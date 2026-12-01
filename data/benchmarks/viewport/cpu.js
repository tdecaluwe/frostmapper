// Frostmapper seasonal solver, parameterized for this benchmark.
export const EARTH_RADIUS = 6371008.8
export const SOLSTICE = 23.44 * Math.PI / 180
const TILE_SIZE = 256
const OUTPUT_STEP = 4
export const SUN_TILE_SIZE = TILE_SIZE / OUTPUT_STEP
const MAX_DISTANCE = 400000
const MAX_ELEVATION = 9000
const wrap = (x, period) => ((x % period) + period) % period
const terrainHeight = height => Math.max(0, height)

async function terrainRayTile(z, x, y, elevation, sunlight) {
 const tiles = new Map(), world = TILE_SIZE * 2 ** z
 const firstPixel = wrap(x, 2 ** z) * TILE_SIZE + 2.5
 function tile(level, column, row) {
  const wrapped = wrap(column, 2 ** level), key = `${level}/${wrapped}/${row}`
  if (!tiles.has(key)) tiles.set(key, {level, column:wrapped, row})
  return tiles.get(key)
 }

 const rows = Array.from({length:SUN_TILE_SIZE}, (_, row) => {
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
  return {...sun, rays}
 })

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


const ALTITUDE_STEPS = 180
const SEASON_STEPS = 64
const ECCENTRICITY = .0167
const PERIHELION = 282.9 * Math.PI / 180
const radiansToBin = ALTITUDE_STEPS * 2 / Math.PI
const sinAltitudes = Array.from({length:ALTITUDE_STEPS + 1}, (_, bin) => Math.sin(bin / radiansToBin))

export const SHADE_BANDS = [
 {minimum:0, label:'0–<10%', color:[255,230,149]},
 {minimum:.1, label:'10–<25%', color:[249,188,119]},
 {minimum:.25, label:'25–<50%', color:[219,147,145]},
 {minimum:.5, label:'50–<75%', color:[166,116,173]},
 {minimum:.75, label:'75–<90%', color:[112,91,170]},
 {minimum:.9, label:'90–100%', color:[43,35,78]}
]

const acos = value => Math.acos(Math.max(-1, Math.min(1, value)))

// Integrate local solar hour angle analytically within each sector. Only
// solar longitude (the position in the season) needs numerical quadrature.
export function seasonalDaylight(latitude, spacing=5) {
 const seasonSteps = SEASON_STEPS
 const SECTORS = Math.round(90 / spacing)
 const SECTOR_ARC = Math.PI / (2 * SECTORS)
 const phi = Math.abs(latitude), sinLat = Math.sin(phi), cosLat = Math.cos(phi)
 const tables = Array.from({length:SECTORS}, () => new Float64Array(ALTITUDE_STEPS + 1))
 const sectorEdges = Array.from({length:SECTORS}, (_, i) => {
  const bearing = (i + 1) * SECTOR_ARC
  const x = Math.cos(bearing), y = sinLat * Math.sin(bearing)
  return {phase:Math.atan2(y,x), scale:cosLat * Math.sin(bearing) / Math.hypot(x,y)}
 })
 const winterLongitude = latitude < 0 ? Math.PI / 2 : 3 * Math.PI / 2
 let total = 0

 for (let i = 0; i < seasonSteps; i++) {
  const longitude = winterLongitude + Math.PI * ((i + .5) / seasonSteps - .5)
  const declination = -Math.asin(Math.sin(SOLSTICE) * Math.cos(longitude - winterLongitude))
  const sinDec = Math.sin(declination), cosDec = Math.cos(declination)
  const horizon = -Math.tan(phi) * Math.tan(declination)
  if (horizon >= 1) continue
  const sunset = acos(horizon)
  // Kepler's second law weights equal intervals of longitude by time.
  const weight = (1 + ECCENTRICITY * Math.cos(longitude - PERIHELION)) ** -2
  const upOffset = sinLat * sinDec, upScale = cosLat * cosDec
  const aboveUntil = sinAltitudes.map(sinAlt => acos((sinAlt - upOffset) / upScale))
  total += sunset * weight
  let start = 0
  for (let sector = 0; sector < SECTORS && start < sunset; sector++) {
   const {phase, scale} = sectorEdges[sector]
   const edge = phase + Math.asin(Math.min(1, -Math.tan(declination) * scale))
   const end = sector === SECTORS - 1 ? sunset : Math.min(sunset, edge)
   const table = tables[sector]
   for (let bin = 1; bin <= ALTITUDE_STEPS; bin++) {
    table[bin] += Math.max(0, end - Math.max(start, aboveUntil[bin])) * weight
   }
   start = end
  }
 }
 const directions = []
 for (let sector = 0; sector < SECTORS; sector++) {
  const table = tables[sector]
  if (!table[ALTITUDE_STEPS]) continue
  const azimuth = (sector + .5) * SECTOR_ARC
  const north = Math.cos(azimuth) * (latitude < 0 ? 1 : -1)
  // The two sides of solar noon have equal duration at each declination.
  const loss = Float32Array.from(table, value=>value / (2 * total))
  for (const sign of [-1,1]) directions.push({east:sign * Math.sin(azimuth), north, rise:0, loss})
 }
 return {directions}
}

const latitudeCache = new Map()
function daylightForRow(latitude, spacing) {
 const key = latitude + "/" + spacing
 if (!latitudeCache.has(key)) {
  latitudeCache.set(key, seasonalDaylight(latitude, spacing))
  if (latitudeCache.size > 192) latitudeCache.delete(latitudeCache.keys().next().value)
 }
 return latitudeCache.get(key)
}

export async function seasonalSunTile(z, x, y, elevation, spacing) {
 const {rows, center} = await terrainRayTile(z, x, y, elevation, latitude => daylightForRow(latitude, spacing))
 const result = new Float32Array(SUN_TILE_SIZE ** 2)
 const height = new Float32Array(SUN_TILE_SIZE)
 const horizon = new Float64Array(SUN_TILE_SIZE)
 const missing = new Uint8Array(SUN_TILE_SIZE)
 for (let row = 0; row < SUN_TILE_SIZE; row++) {
  const {directions, rays} = rows[row]
  if (!rays.length) {
   result.fill(NaN, row * SUN_TILE_SIZE, (row + 1) * SUN_TILE_SIZE)
   continue
  }
  for (let col = 0; col < SUN_TILE_SIZE; col++) height[col] = receiverHeight(center, row, col)
  for (let direction = 0; direction < rays.length; direction++) {
   horizon.fill(0)
   missing.fill(0)
   for (const {left, right, start, stride, offset, sinArc, cosArc} of rays[direction]) {
    const leftHeights = left.heights, rightHeights = right.heights
    for (let col = 0; col < SUN_TILE_SIZE; col++) {
     const pixel = Math.floor(start + col * stride)
     const sample = pixel < 256 ? leftHeights[offset + pixel] : rightHeights[offset + pixel - 256]
     if (!Number.isFinite(sample)) {
      missing[col] = 1
      continue
     }
     const radius = EARTH_RADIUS + Math.max(0, sample)
     const slope = (radius * cosArc - EARTH_RADIUS - height[col]) / (radius * sinArc)
     horizon[col] = Math.max(horizon[col], slope)
    }
   }
   const {loss} = directions[direction]
   for (let col = 0; col < SUN_TILE_SIZE; col++) {
    const index = row * SUN_TILE_SIZE + col
    const threshold = Math.atan(horizon[col]) * radiansToBin
    const lower = Math.floor(threshold)
    const upper = Math.min(ALTITUDE_STEPS, lower + 1)
    const fraction = loss[lower] + (loss[upper] - loss[lower]) * (threshold - lower)
    if (!Number.isFinite(height[col]) || (missing[col] && fraction < loss[ALTITUDE_STEPS])) result[index] = NaN
    else result[index] += fraction
   }
  }
 }
 for (let i = 0; i < result.length; i++) result[i] = Math.min(1, result[i])
 return result
}
