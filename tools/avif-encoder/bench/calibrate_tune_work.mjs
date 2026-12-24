// SPDX-License-Identifier: BSD-2-Clause
// Estimate marginal native instructions per tile from paired Tiny stats encodes.
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {encode} from './quality_scale.mjs'

const wasmPath = process.argv[2]
if (!wasmPath) throw new Error('Usage: node bench/calibrate_tune_work.mjs tiny-stats.wasm')
const module = await WebAssembly.compile(readFileSync(wasmPath))
const {native: {weights}} = JSON.parse(readFileSync(new URL('./cost_model.json', import.meta.url)))
const encoder = config => {
  const {exports: wasm} = new WebAssembly.Instance(module)
  const encodedSettings = new TextEncoder().encode(config + '\0')
  new Uint8Array(wasm.memory.buffer, wasm.fm_config_buf(), encodedSettings.length).set(encodedSettings)
  assert(wasm.fm_config() >= 0)
  const input = wasm.fm_alloc(4 * 256 * 256)
  const workNames = new TextDecoder()
    .decode(new Uint8Array(wasm.memory.buffer, wasm.fm_work_names(), 1024)).split('\0')[0].split(',')
  return (rgba, quality) => {
    new Uint8Array(wasm.memory.buffer, input, rgba.length).set(rgba)
    assert(encode(wasm, input, 256, 256, quality, 100, 0) > 0)
    const counters = new BigUint64Array(wasm.memory.buffer, wasm.fm_work(), wasm.fm_work_count())
    const instructions = counters.reduce(
      (sum, value, i) => sum + Number(value) * (weights[workNames[i]] ?? 0), 0)
    wasm.fm_release()
    return instructions
  }
}

const fixtures = [
  (x, y) => [30, 50, 70, 255],
  (x, y) => [x, x, x, y],
  (x, y) => [(x + y + x * y % 11) % 256, (y >> 4) * 15, (x >> 4) * 15, 255],
  (x, y) => [(x + y + x * y % 57) % 256, (y + x * y % 39) % 256, (x + x * y % 41) % 256, 255],
  (x, y) => [30 + (x >> 5) * 24, 60 + (y >> 5) * 16, 80 + (x >> 5) * 8,
    (((x + y + x * y % 3) >> 3) * 4) % 256],
  (x, y) => [(x + y) % 12 * 20 + 5, y % 12 * 20 + 5, x % 12 * 20 + 5,
    x % 8 < 4 ? 255 : (x + y) % 12 * 20],
  (x, y) => [140, 140, 140, Math.min(255, Math.max(0, 128 + x - y + x * y % 10))],
  (x, y) => [60 + x * y % 12 * 10, 60 + (x + y) % 13 * 10, 60,
    (x + y) % 2 ? 255 : x * y % 32 * 8],
].map(pixel => {
  const rgba = new Uint8Array(4 * 256 * 256)
  for (let y = 0; y < 256; y++)
    for (let x = 0; x < 256; x++) rgba.set(pixel(x, y), 4 * (y * 256 + x))
  return rgba
})
const samples = fixtures.flatMap((rgba, i) => (i < 2 ? [75] : [65, 85]).map(q => [rgba, q]))
const baseline = encoder('')
const baseWork = samples.map(args => baseline(...args))

// Each setting here adds one candidate or iteration to the Best preset.
const increments = {k: 3, dr: 4, txk: 4, pit: 6, rqe: 9, rqz: 3, llk: 3, llt: 5, fik: 4}
const results = {}
for (const [knob, count] of Object.entries(increments)) {
  const encode = encoder(knob + '=' + count)
  const changes = samples.map((args, i) => Math.round((encode(...args) - baseWork[i]) / 1000) / 1000)
  const active = changes.filter(value => Math.abs(value) > 0.05).sort((a, b) => a - b)
  const middle = Math.floor(active.length / 2)
  results[knob] = {
    samples: samples.length,
    active: active.length,
    positive: active.filter(value => value > 0).length,
    median: active.length ? (active[middle] + active[Math.floor((active.length - 1) / 2)]) / 2 : null,
    min: active[0] ?? null,
    max: active.at(-1) ?? null,
    changes,
  }
}
console.log(JSON.stringify({unit: 'million estimated native instructions', results}, null, 2))
