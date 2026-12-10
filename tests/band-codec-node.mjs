// Run with --experimental-loader ./tests/node-real-ol-loader.mjs.
// The band-mask byte format (src/map/reprojection/band-codec.js): real tiles'
// spans (band-mask.js, from each view projection's distortion spline, on
// OpenLayers' default grid, levels 0–8, at 256·r pixels for r = 1, √2, 2, 2√2)
// decode bit-exactly to themselves; so do the edge cases (no value, a single
// row, gaps and missing rows, rows out of order, jumps, the widest tiles,
// extreme bands) and random span lists; invalid spans and malformed bytes
// are refused.
import assert from 'node:assert/strict'
import {getTransform} from 'ol/proj.js'
import {createForProjection} from 'ol/tilegrid.js'
import {get, PROJECTION_STRINGS} from '../src/map/projections/worker-index.js'
import {DistortionField} from '../geo/distortion_field.js'
import {distortionSplineField} from '../geo/distortion_spline_field.js'
import {TriangularSpline} from '../spline/index.js'
import {bandSpans} from '../src/map/reprojection/band-mask.js'
import {encodeBands, decodeBands, bandHeader, BAND_CODEC_VERSION} from '../src/map/reprojection/band-codec.js'

const STEPS = 4, RATIOS = [1, Math.SQRT2, 2, 2 * Math.SQRT2]
const same = (a, b, label) => {
  if (a === null || b === null) { assert.equal(b, a, label); return }
  assert.ok(b instanceof Int32Array, label)
  assert.equal(b.length, a.length, label)
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) assert.fail(`${label}: value ${i} (span ${i >> 2}) is ${b[i]}, not ${a[i]}`)
}
const roundTrip = (spans, width, height, label) => {
  const bytes = encodeBands(spans, width, height)
  same(spans && spans.length ? Int32Array.from(spans) : null, decodeBands(bytes), label)
  assert.deepEqual(bandHeader(bytes), {version: BAND_CODEC_VERSION, width, height, count: spans ? spans.length / 4 : 0}, label)
  return bytes
}

// Real tiles: every tile through level 3, then up to PER per level.
let seed = 17; const random = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296 }
const PER = 12
for (const target of ['FROST:TRIPTYCHIAL', 'EPSG:3031']) {
  const field = new DistortionField(get(target), get('EPSG:3857'), {transforms: getTransform, definitions: PROJECTION_STRINGS})
  const spline = TriangularSpline.build(distortionSplineField(field), {tolerance: .003})
  const grid = createForProjection(get(target)), E = grid.getExtent(), [ox, oy] = grid.getOrigin(0)
  let tiles = 0, masks = 0, spanCount = 0, bytes = 0, uniform = 0, multiRow = 0
  for (let z = 0; z <= 8; z++) {
    const size = grid.getResolution(z) * 256, nx = Math.ceil((E[2] - E[0]) / size - 1e-9), ny = Math.ceil((E[3] - E[1]) / size - 1e-9)
    const picks = []
    if (z <= 3) { for (let x = 0; x < nx; x++) for (let y = 0; y < ny; y++) picks.push([x, y]) }
    else for (let i = 0; i < PER; i++) picks.push([Math.floor(random() * nx), Math.floor(random() * ny)])
    for (const [x, y] of picks) for (const r of RATIOS) {
      const extent = [ox + x * size, oy - (y + 1) * size, ox + (x + 1) * size, oy - y * size], width = Math.round(256 * r)
      const spans = bandSpans(spline, extent, width, width, STEPS), encoded = roundTrip(spans, width, width, `${target} L${z} ${x},${y} r=${r.toFixed(2)}`)
      tiles++; bytes += encoded.length
      if (spans) { masks++; spanCount += spans.length / 4; if (spans.length / 4 === width) uniform++; else multiRow++ }
    }
  }
  // beyond the spline's extent: no value
  const X = spline.extent, beyond = bandSpans(spline, [X[2] + 1, X[1], X[2] + 1 + (X[2] - X[0]) / 8, X[3]], 256, 256, STEPS)
  assert.equal(beyond, null); roundTrip(beyond, 256, 256, `${target} beyond its extent`)
  assert.ok(masks > 300 && uniform > 20 && multiRow > 200, `${target}: ${masks} masks (${uniform} uniform) cover both kinds`)
  console.log(`${target}: ${tiles} tiles (${masks} masks, ${spanCount} spans) exact; ${bytes} bytes against ${16 * spanCount} as Int32 spans`)
}

