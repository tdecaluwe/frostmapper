import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createElevationLoader} from '../src/map/terrain/elevation.js'
import {paintWinterSun, SUN_BANDS, SUN_TILE_SIZE, winterSun, winterSunTile} from '../src/map/terrain/winter-sun.js'

const radians = degrees => degrees * Math.PI / 180
const flat = new Float32Array(256 ** 2)
const ridge = new Float32Array(256 ** 2).fill(2000)
const latitude = (z, pixelY) => Math.atan(Math.sinh(Math.PI * (1 - 2 * pixelY / (256 * 2 ** z))))

test('geometric daylight uses each hemisphere’s winter solstice', () => {
 assert.equal(winterSun(0).minutes, 720)
 const north = winterSun(radians(60)), south = winterSun(radians(-60))
 assert.equal(north.minutes, south.minutes)
 assert.ok(north.minutes > 330 && north.minutes < 340)
 assert.ok(north.directions.every(sun => sun.north < 0))
 assert.ok(south.directions.every(sun => sun.north > 0))
 assert.equal(winterSun(radians(70)).minutes, 0)
 assert.equal(winterSun(radians(-70)).minutes, 0)
})

test('flat terrain retains astronomical daylight and polar night needs no DEM', async () => {
 const [z,x,y] = [10,515,307]
 const minutes = await winterSunTile(z,x,y,() => flat)
 for (let row = 0; row < SUN_TILE_SIZE; row++) {
  const expected = winterSun(latitude(z,y * 256 + row * 4 + 2.5)).minutes
  assert.ok(Math.abs(minutes[row * SUN_TILE_SIZE] - expected) < .001)
  assert.equal(minutes[row * SUN_TILE_SIZE], minutes[(row + 1) * SUN_TILE_SIZE - 1])
 }
 const polar = await winterSunTile(z,x,5,() => assert.fail('requested elevation during polar night'))
 assert.ok(polar.every(value => value === 0))
})

test('a ridge in the next tile casts shade through the shared edge', async () => {
 const [z,x,y] = [11,1077,614]
 const tile = await winterSunTile(z,x,y,(level,col,row) => level === z && col === x && row === y + 1 ? ridge : flat)
 const middle = SUN_TILE_SIZE / 2
 assert.equal(tile[(SUN_TILE_SIZE - 1) * SUN_TILE_SIZE + middle], 0)
 assert.ok(tile[middle] > 0, 'the distant side of the receiver tile still sees sunlight')
})

test('distant terrain is sampled at a coarser level across the antimeridian', async () => {
 const [z,x,y] = [12,4095,1203]
 const coarser = await winterSunTile(z,x,y,(level,col) => level < z && col === 0 ? ridge : flat)
 const baseline = await winterSunTile(z,x,y,() => flat)
 const last = SUN_TILE_SIZE * 20 - 1
 assert.ok(baseline[last] - coarser[last] > 10, 'a distant ridge across the date line reduces direct sun')
 assert.ok(coarser[last] > 0)
})

test('missing terrain produces transparent pixels while zero hours stays visible', async () => {
 const [z,x,y] = [10,515,307]
 const missing = new Float32Array(256 ** 2).fill(NaN)
 const minutes = await winterSunTile(z,x,y,(level,col,row) => level === z && col === x && row === y ? missing : flat)
 assert.ok(minutes.every(Number.isNaN))
 assert.deepEqual([...paintWinterSun([NaN,0,120])], [0,0,0,0,...SUN_BANDS[0].color,255,...SUN_BANDS[2].color,255])
})

test('shared elevation fetches respect queue capacity, deduplicate and retry failures', async t => {
 const requests = []
 t.mock.method(globalThis,'fetch',url => new Promise(resolve => requests.push({url, resolve})))
 const load = createElevationLoader({maxConcurrent:2})
 const downloads = Promise.allSettled([load(3,0,2),load(3,8,2),load(3,2,2),load(3,4,2)])
 assert.equal(requests.length,2,'one wrapped duplicate and one queued request')
 assert.match(requests[0].url,/\/2\/0\/1\.webp$/)
 assert.match(requests[1].url,/\/2\/1\/1\.webp$/)
 requests[1].resolve({ok:false,status:503})
 await new Promise(setImmediate)
 assert.equal(requests.length,3)
 assert.match(requests[2].url,/\/2\/2\/1\.webp$/)
 requests[0].resolve({ok:false,status:503})
 requests[2].resolve({ok:false,status:503})
 assert.ok((await downloads).every(result => result.status === 'rejected'))
 const retry = assert.rejects(load(3,0,2),/HTTP 503/)
 assert.equal(requests.length,4)
 requests[3].resolve({ok:false,status:503})
 await retry
})
