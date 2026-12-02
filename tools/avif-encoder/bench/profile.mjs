// Runs the shipped presets over the cached tile corpus on an instrumented wasm
// module and writes the execution profile for wasm-split.
//   node profile.mjs instrumented.wasm out.prof
import fs from 'fs'
import {createEncoder} from '../src/fmavif.js'
import {PRESETS} from '../src/presets.js'
const [wasm, out] = process.argv.slice(2)
const dir = new URL('../../../.cache/avif-tiles-rgba/', import.meta.url).pathname
const enc = await createEncoder(fs.readFileSync(wasm))
let n = 0
for (const f of fs.readdirSync(dir)) {
  const provider = f.split('_')[0]
  const px = new Uint8Array(fs.readFileSync(dir + f))
  for (const preset of new Set([provider, 'clean'])) {
    await enc.encodeTile(px, {...PRESETS[preset], originalBytes: 0}); n++
  }
}
const x = enc.exports, size = 1 << 20, p = x.fm_alloc(size)
const len = x.__write_profile(p, size)
fs.writeFileSync(out, new Uint8Array(x.memory.buffer, p, len))
console.log('encodes', n, 'profile bytes', len)
