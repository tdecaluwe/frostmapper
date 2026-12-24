// Encodes RGBA tiles with a wasm module in one Node process and reports per-tile times.
//   node enc_batch.mjs module.wasm quality list.txt outdir [speedTune]      (list.txt: one .rgba path per line)
import {options as qualityOptions} from './quality_scale.mjs'
import fs from 'fs'
import path from 'path'
import {createEncoder} from '../src/fmavif.js'
const [wasm, quality, list, outdir, speed] = process.argv.slice(2)
const enc = await createEncoder(fs.readFileSync(wasm))
const options = {...qualityOptions(+quality), speedTune: speed === undefined ? undefined : +speed}
const files = fs.readFileSync(list, 'utf8').split('\n').filter(Boolean)
fs.mkdirSync(outdir, {recursive: true})
const warm = new Uint8Array(fs.readFileSync(files[0]))
await enc.encodeTile(warm, options)
const res = {}
for (const f of files) {
  const rgba = new Uint8Array(fs.readFileSync(f))
  const t0 = performance.now()
  const out = await enc.encodeTile(rgba, options)
  const ms = performance.now() - t0
  fs.writeFileSync(path.join(outdir, path.basename(f) + '.avif'), out)
  res[path.basename(f)] = {ms, bytes: out.length}
}
console.log(JSON.stringify(res))
