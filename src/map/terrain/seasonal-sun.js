import {EARTH_RADIUS, SOLSTICE, SUN_TILE_SIZE, receiverHeight, terrainRayTile} from './winter-sun.js?v=seasonal-sun-v1'

export const ALTITUDE_STEPS = 180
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
export function seasonalDaylight(latitude, {seasonSteps=SEASON_STEPS, azimuthDegrees=5}={}) {
 const SECTORS = Math.round(90 / azimuthDegrees)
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
  for (const sign of [-1,1]) {
   const index = 2 * sector + (sign > 0 ? 1 : 0)
   directions.push({index, east:sign * Math.sin(azimuth), north, rise:0, loss})
  }
 }
 return {directions}
}

const latitudeCache = new Map()
function daylightForRow(latitude) {
 if (!latitudeCache.has(latitude)) {
  latitudeCache.set(latitude, seasonalDaylight(latitude))
  if (latitudeCache.size > 192) latitudeCache.delete(latitudeCache.keys().next().value)
 }
 return latitudeCache.get(latitude)
}

export async function seasonalSunTile(z, x, y, elevation) {
 const {rows, center} = await terrainRayTile(z, x, y, elevation, daylightForRow)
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
