// Encode worker for bench/logrun.py: one Node process, one wasm instance per (build, settings), line-delimited JSON on
// stdin/stdout. Instances are configured once and never reconfigured, so settings cannot leak between configs (tiny_effort
// does not reset every parameter). Timed: input copy + fm_encode + output copy (as encodeTile, without its uniform-tile
// cache). Commands:
//   {"cmd":"add","key":K,"wasm":path,"settings":"k=v,..."}  -> {"ok":true,"config":bool,"stats":[names]|null}
//   {"cmd":"tile","rgba":path}                              -> {"ok":true}     (the tile used by following encodes)
//   {"cmd":"warm","q":75}                                   -> {"ok":true}     (one untimed encode per instance)
//   {"cmd":"enc","key":K,"q":75,"aq":100,"out":path|null}  -> {"ms":..,"bytes":n,"sha":hex,"stats":{colour:[..],alpha:[..]}|null}
// SPDX-License-Identifier: BSD-2-Clause
import fs from 'fs'
import crypto from 'crypto'
import readline from 'readline'

const inst = new Map()
let tile = null

function make(wasm, settings) {
  const mod = new WebAssembly.Module(fs.readFileSync(wasm))
  const x = new WebAssembly.Instance(mod, {}).exports
  const config = typeof x.fm_config === 'function'
  if (settings && !config) throw new Error(`${wasm}: no fm_config export (build with STATS=1) but settings "${settings}" given`)
  if (config) {
    const s = new TextEncoder().encode((settings || '') + '\0')
    if (s.length > 1024) throw new Error('settings too long')
    new Uint8Array(x.memory.buffer, x.fm_config_buf(), s.length).set(s)
    if (x.fm_config() < 0) throw new Error(`bad settings "${settings}"`)
  }
  let names = null
  if (typeof x.fm_stats === 'function') {
    const p = x.fm_stats_names(), m = new Uint8Array(x.memory.buffer)
    let e = p; while (m[e]) e++
    names = new TextDecoder().decode(m.subarray(p, e)).split(',').filter(Boolean)
  }
  return {x, config, names}
}

function encode(it, q, aq) {
  const x = it.x
  const t0 = performance.now()
  const input = x.fm_alloc(tile.length)
  new Uint8Array(x.memory.buffer, input, tile.length).set(tile)
  const n = x.fm_encode(input, 256, 256, q, aq)
  x.fm_dealloc(input)
  const r = x.fm_result()
  if (n <= 0 || !r) throw new Error('encode failed')
  const out = new Uint8Array(x.memory.buffer, r, n).slice()
  x.fm_release()
  const ms = performance.now() - t0
  let stats = null
  if (it.names) {
    const k = it.names.length, v = new Int32Array(x.memory.buffer, x.fm_stats(), 2 * k)
    stats = {colour: Array.from(v.subarray(0, k)), alpha: Array.from(v.subarray(k))}
  }
  return {ms, out, stats}
}

const rl = readline.createInterface({input: process.stdin})
for await (const line of rl) {
  if (!line.trim()) continue
  let res
  try {
    const c = JSON.parse(line)
    if (c.cmd === 'add') {
      const it = make(c.wasm, c.settings); it.wasm = c.wasm; it.settings = c.settings
      inst.set(c.key, it)
      res = {ok: true, config: it.config, stats: it.names}
    } else if (c.cmd === 'tile') {
      const b = fs.readFileSync(c.rgba)
      if (b.length !== 256 * 256 * 4) throw new Error('bad rgba size')
      tile = new Uint8Array(b.buffer, b.byteOffset, b.length); res = {ok: true}
    } else if (c.cmd === 'warm') {
      for (const it of inst.values()) encode(it, c.q ?? 75, 100)
      res = {ok: true}
    } else if (c.cmd === 'enc') {
      const it = inst.get(c.key)
      let r
      try { r = encode(it, c.q, c.aq ?? 100) }
      catch (e) { const fresh = make(it.wasm, it.settings); Object.assign(it, fresh); throw e }   // a trap leaves the instance unusable
      if (c.out) fs.writeFileSync(c.out, r.out)
      res = {ms: r.ms, bytes: r.out.length, sha: crypto.createHash('sha256').update(r.out).digest('hex').slice(0, 16), stats: r.stats}
    } else throw new Error('unknown cmd ' + c.cmd)
  } catch (e) { res = {error: String(e && e.message || e)} }
  process.stdout.write(JSON.stringify(res) + '\n')
}
