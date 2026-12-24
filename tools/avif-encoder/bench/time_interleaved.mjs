// Interleaved wasm timing: all encoders run in one process, round-robin per tile and round (the encoder order rotates
// every round), so machine-load changes hit every encoder equally. Reports the best of `rounds` per encoder and tile.
//   node time_interleaved.mjs quality rounds list.txt name=module.wasm [name=module.wasm ...]
import {options as qualityOptions} from './quality_scale.mjs'
import fs from 'fs'
import path from 'path'
import {createEncoder} from '../src/fmavif.js'
const [quality, rounds, list, ...mods] = process.argv.slice(2)
const speeds = JSON.parse(process.env.TINY_BENCH_SPEEDS || '{}')
const encs = []
for (const m of mods) {
  const i = m.indexOf('='), name = m.slice(0, i)
  encs.push({name, enc: await createEncoder(fs.readFileSync(m.slice(i + 1))),
    options: {...qualityOptions(+quality), speedTune: speeds[name]}})
}
const files = fs.readFileSync(list, 'utf8').split('\n').filter(Boolean)
const tiles = files.map(f => new Uint8Array(fs.readFileSync(f)))
for (const e of encs) await e.enc.encodeTile(tiles[0], e.options)   // warm-up
const best = Object.fromEntries(encs.map(e => [e.name, tiles.map(() => Infinity)]))
for (let r = 0; r < +rounds; r++)
  for (let t = 0; t < tiles.length; t++)
    for (let k = 0; k < encs.length; k++) {
      const e = encs[(k + r + t) % encs.length]
      const t0 = performance.now(); await e.enc.encodeTile(tiles[t], e.options)
      best[e.name][t] = Math.min(best[e.name][t], performance.now() - t0)
    }
console.log(JSON.stringify(Object.fromEntries(Object.entries(best).map(([n, v]) => [n, Object.fromEntries(files.map((f, i) => [path.basename(f), v[i]]))]))))
