// Encode worker for bench/logrun.py: one Node process, line-delimited JSON on stdin/stdout.
// Settings never leak between configs: configs share a wasm instance only when they set exactly the same parameter
// names (then each reconfiguration overwrites every parameter the previous config set; the encoder can retain
// photo / ief / iefc, so a config that leaves a parameter at its default never shares an instance with one that sets
// it). The pool instance is reconfigured (fm_config) before an encode when needed, outside the timed span.
// Timed: input copy + fm_encode_tuned + output copy (as encodeTile, without its uniform-tile cache): wall ms (performance.now)
// and CPU ms (process.cpuUsage, user + system: the process's own CPU time, less sensitive to other load). Commands:
//   {"cmd":"add","key":K,"wasm":path,"settings":"k=v,..."}  -> {"ok":true,"config":bool,"stats":[names]|null,"work":[names]|null}
//   {"cmd":"tile","rgba":path}                              -> {"ok":true}     (the tile used by following encodes)
//   {"cmd":"warm","q":75}                                   -> {"ok":true}     (one untimed encode per instance)
//   {"cmd":"enc","key":K,"q":75,"aq":100,"out":path|null}  -> {"ms":..,"cpu_ms":..,"bytes":n,"sha":hex,"stats":{colour:[..],alpha:[..]}|null,
//                                                               "work":[work counters, colour + alpha]|null}
// SPDX-License-Identifier: BSD-2-Clause
import {encode as encodeAt} from './quality_scale.mjs'
import fs from 'fs'
import crypto from 'crypto'
import readline from 'readline'

const jobs = new Map()      // key -> {pool, settings}
const pools = new Map()     // wasm + parameter-name set -> {x, config, names, current, wasm}
const modules = new Map()   // wasm path -> compiled module
let tile = null

const names = s => (s || '').split(',').filter(Boolean).map(kv => kv.split('=')[0].trim()).sort().join(',')

function instantiate(wasm) {
  if (!modules.has(wasm)) modules.set(wasm, new WebAssembly.Module(fs.readFileSync(wasm)))
  const x = new WebAssembly.Instance(modules.get(wasm), {}).exports
  const config = typeof x.fm_config === 'function'
  const cstr = p => { const m = new Uint8Array(x.memory.buffer); let e = p; while (m[e]) e++; return new TextDecoder().decode(m.subarray(p, e)).split(',').filter(Boolean) }
  const nm = typeof x.fm_stats === 'function' ? cstr(x.fm_stats_names()) : null
  const wn = typeof x.fm_work === 'function' ? cstr(x.fm_work_names()) : null     // work counters (stats builds with counters)
  return {x, config, names: nm, work: wn, current: null, wasm}
}

function configure(pool, settings) {
  if (pool.current === settings) return
  if (!pool.config) { if (settings) throw new Error(`${pool.wasm}: no fm_config export (build with bench/build_tiny_stats_wasm.sh) but settings "${settings}" given`); pool.current = settings; return }
  const s = new TextEncoder().encode((settings || '') + '\0')
  if (s.length > 1024) throw new Error('settings too long')
  new Uint8Array(pool.x.memory.buffer, pool.x.fm_config_buf(), s.length).set(s)
  if (pool.x.fm_config() < 0) throw new Error(`bad settings "${settings}"`)
  pool.current = settings
}

function encode(pool, q, aq, speed = 49 / 99) {
  const x = pool.x
  const t0 = performance.now(), u0 = process.cpuUsage()
  const input = x.fm_alloc(tile.length)
  new Uint8Array(x.memory.buffer, input, tile.length).set(tile)
  const n = x.fm_encode_tuned || x.fm_encode_db ? encodeAt(x, input, 256, 256, q, aq, speed) : x.fm_encode(input, 256, 256, q, aq)
  x.fm_dealloc(input)
  const r = x.fm_result()
  if (n <= 0 || !r) throw new Error('encode failed')
  const out = new Uint8Array(x.memory.buffer, r, n).slice()
  x.fm_release()
  const ms = performance.now() - t0, u = process.cpuUsage(u0), cpu_ms = (u.user + u.system) / 1000
  let stats = null, work = null
  if (pool.names) {
    const k = pool.names.length, v = new Int32Array(x.memory.buffer, x.fm_stats(), 2 * k)
    stats = {colour: Array.from(v.subarray(0, k)), alpha: Array.from(v.subarray(k))}
  }
  if (pool.work) work = Array.from(new BigUint64Array(x.memory.buffer, x.fm_work(), pool.work.length), Number)
  return {ms, cpu_ms, out, stats, work}
}

const rl = readline.createInterface({input: process.stdin})
for await (const line of rl) {
  if (!line.trim()) continue
  let res
  try {
    const c = JSON.parse(line)
    if (c.cmd === 'add') {
      const pk = c.wasm + '|' + names(c.settings)
      if (!pools.has(pk)) pools.set(pk, instantiate(c.wasm))
      const pool = pools.get(pk)
      configure(pool, c.settings || '')            // validates the settings now
      jobs.set(c.key, {pool, settings: c.settings || '', speed: c.speed})
      res = {ok: true, config: pool.config, stats: pool.names, work: pool.work}
    } else if (c.cmd === 'tile') {
      const b = fs.readFileSync(c.rgba)
      if (b.length !== 256 * 256 * 4) throw new Error('bad rgba size')
      tile = new Uint8Array(b.buffer, b.byteOffset, b.length); res = {ok: true}
    } else if (c.cmd === 'warm') {
      for (const p of pools.values()) encode(p, c.q ?? 75, 100)
      res = {ok: true}
    } else if (c.cmd === 'enc') {
      const j = jobs.get(c.key)
      configure(j.pool, j.settings)
      let r
      try { r = encode(j.pool, c.q, c.aq ?? 100, j.speed) }
      catch (e) { Object.assign(j.pool, instantiate(j.pool.wasm)); throw e }   // a trap leaves the instance unusable
      if (c.out) fs.writeFileSync(c.out, r.out)
      res = {ms: r.ms, cpu_ms: r.cpu_ms, bytes: r.out.length, sha: crypto.createHash('sha256').update(r.out).digest('hex').slice(0, 16), stats: r.stats, work: r.work}
    } else throw new Error('unknown cmd ' + c.cmd)
  } catch (e) { res = {error: String(e && e.message || e)} }
  process.stdout.write(JSON.stringify(res) + '\n')
}
