// BezierSurface builds against recorded digests: per synthetic field and
// tolerance, the evaluations and a digest of at() on a 129² grid of the
// extent and 2,000 seeded random points (null kept apart from values). The
// evaluations are the reference builder's the port was checked identical
// to; the values were recorded with format v2, checked against format v1
// (the reference's) within Float32 rounding. Any change to what the builder
// produces shows here.
// UPDATE=1 records them anew (say why in the commit); BEZIER_MODULE runs
// another implementation against them.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFile, writeFile} from 'node:fs/promises'

const {BezierSurface} = await import(process.env.BEZIER_MODULE ?? '../../core/bezier_surface.js')
const FILE = new URL('../fixtures/bezier_surface_digests.json', import.meta.url)
const update = process.env.UPDATE === '1'
const recorded = update ? {} : JSON.parse(await readFile(FILE, 'utf8'))

const smooth = ([x, y]) => Math.sin(3 * x) * Math.cos(2 * y) + x * y
const gauss = (x, y, cx, cy, r, h) => h * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (r * r))
const mulberry = seed => () => {
  seed = (seed + 0x6D2B79F5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
let noise = mulberry(1)
const fields = {
  smooth: {at: smooth},
  bumps: {at: ([x, y]) => 2 * x - y + gauss(x, y, .3, .4, .08, 1.5) + gauss(x, y, .7, .6, .05, -1.2) + gauss(x, y, .52, .21, .02, .6)},
  logsing: {extent: [-1, -1, 1, 1], at: ([x, y]) => 2 * Math.log2(Math.hypot(x - .1, y + .2) + 1e-9)},
  gridsing: {at: ([x, y]) => Math.log2(Math.hypot(x - .5, y - .5))},
  holes: {at: ([x, y]) => Math.hypot(x - .5, y - .5) < .15 || x + y > 1.7 ? NaN : 3 * x + Math.sin(9 * y)},
  throws: {at: ([x, y]) => { if (x > .8 && y > .8) throw Error('outside'); return 4 * y + x * x }},
  periodic: {extent: [-180, -80, 180, 80], periodicX: true, at: ([x, y]) => Math.sin(x * Math.PI / 90) * 1.5 + y / 40},
  noisy4: {at: p => smooth(p) + (noise() * 2 - 1) * 1e-4, reset: () => { noise = mulberry(1) }},
  jump: {at: ([x, y]) => x + (y > .5 + .1 * Math.sin(6 * x) ? 1 : 0)},
  crack: {at: ([x, y]) => Math.abs(x - .5) < 1e-4 ? null : smooth([x, y])},
  allnull: {at: () => null},
  kink: {at: ([x, y]) => smooth([x, y]) + .5 * Math.abs(x - .5)},
  infinity: {at: ([x, y]) => x < .2 && y < .2 ? Infinity : smooth([x, y])},
}
const NULL = new Float64Array(new BigInt64Array([0x7ff8dead0000beefn]).buffer)[0]
const results = {}
let failures = 0
for (const [name, def] of Object.entries(fields)) for (const tolerance of [.01, .003]) {
  def.reset?.()
  const extent = def.extent ?? [0, 0, 1, 1], field = {extent, periodicX: !!def.periodicX, at: def.at}
  const surface = BezierSurface.fromField(field, {tolerance}), G = 128, values = new Float64Array((G + 1) ** 2 + 2000)
  let n = 0
  const read = p => { const v = surface.at(p); values[n++] = v === null ? NULL : v }
  for (let j = 0; j <= G; j++) for (let i = 0; i <= G; i++) read([extent[0] + i / G * (extent[2] - extent[0]), extent[1] + j / G * (extent[3] - extent[1])])
  const random = mulberry(12345)
  for (let i = 0; i < 2000; i++) read([extent[0] + random() * (extent[2] - extent[0]), extent[1] + random() * (extent[3] - extent[1])])
  const key = `${name}@${tolerance}`, value = {evaluations: surface.stats.evaluations, at: createHash('sha256').update(new Uint8Array(values.buffer)).digest('hex').slice(0, 16)}
  if (update) results[key] = value
  else try { assert.deepEqual(value, recorded[key], key) } catch (e) { failures++; console.error(e.message) }
}
// The data round trip reads the same; another version is not read.
{
  const surface = BezierSurface.fromField({extent: [0, 0, 1, 1], at: fields.holes.at}, {tolerance: .01}), data = surface.toData()
  const copy = BezierSurface.fromData(structuredClone(data)), random = mulberry(5)
  for (let i = 0; i < 1000; i++) { const p = [random(), random()]; assert.equal(copy.at(p), surface.at(p)) }
  assert.equal(BezierSurface.fromData({...data, version: -1}), null)
}
if (update) await writeFile(FILE, JSON.stringify(results, null, 1) + '\n')
assert.equal(failures, 0)
console.log(update ? 'recorded' : 'bezier surface golden ok')
