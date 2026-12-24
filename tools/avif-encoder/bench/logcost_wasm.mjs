// Wasm timing for bench/logcost.py (quiet machine only): one instance per module, encodes interleaved across modules and
// qualities per tile, `rounds` rounds (module order rotating), wall (performance.now) and CPU time (process.cpuUsage, user +
// system) of input copy + fm_encode + output copy, as logenc.mjs times them. Modules with fm_work also report the work counters
// (taken from the first round; checked identical on every round).
//   node logcost_wasm.mjs config.json  > out.jsonl
//   config: {"tiles": [rgba paths], "qs": [55, 70, 85], "rounds": 5, "modules": [{"name": "best", "tier": "best", "wasm": path}, ...]}
//   output: one JSON line per (tile, module, q): {tile, name, tier, q, wall: [ms per round], cpu: [ms per round], bytes, sha, work}
// SPDX-License-Identifier: BSD-2-Clause
import fs from 'fs'
import crypto from 'crypto'
import {encode as encodeAt} from './quality_scale.mjs'

const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
const mods = cfg.modules.map(m => {
  const x = new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(m.wasm)), {}).exports
  let wn = null
  if (typeof x.fm_work === 'function') {
    const p = x.fm_work_names(), mem = new Uint8Array(x.memory.buffer); let e = p; while (mem[e]) e++
    wn = new TextDecoder().decode(mem.subarray(p, e)).split(',').filter(Boolean)
  }
  return {...m, x, wn}
})
const cpuMs = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000 }

function encode(m, tile, q) {
  const x = m.x
  const t0 = performance.now(), c0 = cpuMs()
  const input = x.fm_alloc(tile.length)
  new Uint8Array(x.memory.buffer, input, tile.length).set(tile)
  const n = encodeAt(x, input, 256, 256, q, 100, m.speed ?? 49 / 99)
  x.fm_dealloc(input)
  const r = x.fm_result()
  if (n <= 0 || !r) throw new Error('encode failed')
  const out = new Uint8Array(x.memory.buffer, r, n).slice()
  x.fm_release()
  const cpu = cpuMs() - c0, wall = performance.now() - t0
  let work = null
  if (m.wn) work = Array.from(new BigUint64Array(x.memory.buffer, x.fm_work(), m.wn.length), Number)
  return {wall, cpu, out, work}
}

const rounds = cfg.rounds || 5, qs = cfg.qs || [75]
let warm = false
for (const [ti, path] of cfg.tiles.entries()) {
  const b = fs.readFileSync(path); const tile = new Uint8Array(b.buffer, b.byteOffset, b.length)
  if (!warm) { for (const m of mods) encode(m, tile, 75); warm = true }
  const res = new Map()
  for (let r = 0; r < rounds; r++) {
    for (const q of qs) {
      const off = (r + ti) % mods.length
      for (const m of mods.slice(off).concat(mods.slice(0, off))) {
        const e = encode(m, tile, q), k = m.name + '|' + q
        let o = res.get(k)
        if (!o) {
          o = {tile: path, name: m.name, tier: m.tier, q, wall: [], cpu: [], bytes: e.out.length,
               sha: crypto.createHash('sha256').update(e.out).digest('hex').slice(0, 16), work: e.work, work_names: m.wn, det: true}
          res.set(k, o)
        } else if (e.work && JSON.stringify(e.work) !== JSON.stringify(o.work)) o.det = false
        o.wall.push(+e.wall.toFixed(4)); o.cpu.push(+e.cpu.toFixed(3))
      }
    }
  }
  for (const o of res.values()) process.stdout.write(JSON.stringify(o) + '\n')
}