// Edge cases.
const W = 768, H = 768
roundTrip(null, 256, 256, 'no value')
assert.equal(decodeBands(encodeBands(new Int32Array(0), 256, 256)), null, 'an empty list codes as no value')
assert.equal(encodeBands(null, 256, 256).length, 6, 'no value: the header only')
roundTrip(Int32Array.of(0, 0, W, 3), W, H, 'a single row, first')
roundTrip(Int32Array.of(0, 517, W, -38), W, H, 'a single row, inside')
roundTrip(Int32Array.of(0, H - 1, 1, 19, 1, H - 1, W - 2, 18, W - 1, H - 1, 1, 19), W, H, 'a single row, crossings at both ends')
{ // a uniform tile and one of vertical contours: steady rows
  const u = [], v = []
  for (let y = 0; y < H; y++) { u.push(0, y, W, 7); v.push(0, y, 100, -3, 100, y, 300, -2, 400, y, W - 400, -1) }
  assert.ok(roundTrip(Int32Array.from(u), W, H, 'uniform').length < 16, 'a uniform tile takes a few bytes')
  assert.ok(roundTrip(Int32Array.from(v), W, H, 'vertical contours').length < 32)
}
// gaps: a row starting late, a gap inside, a row ending early, missing rows
roundTrip(Int32Array.of(5, 0, 10, 1, 20, 0, 5, 2, 25, 0, 30, 1, 0, 1, W, 1, 0, 4, 3, 0, 10, 4, 700, 1), W, H, 'gaps and missing rows')
roundTrip(Int32Array.of(0, 2, 10, 4, 12, 2, 10, 4, 30, 2, W - 30, 4), W, H, 'a gap between spans of one band')
roundTrip(Int32Array.of(W - 1, 10, 1, 0, 0, 11, 1, 0), W, H, 'single pixels at the row ends')
// rows out of order (bandSpans appends rows without a value), repeated rows
roundTrip(Int32Array.of(0, 5, W, 1, 0, 6, W, 2, 0, 0, W, 1, 0, 1, W, 1, 0, H - 1, W, 2, 0, 3, W, 2), W, H, 'rows out of order')
// jumps beyond ±1: within a row, of the first band, of a contour's step
roundTrip(Int32Array.of(0, 0, 50, 0, 50, 0, 50, 5, 100, 0, W - 100, -7, 0, 1, 50, 9, 50, 1, 52, 14, 102, 1, W - 102, -38), W, H, 'jumps')
// moving contours: residuals beyond ±1, births and ends, a contour leaving through the left edge
{
  const s = []
  for (let y = 0; y < 200; y++) {
    const a = Math.round(150 - 1.9 * y + 0.002 * y * y), b = 400 + ((y * 37) % 23)
    if (a >= 2 && y % 50 < 40) s.push(0, y, a, 2, a, y, b - a, 3, b, y, W - b, 2)
    else s.push(0, y, b, 3, b, y, W - b, 2)
  }
  roundTrip(Int32Array.from(s), W, H, 'moving, born and ending contours')
}
// the widest tiles, and wider
roundTrip(Int32Array.of(0, 0, 1, 0, 1, 0, W - 2, 1, W - 1, 0, 1, 0), W, H, 'maximum width')
roundTrip(Int32Array.of(0, 0, 70000, 1, 70000, 0, 30000, 2, 0, 99999, 100000, 1), 100000, 100000, 'very wide')
// first bands at the extremes, steps across the whole int32 range
for (const b of [2147483647, -2147483647, 0, -1, 1]) roundTrip(Int32Array.of(0, 0, W, b, 0, 1, 10, b, 10, 1, W - 10, b === 0 ? 1 : -b), W, H, `first band ${b}`)
roundTrip(Int32Array.of(0, 0, 3, 2147483647, 3, 0, 3, -2147483647, 6, 0, 3, 2147483647, 10, 0, 1, -2147483647), W, H, 'extreme jumps and gaps')
roundTrip(Int32Array.of(0, H - 1, W, 2147483647, 0, 0, W, -2147483647), W, H, 'extreme rows out of order')

