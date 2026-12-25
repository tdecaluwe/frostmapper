// wasm_ms.mjs QUALITY_SCALE.mjs LIST Q SETTING ROUNDS NAME=MODULE:MODE ...   see wasm_ms.sh, which runs one module per process
import {readFileSync} from 'node:fs'
const [scale, list, q, s, rounds, ...cfg] = process.argv.slice(2), {encode} = await import(scale)
const tiles = readFileSync(list, 'utf8').trim().split('\n').map(l => l.split(' ')).map(([id, p]) => ({id, px: readFileSync(p)}))
const C = cfg.map(c => { const [name, r] = c.split('='), [m, mode] = r.split(':'); return {name, mode: +mode, x: new WebAssembly.Instance(new WebAssembly.Module(readFileSync(m)), {}).exports, ms: tiles.map(() => [])} })
for (let r = -2; r < +rounds; ++r) for (let t = 0; t < tiles.length; ++t) for (const c of C.map(c => [Math.random(), c]).sort((a, b) => a[0] - b[0]).map(p => p[1])) {   // random order
  const x = c.x, i = x.fm_alloc(262144); new Uint8Array(x.memory.buffer, i, 262144).set(tiles[t].px)
  x.fm_grey_mono?.(1); x.fm_effort?.(+s, 0); x.fm_subsample?.(c.mode)
  const a = process.hrtime.bigint(); if (encode(x, i, 256, 256, +q, 100, +s) <= 0) throw 1
  if (r >= 0) c.ms[t].push(Number(process.hrtime.bigint() - a) / 1e6); x.fm_dealloc(i); x.fm_release()
}
const med = v => v.sort((a, b) => a - b)[v.length >> 1], photo = i => /^(k\d|ign-ortho)/.test(i), mean = (c, f) => { const v = tiles.map((t, i) => f(t.id) ? Math.log(med(c.ms[i])) : null).filter(v => v !== null); return Math.exp(v.reduce((a, b) => a + b, 0) / v.length) }
for (const c of C) console.log(c.name.padEnd(14), 's', s, 'all', mean(c, () => 1).toFixed(2), (mean(c, () => 1) / mean(C[0], () => 1)).toFixed(3), 'photo', mean(c, photo).toFixed(2), (mean(c, photo) / mean(C[0], photo)).toFixed(3))
