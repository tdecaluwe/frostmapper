// SPDX-License-Identifier: BSD-2-Clause
// Exercise the public speed curve and repeated-frame isolation.
import {options} from './quality_scale.mjs'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createEncoder} from '../src/fmavif.js'

const wasmPath = process.argv[2]
if (!wasmPath) throw new Error('Usage: node bench/test_speed_curve.mjs tiny-cpp.wasm')
const module = await WebAssembly.compile(readFileSync(wasmPath))
const encoder = await createEncoder(module, {variant: 'tiny-cpp'})
const first = await createEncoder(module, {variant: 'tiny-cpp'})
assert.equal(encoder.exports.fm_encode, undefined, 'C++ WASM must export only its tuned encode entry point')
const priced = typeof encoder.exports.fm_effort === 'function'
const fixtures = [
  (x, y) => [x, (x + y) % 256, y, 255],
  (x, y) => [(x + y + x * y % 11) % 256, (y >> 4) * 15, (x >> 4) * 15, y],
].map(pixel => {
  const rgba = new Uint8Array(4 * 256 * 256)
  for (let y = 0; y < 256; y++)
    for (let x = 0; x < 256; x++) rgba.set(pixel(x, y), 4 * (y * 256 + x))
  return rgba
})
const lossless = {...options(100), speedTune: 0.995}
const before = await first.encodeTile(fixtures[0], lossless)
for (const rgba of fixtures) {
  for (const quality of [75, 100]) {
    const at = more => encoder.encodeTile(rgba, {...options(quality), ...more}).then(Buffer.from)
    const slow = await at({speedTune: 0}), byDefault = await at({})
    assert((await at({speedTune: priced ? 1 : 50 / 99})).equals(byDefault), 'Omitted speedTune must use the default')
    if (!priced) assert((await at({speedTune: 0.5})).equals(slow), 'Fully active search must hold at Best')
    else if (quality < 100) {
      // One scale from 1 to 0, read as a budget (speedTune), a price (effort) or both.
      assert((await at({speedTune: 0.8, effort: 0.8})).equals(await at({speedTune: 0.8})), 'speedTune must bring its effort along')
      assert(!(await at({speedTune: 0.8, effort: null})).equals(await at({effort: 0.8})), 'A budget alone must differ from a price alone')
      assert((await at({speedTune: 1, effort: 0})).equals(await at({speedTune: 0.9, effort: 0})), 'The price must hold where the budget buys less')
      assert(!slow.equals(byDefault), 'The two ends of the scale must differ')
    }
    for (const speedTune of quality === 100 ? [0.995] : [0.574, 0.60, 0.9]) {
      const mixed = {...options(quality), speedTune}
      const mid = await encoder.encodeTile(rgba, mixed)
      await encoder.encodeTile(rgba, {...options(quality), speedTune: 1})
      const repeat = await encoder.encodeTile(rgba, mixed)
      assert(Buffer.from(mid).equals(repeat), 'Mixed block activation must be deterministic')
    }
  }
}
// These values are inside the active part of the fixed scale. Nearer ones can give this small flat picture the same file.
const slightlySlower = await encoder.encodeTile(fixtures[1], {...options(75), speedTune: 0.892})
const slightlyFaster = await encoder.encodeTile(fixtures[1], {...options(75), speedTune: 0.904})
assert(!Buffer.from(slightlySlower).equals(slightlyFaster), 'Fractional speed must reach the block selector')
const after = await encoder.encodeTile(fixtures[0], lossless)
assert(Buffer.from(before).equals(after), 'Lossless output must be independent of prior frames')

// Exercise arena usage with high-entropy color and alpha payloads.
const noise = new Uint8Array(4 * 256 * 256)
let state = 160441
for (let i = 0; i < noise.length; ++i) {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0
  noise[i] = state >>> 24
}
const noisyLossless = await encoder.encodeTile(noise, {...options(100), speedTune: 1})
assert(noisyLossless.byteLength > 0, 'Lossless color and alpha must fit in the WASM arena')

await assert.rejects(encoder.encodeTile(fixtures[0], {speedTune: 1.01}), /speedTune/)
await assert.rejects(encoder.encodeTile(fixtures[0], {effort: 'balanced'}), /effort/)
