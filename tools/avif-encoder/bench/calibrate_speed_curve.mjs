// SPDX-License-Identifier: BSD-2-Clause
// Measure the compiled speed sweep, one JSON row per encode.
import assert from 'node:assert/strict'
import {mkdirSync, readFileSync, readdirSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {encode as encodeAt} from './quality_scale.mjs'

const [wasmPath, tilesDir, mode, qualityText = '75', outputsDir] = process.argv.slice(2)
if (!wasmPath || !tilesDir || !['speed', 'all'].includes(mode))
  throw new Error('Usage: node bench/calibrate_speed_curve.mjs tiny-stats.wasm rgba-directory speed|all [quality] [outputs-directory]')
const quality = Number(qualityText)
assert(Number.isInteger(quality) && quality >= 0 && quality <= 100)
const model = JSON.parse(readFileSync(new URL('./cost_model.json', import.meta.url)))
const {instance: {exports: wasm}} = await WebAssembly.instantiate(readFileSync(wasmPath))

function string(pointer) {
  const memory = new Uint8Array(wasm.memory.buffer)
  let end = pointer
  while (memory[end]) end++
  return new TextDecoder().decode(memory.subarray(pointer, end))
}
if (outputsDir) mkdirSync(outputsDir, {recursive: true})
const workNames = string(wasm.fm_work_names()).split(',').filter(Boolean)
// Count visits or algorithmic operations, rather than applying a CPU timing fit.
const workAxes = {
  samples: ['pred_px', 'edge_px', 'tx_px', 'fdct_lee', 'fmm_ops', 'itx_px', 'cfl_px',
    'sad_px', 'pal_prep_px', 'pal_build_ops', 'pal_fill_px'],
  coding: ['rdoq_coef', 'pal_map_px', 'txb_coef', 'rc_sym', 'br'],
}
const axisIndices = Object.entries(workAxes).map(([axis, counters]) => [
  axis, counters.map(counter => {
    const i = workNames.indexOf(counter)
    assert(i >= 0, `Missing work counter ${counter}`)
    return i
  }),
])
const input = wasm.fm_alloc(256 * 256 * 4)
const sampledSteps = [0, 1, 7, 14, 21, 28, 35, 42, 49, 56, 63, 70, 77, 84, 91, 97, 98]
const speedSteps = mode === 'all' ? Array.from({length: 99}, (_, i) => i) : sampledSteps
const trials = speedSteps.map(step => ({step}))

function encode(rgba, trial, tile) {
  new Uint8Array(wasm.memory.buffer, input, rgba.length).set(rgba)
  const start = performance.now()
  const bytes = encodeAt(wasm, input, 256, 256, quality, 100, trial.step / 98)
  const ms = performance.now() - start
  assert(bytes > 0)
  const work = new BigUint64Array(wasm.memory.buffer, wasm.fm_work(), workNames.length)
  const sum = weights => work.reduce((acc, value, i) => acc + Number(value) * (weights[workNames[i]] ?? 0), 0)
  const axes = Object.fromEntries(axisIndices.map(([axis, indices]) => [
    axis, indices.reduce((count, i) => count + Number(work[i]), 0),
  ]))
  const costs = {work: axes, native: sum(model.native.weights), wasm: sum(model.wasm.weights), ms}
  if (tile && outputsDir) {
    const point = `speed-${trial.step}`
    const data = new Uint8Array(wasm.memory.buffer, wasm.fm_result(), bytes)
    writeFileSync(join(outputsDir, `${tile}.${quality}.${point}.avif`), data)
  }
  wasm.fm_release()
  return {bytes, ...costs}
}

for (const tile of readdirSync(tilesDir).filter(name => name.endsWith('.rgba')).sort()) {
  const rgba = readFileSync(join(tilesDir, tile))
  assert(rgba.length === 256 * 256 * 4)
  // Measure one colour frame at a time. Use the alpha plane as a separate
  // monochrome fixture when fitting lossless auxiliary-image work.
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255
  encode(rgba, trials[0])
  const measured = trials.map(trial => ({...trial, ...encode(rgba, trial, tile)}))
  console.log(JSON.stringify({tile, quality, lossless: quality === 100, measured}))
}
