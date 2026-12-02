// node compare_modules.mjs ref.wasm test.wasm [stride]: byte-compare outputs of two modules over the corpus
// (provider preset, plus the clean preset unless CLEAN=0; FILES=a.rgba,b.rgba to pick tiles).
import fs from 'fs'
import {createEncoder} from '../src/fmavif.js'
import {PRESETS} from '../src/presets.js'
const [ref, test, stride = '6'] = process.argv.slice(2)
const a = await createEncoder(fs.readFileSync(ref)), b = await createEncoder(fs.readFileSync(test))
const dir = new URL('../../../.cache/avif-tiles-rgba/', import.meta.url).pathname
let n = 0, diff = 0
const files = process.env.FILES ? process.env.FILES.split(',') : fs.readdirSync(dir).filter((_, i) => i % +stride === 0)
for (const f of files) {
  const px = new Uint8Array(fs.readFileSync(dir + f)), provider = f.split('_')[0]
  for (const p of (process.env.CLEAN === "0" ? [provider] : [provider, "clean"])) {
    const o = {...PRESETS[p], keepRatio: 0}
    try {
      const x = await a.encodeTile(px, o), y = await b.encodeTile(px, o); n++
      if (Buffer.compare(x, y)) { diff++; if (diff < 4) console.log('DIFF', f, p, x.length, y.length) }
    } catch (e) { diff++; console.log('ERR', f, p, e.message) }
  }
}
console.log('encodes', n, 'different', diff)
