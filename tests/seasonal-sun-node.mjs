import assert from 'node:assert/strict'
import {test} from 'node:test'
import {paintSeasonalLoss, seasonalDaylight, seasonalSunTile} from '../src/map/terrain/seasonal-sun.js'
import {SUN_TILE_SIZE} from '../src/map/terrain/winter-sun.js'

const radians = degrees => degrees * Math.PI / 180

test('seasonal sector tables conserve daylight and distinguish hemispheres', () => {
 for (const latitude of [0, 38, 60, -60, 85, -85]) {
  const {directions} = seasonalDaylight(radians(latitude))
  assert.ok(Math.abs(directions.reduce((sum, direction) => sum + direction.loss.at(-1), 0) - 1) < 1e-6)
  for (const {loss, north} of directions) {
   assert.equal(loss[0], 0)
   assert.ok(loss.every((value, index) => !index || value >= loss[index - 1]))
   assert.equal(Math.sign(north), latitude < 0 ? 1 : -1)
  }
 }
})

test('analytic sector integrals agree with direct time sampling', () => {
 const latitude = radians(60), threshold = radians(12)
 const {directions} = seasonalDaylight(latitude)
 const actual = directions.map(direction => direction.loss[24])
 const reference = new Float64Array(36)
 let daylight = 0
 for (let season = 0; season < 256; season++) {
  const longitude = Math.PI * (1 + (season + .5) / 256)
  const delta = Math.asin(Math.sin(radians(23.44)) * Math.sin(longitude))
  const weight = (1 + .0167 * Math.cos(longitude - radians(282.9))) ** -2
  for (let step = 0; step < 1440; step++) {
   const hour = 2 * Math.PI * ((step + .5) / 1440 - .5)
   const east = -Math.sin(hour) * Math.cos(delta)
   const north = Math.cos(latitude) * Math.sin(delta) - Math.sin(latitude) * Math.cos(delta) * Math.cos(hour)
   const up = Math.sin(latitude) * Math.sin(delta) + Math.cos(latitude) * Math.cos(delta) * Math.cos(hour)
   if (up <= 0) continue
   daylight += weight
   if (up >= Math.sin(threshold)) continue
   const sector = Math.floor(Math.atan2(Math.abs(east), -north) / radians(5))
   reference[2 * sector + (east > 0 ? 1 : 0)] += weight
  }
 }
 for (let index = 0; index < actual.length; index++) {
  assert.ok(Math.abs(actual[index] - reference[index] / daylight) < .0004, `sector ${index}`)
 }
})

test('seasonal terrain shade crosses tile edges and flat terrain loses no sun', async () => {
 const [z,x,y] = [11,1077,614]
 const flat = new Float32Array(256 ** 2)
 const ridge = new Float32Array(256 ** 2).fill(2000)
 const clear = await seasonalSunTile(z,x,y,() => flat)
 const shaded = await seasonalSunTile(z,x,y,(level,col,row) => level === z && col === x && row === y + 1 ? ridge : flat)
 assert.ok(clear.every(value => value === 0))
 const lastRowCenter = SUN_TILE_SIZE * (SUN_TILE_SIZE - 1) + SUN_TILE_SIZE / 2
 assert.ok(shaded[lastRowCenter] > .95)
 assert.ok(shaded[SUN_TILE_SIZE / 2] < shaded[lastRowCenter])
})

test('seasonal loss is black with linear opacity capped at 80% and transparent missing values', () => {
 const pixels = paintSeasonalLoss([NaN, -1, 0, .25, .5, .75, .8, .9, 1])
 assert.deepEqual([...pixels], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 64, 0, 0, 0, 128, 0, 0, 0, 191, 0, 0, 0, 204, 0, 0, 0, 204, 0, 0, 0, 204])
})
