// SPDX-License-Identifier: BSD-2-Clause
// Exercise the public speed curve and repeated-frame isolation.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createEncoder} from '../src/fmavif.js'

const wasmPath = process.argv[2]
if (!wasmPath) throw new Error('Usage: node bench/test_speed_curve.mjs tiny-cpp.wasm')
const module = await WebAssembly.compile(readFileSync(wasmPath))
const encoder = await createEncoder(module, {variant: 'tiny-cpp'})
const first = await createEncoder(module, {variant: 'tiny-cpp'})
const fixtures = [
  (x, y) => [x, (x + y) % 256, y, 255],
  (x, y) => [(x + y + x * y % 11) % 256, (y >> 4) * 15, (x >> 4) * 15, y],
].map(pixel => {
  const rgba = new Uint8Array(4 * 256 * 256)
  for (let y = 0; y < 256; y++)
    for (let x = 0; x < 256; x++) rgba.set(pixel(x, y), 4 * (y * 256 + x))
  return rgba
})
const lossless = {quality: 100, speedTune: 0.995}
const before = await first.encodeTile(fixtures[0], lossless)
for (const rgba of fixtures) {
  for (const quality of [75, 100]) {
    const slow = await encoder.encodeTile(rgba, {quality, speedTune: 0})
    const best = await encoder.encodeTile(rgba, {quality, effort: 'best'})
    assert(Buffer.from(slow).equals(best), 'Slow endpoint must match Best')
    const plateau = await encoder.encodeTile(rgba, {quality, speedTune: 0.5})
    assert(Buffer.from(plateau).equals(best), 'Fully active search must hold at Best')
    const mixed = {quality, speedTune: quality === 100 ? 0.995 : 0.9}
    const mid = await encoder.encodeTile(rgba, mixed)
    await encoder.encodeTile(rgba, {quality, speedTune: 1})
    const repeat = await encoder.encodeTile(rgba, mixed)
    assert(Buffer.from(mid).equals(repeat), 'Mixed block activation must be deterministic')
  }
}
// These nearby values are inside the active part of the fixed scale.
const slightlySlower = await encoder.encodeTile(fixtures[1], {quality: 75, speedTune: 0.896})
const slightlyFaster = await encoder.encodeTile(fixtures[1], {quality: 75, speedTune: 0.904})
assert(!Buffer.from(slightlySlower).equals(slightlyFaster), 'Fractional speed must reach the block selector')
const after = await encoder.encodeTile(fixtures[0], lossless)
assert(Buffer.from(before).equals(after), 'Lossless output must be independent of prior frames')
await assert.rejects(encoder.encodeTile(fixtures[0], {speedTune: 1.01}), /speedTune/)
