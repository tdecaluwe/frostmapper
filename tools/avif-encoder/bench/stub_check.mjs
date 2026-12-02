// Byte-parity check of a split module with some placeholders turned into no-ops.
//   node stub_check.mjs make REF.wasm hashes.json          # write reference hashes (provider presets, all tiles)
//   node stub_check.mjs check PRIM.wasm hashes.json placeholders.map stubs.lst [stride]
// Fails fast: exits 1 at the first tile whose AVIF differs (or whose encode throws).
import fs from 'fs'
import crypto from 'crypto'
import {createEncoder} from '../src/fmavif.js'
import {PRESETS} from '../src/presets.js'
const [mode, wasm, hashFile, map, lst, stride = '1'] = process.argv.slice(2)
const dir = new URL('../../../.cache/avif-tiles-rgba/', import.meta.url).pathname
const files = fs.readdirSync(dir).filter((_, i) => i % +stride === 0)
const hash = b => crypto.createHash('sha1').update(b).digest('hex')
const opts = f => ({...PRESETS[f.split('_')[0]], keepRatio: 0})
if (mode === 'make') {
  const enc = await createEncoder(fs.readFileSync(wasm)), out = {}
  for (const f of files) out[f] = hash(await enc.encodeTile(new Uint8Array(fs.readFileSync(dir + f)), opts(f)))
  fs.writeFileSync(hashFile, JSON.stringify(out)); console.log('hashes', files.length)
} else {
  const ref = JSON.parse(fs.readFileSync(hashFile))
  const names = new Set(fs.readFileSync(lst, 'utf8').split('\n').filter(Boolean))
  const noops = new Set(fs.readFileSync(map, 'utf8').split('\n').filter(Boolean).map(l => l.split(/:(.*)/s)).filter(([, n]) => names.has(n)).map(([i]) => i))
  const enc = await createEncoder(fs.readFileSync(wasm), {noops, noopNamespaces: ['placeholder']})
  for (const f of files) {
    let ok = false
    try { ok = hash(await enc.encodeTile(new Uint8Array(fs.readFileSync(dir + f)), opts(f))) === ref[f] } catch {}
    if (!ok) { console.log('FAIL', f); process.exit(1) }
  }
  console.log('PASS', files.length, 'tiles,', noops.size, 'no-op placeholders')
}
