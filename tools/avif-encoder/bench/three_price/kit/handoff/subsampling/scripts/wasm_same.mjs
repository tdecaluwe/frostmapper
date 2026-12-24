// wasm_same.mjs QUALITY_SCALE.mjs LIST BASE NEW PART PARTS [slow]: 4:4:4 bytes of two modules: lossy, with alpha, lossless of each colour kind
import {readFileSync} from 'node:fs'
const [scale, list, a, b, part, parts, slow] = process.argv.slice(2), {encode} = await import(scale)
const M = [a, b].map(f => new WebAssembly.Instance(new WebAssembly.Module(readFileSync(f)), {}).exports), T = readFileSync(list, 'utf8').trim().split('\n').filter((l, i) => i % +parts == +part)
let n = 0, bad = 0
const jobs = slow ? [[45, 100, 0, 0], [75, 60, .3, .3]] : [[15, 100, 1, 1], [45, 60, 1, 1], [75, 100, .8, .8], [90, 100, 1, -1], [60, 100, .5, .5], [100, 100, 1, 1], [100, 100, .5, .5], ['L', 0, 1], ['L', 1, 1], ['L', 2, 1]]
for (const l of T) { const px = readFileSync(l.split(' ')[1])
  for (const j of jobs) { const out = M.map(x => { const i = x.fm_alloc(262144); new Uint8Array(x.memory.buffer, i, 262144).set(px); x.fm_grey_mono(1); x.fm_effort(j[0] === 'L' ? -1 : j[3], 0)
      const len = j[0] === 'L' ? x.fm_encode_lossless(i, 256, 256, j[2], j[1]) : encode(x, i, 256, 256, j[0], j[1], j[2]); const r = len > 0 ? Buffer.from(new Uint8Array(x.memory.buffer, x.fm_result(), len)) : Buffer.from('error ' + len); x.fm_dealloc(i); x.fm_release(); return r })
    ++n; if (!out[0].equals(out[1])) { ++bad; if (bad < 5) console.log('DIFFER', l.split(' ')[0], j.join(','), out[0].length, out[1].length) } } }
console.log(n, 'encodes', bad, 'differ')
