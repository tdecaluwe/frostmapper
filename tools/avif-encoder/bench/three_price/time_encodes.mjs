// time_encodes.mjs JOBS.json ROUNDS: every repeat's milliseconds of each encode, all interleaved in a rotating order.
// JOBS.json: [{wasm, path, q, s, effort, both}], tiles of 256x256 RGBA. Prints a JSON array of arrays.
import {readFileSync} from 'node:fs'
import {encode} from '../quality_scale.mjs'
const jobs = JSON.parse(readFileSync(process.argv[2], 'utf8')), rounds = +process.argv[3], modules = {}, pixels = {}, ms = jobs.map(() => [])
for (const {wasm, path} of jobs) {
  modules[wasm] ??= new WebAssembly.Instance(new WebAssembly.Module(readFileSync(wasm)), {}).exports
  pixels[path] ??= readFileSync(path)
}
for (let r = -2; r < rounds; ++r) for (let k = 0; k < jobs.length; ++k) {
  const j = (k + 7 * (r + 2)) % jobs.length, {wasm, path, q, s, effort, both} = jobs[j], x = modules[wasm], input = x.fm_alloc(262144)
  new Uint8Array(x.memory.buffer, input, 262144).set(pixels[path])
  x.fm_grey_mono?.(1); x.fm_effort?.(both ?? (effort ? s : -1), effort ? 1 : 0)
  const start = process.hrtime.bigint()
  if (encode(x, input, 256, 256, q, 100, s) <= 0) throw new Error('encode failed')
  if (r >= 0) ms[j].push(Number(process.hrtime.bigint() - start) / 1e6)
  x.fm_dealloc(input); x.fm_release()
}
console.log(JSON.stringify(ms))
