// Lean module size per libaom tool switch.
//   node lean_size.mjs BUILD_DIR [stride] [variant,variant,...]
// For each variant (see sweep_native.py TOOLS) the instrumented module encodes a sample of the corpus
// with the shipped preset plus that switch, wasm-split keeps what ran, and the gzipped primary is reported.
import fs from 'fs'
import {execFileSync} from 'child_process'
import zlib from 'zlib'
import {createEncoder} from '../src/fmavif.js'
import {PRESETS} from '../src/presets.js'
const [B, stride = '3', only] = process.argv.slice(2)
const TOOLS = JSON.parse(execFileSync('python3', ['-c', 'import sweep_native as s, json; print(json.dumps({k: v["ctl"] for k, v in s.VARIANTS.items() if "ctl" in v}))'],
  {cwd: new URL('.', import.meta.url).pathname}).toString())
TOOLS.baseline = []
const dir = new URL('../../../.cache/avif-tiles-rgba/', import.meta.url).pathname
const files = fs.readdirSync(dir).filter((_, i) => i % +stride === 0)
const feat = ['--enable-simd', '--enable-bulk-memory', '--enable-nontrapping-float-to-int', '--enable-sign-ext', '--enable-mutable-globals']
const wasmSplit = `${B}/emsdk/upstream/bin/wasm-split`
const names = only ? only.split(',') : Object.keys(TOOLS)
for (const name of names) {
  const enc = await createEncoder(fs.readFileSync(`${B}/instr.wasm`))
  for (const f of files) {
    const px = new Uint8Array(fs.readFileSync(dir + f)), p = f.split('_')[0]
    await enc.encodeTile(px, {...PRESETS[p], keepRatio: 0, ctl: TOOLS[name]})
  }
  const x = enc.exports, buf = x.fm_alloc(1 << 20), len = x.__write_profile(buf, 1 << 20)
  fs.writeFileSync(`${B}/v.prof`, new Uint8Array(x.memory.buffer, buf, len))
  execFileSync(wasmSplit, ['--split', `${B}/lean.wasm`, `--profile=${B}/v.prof`, '-o1', `${B}/v.prim.wasm`, '-o2', `${B}/v.sec.wasm`, ...feat])
  const d = fs.readFileSync(`${B}/v.prim.wasm`)
  console.log(name.padEnd(22), 'raw', d.length, 'gz', zlib.gzipSync(d, {level: 9}).length)
}
