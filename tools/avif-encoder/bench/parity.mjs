// Encodes every cached tile with its provider preset in wasm, twice, and writes
// the AVIF files for parity.py (native comparison). Usage: node parity.mjs out_dir [full.wasm]
import fs from 'fs'
import {createEncoder} from '../src/fmavif.js'
import {PRESETS} from '../src/presets.js'
const [out, wasm = new URL('../dist/fmavif.wasm', import.meta.url).pathname] = process.argv.slice(2)
const full = new URL('../dist/fmavif-full.wasm', import.meta.url).pathname
const dir = new URL('../../../.cache/avif-tiles-rgba/', import.meta.url).pathname
fs.mkdirSync(out, {recursive: true})
const a = await createEncoder(fs.readFileSync(wasm), {full: fs.readFileSync(full)})
const b = await createEncoder(fs.readFileSync(full))
let n = 0, diff = 0
for (const f of fs.readdirSync(dir)) {
  const provider = f.split('_')[0]
  const px = new Uint8Array(fs.readFileSync(dir + f))
  const o = {...PRESETS[provider], keepRatio: 0}
  const x = await a.encodeTile(px, o), y = await b.encodeTile(px, o), z = await a.encodeTile(px, o)
  if (Buffer.compare(x, y) || Buffer.compare(x, z)) { diff++; console.log('NONDETERMINISTIC/SPLIT MISMATCH', f) }
  fs.writeFileSync(`${out}/${f.replace('.rgba', '')}.avif`, x); n++
}
console.log('tiles', n, 'internal mismatches', diff)
