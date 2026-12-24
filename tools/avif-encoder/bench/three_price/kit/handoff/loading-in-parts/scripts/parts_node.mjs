// parts_node.mjs DIR TILES [N]: DIR holds one.wasm, p1.wasm, p2.wasm (build_parts.sh); equal files, time per encode (interleaved, least of 2 to 4),
// compile time, and the first encodes after attaching part 2 or swapping in the full module. Run it through bq.py exec.
import {readFileSync} from 'node:fs'
const [dir, list, N = 12] = process.argv.slice(2), rd = (f) => readFileSync(dir + '/' + f)
const lines = readFileSync(list, 'utf8').trim().split('\n'), step = Math.max(1, Math.floor(lines.length / N)), T = lines.filter((_, i) => i % step == 0).slice(0, +N).map((l) => new Uint8Array(readFileSync(l.split(' ')[1])))
const med = (a) => a.sort((x, y) => x - y)[a.length >> 1], now = () => performance.now()
const make = (m) => new WebAssembly.Instance(m, {}).exports
const attach = (x, m) => { new WebAssembly.Instance(m, {e: x}); x.fm_parts(1); return x }
const enc = (x, px, db, s) => { const p = x.fm_alloc(px.length); new Uint8Array(x.memory.buffer, p, px.length).set(px); x.fm_effort(s, 0); const n = x.fm_encode_db(p, 256, 256, db, 0, db > 99 ? 1 : 2, s); if (n <= 0) throw Error('encode ' + n); return Buffer.from(x.memory.buffer, x.fm_result(), n) }
const one = new WebAssembly.Module(rd('one.wasm')), p1 = new WebAssembly.Module(rd('p1.wasm')), p2 = new WebAssembly.Module(rd('p2.wasm'))
// 1. compile and instantiate (time to a usable module)
for (const f of ['one.wasm', 'p1.wasm', 'p2.wasm']) { const b = rd(f), t = []; for (let i = 0; i < 15; ++i) { b[b.length - 1] = b[b.length - 1]; const a = now(); await WebAssembly.compile(b); t.push(now() - a) } console.log('compile', f, med(t).toFixed(2), 'ms') }
{ const t = [], u = []; for (let i = 0; i < 21; ++i) { const x = make(p1); x.fm_parts(0); enc(x, T[0], 38, 1); let a = now(); attach(x, p2); t.push(now() - a); a = now(); make(one); u.push(now() - a) } console.log('attach part 2', med(t).toFixed(3), 'ms; instantiate a full module', med(u).toFixed(3), 'ms') }
// 2. encodes after the change: warm first module, then attach or swap
for (const how of ['attach', 'swap', 'never']) {
  const m1 = new WebAssembly.Module(rd('p1.wasm')), m2 = new WebAssembly.Module(rd('p2.wasm')), mo = new WebAssembly.Module(rd('one.wasm'))
  let x = make(m1); x.fm_parts(0); for (let i = 0; i < 40; ++i) enc(x, T[i % T.length], 38, .9)
  if (how == 'attach') attach(x, m2); if (how == 'swap') x = make(mo)
  const t = []; for (let i = 0; i < 12; ++i) { const a = now(); enc(x, T[i % T.length], 38, .9); t.push(now() - a) }
  console.log('first encodes after', how, t.map((v) => v.toFixed(0)).join(' '), 'ms, sum', t.reduce((a, b) => a + b).toFixed(0))
}
// 3. equal files and time
const a = make(one), b = attach(make(p1), p2), c = make(p1); c.fm_parts(0); a.fm_parts(1); let n = 0, bad = 0
for (const px of T) for (const x of [a, b, c]) for (let i = 0; i < 2; ++i) enc(x, px, 38, .5)
for (const s of [1, .8, .6, .3, 0]) for (const db of [32, 40, 100]) { const sum = [0, 0, 0], by = [0, 0, 0]
  for (const px of T) { const best = [1e9, 1e9, 1e9]; for (let r = 0; r < (s < .5 ? 2 : 4); ++r) { let f; [a, b, c].forEach((x, i) => { const t0 = process.cpuUsage(), w = now(), o = enc(x, px, db, s); best[i] = Math.min(best[i], now() - w); by[i] += r ? 0 : o.length; if (i == 0) f = o; if (i == 1 && !r) { n++; if (!o.equals(f)) bad++ } }) } best.forEach((v, i) => { sum[i] += v }) }
  console.log(`setting ${s} db ${db}: one ${(sum[0] / T.length).toFixed(1)} ms, parts ${(100 * (sum[1] / sum[0] - 1)).toFixed(1)} %, first alone ${(100 * (sum[2] / sum[0] - 1)).toFixed(1)} % time ${(100 * (by[2] / by[0] - 1)).toFixed(2)} % bytes`) }
console.log(n, 'encodes with parts,', bad, 'different from the single module')