// Random valid span lists (rows in random order, gaps, any bands).
{
  let tried = 0
  for (let t = 0; t < 400; t++) {
    const w = 1 + Math.floor(random() * 800), h = 1 + Math.floor(random() * 300), rows = [], spans = []
    for (let y = 0; y < h; y++) if (random() < .7) rows.push(y)
    rows.sort(() => random() - .5)
    if (random() < .5) rows.sort((a, b) => a - b)
    let base = Math.floor((random() - .5) * 100)
    for (const y of rows) {
      let x = random() < .3 ? Math.floor(random() * w) : 0, band = base + Math.floor(random() * 3) - 1, any = false
      while (x < w) {
        const len = 1 + Math.floor(random() * (random() < .5 ? 4 : w / 3)), next = Math.min(w, x + len)
        spans.push(x, y, next - x, band); any = true
        x = next
        if (random() < .1) x += 1 + Math.floor(random() * 20) // a gap
        const jump = random() < .9 ? (random() < .5 ? 1 : -1) : Math.floor((random() - .5) * 200) || 3
        band = random() < .002 ? (random() < .5 ? 2147483647 : -2147483647) : band + jump
        if (band > 2147483647 || band < -2147483647) band = 0
        if (x < w && spans[spans.length - 4] + spans[spans.length - 2] === x && spans[spans.length - 1] === band) band = band === 0 ? 1 : 0
      }
      if (any) base = spans[spans.length - 1]
    }
    roundTrip(spans.length ? Int32Array.from(spans) : null, w, h, `random list ${t}`); tried++
  }
  console.log(`edge cases and ${tried} random span lists exact`)
}

// Invalid spans are refused.
for (const [spans, why] of [
  [[0, 0, 10, 1, 5, 0, 10, 2], 'overlapping spans'],
  [[10, 0, 10, 1, 0, 0, 10, 2], 'spans out of order in a row'],
  [[0, 0, 10, 1, 10, 0, 10, 1], 'touching spans of one band'],
  [[0, 0, 0, 1], 'an empty span'],
  [[0, 0, W + 1, 1], 'a span beyond the row'],
  [[0, H, W, 1], 'a row beyond the tile'],
  [[0, 0, W, -2147483648], 'the band −2³¹ (∅)'],
  [[0, 0, W, 1.5], 'a fractional band'],
  [[0, 0, W], 'a partial span'],
]) assert.throws(() => encodeBands(spans, W, H), RangeError, why) // plain arrays: an Int32Array would truncate 1.5
assert.throws(() => encodeBands(null, 0, 10), RangeError)

// Malformed bytes are refused, never decoded into something else or looped on.
{
  const spans = Int32Array.of(0, 0, 100, 1, 100, 0, W - 100, 2, 0, 1, 101, 1, 101, 1, W - 101, 2, 0, 2, 102, 1, 102, 2, W - 102, 2, 0, 3, 103, 1, 103, 3, W - 103, 2)
  const bytes = encodeBands(spans, W, H)
  assert.throws(() => decodeBands(bytes.slice(0, 3)), RangeError, 'a truncated header')
  assert.throws(() => decodeBands(Uint8Array.of(2, ...bytes.slice(1))), RangeError, 'another version')
  assert.throws(() => decodeBands(Uint8Array.of(...bytes, 255)), RangeError, 'trailing bytes')
  let refused = 0, wrong = 0
  for (let cut = 7; cut < bytes.length; cut++) { try { decodeBands(bytes.slice(0, cut)); wrong++ } catch (error) { assert.ok(error instanceof RangeError); refused++ } }
  for (let i = 0; i < 2000; i++) {
    const corrupt = bytes.slice(), at = 7 + Math.floor(random() * (bytes.length - 7)); corrupt[at] ^= 1 << Math.floor(random() * 8)
    try { const out = decodeBands(corrupt); assert.ok(out === null || out.length === spans.length) } catch (error) { assert.ok(error instanceof RangeError, String(error)) }
  }
  assert.equal(wrong, 0, 'every truncated stream is refused')
  console.log(`malformed bytes refused (${refused} truncations, 2000 bit flips without a hang or another error)`)
}
