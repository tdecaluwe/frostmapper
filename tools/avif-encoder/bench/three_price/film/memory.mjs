// memory.mjs WxH FRAME.rgba OUT_DIR WASM..: memory of a fresh module after one encode, of a repeated 1920x1080 frame, the same with alpha, and noise; writes the files
import {readFileSync, writeFileSync} from 'node:fs'
import {encode} from '../../quality_scale.mjs'
const [w, h] = process.argv[2].split('x').map(Number), frame = process.argv[3], dir = process.argv[4], mods = process.argv.slice(5), n = w * h * 4
const film = readFileSync(frame)
const image = kind => { const px = new Uint8Array(n); let r = 1
  for (let y = 0; y < h; ++y) for (let c = 0; c < w; ++c) { const i = 4 * (y * w + c), j = 4 * ((y % 1080) * 1920 + c % 1920)
    for (let k = 0; k < 3; ++k) px[i + k] = kind == 'noise' ? (r = Math.imul(r, 1103515245) + 12345 | 0) >>> 16 & 255 : film[j + k]
    px[i + 3] = kind == 'alpha' ? (c * 5 + y * 3) & 255 : 255 } return px }
for (const kind of ['film', 'alpha', 'noise']) { const px = image(kind)
  for (const [q, s, ss] of [[52, 1, 0], [52, .5, 0], [52, 0, 1], [96, .5, 0], [100, 1, 0]]) { if (kind == 'noise' && s == 0) continue
    const line = []
    for (const m of mods) { const x = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(m)), {}).exports; x.fm_effort?.(s, 0); x.fm_subsample?.(ss)
      const p = x.fm_alloc(n); let len; if (!p) { line.push('alloc fails'); continue }
      new Uint8Array(x.memory.buffer, p, n).set(px)
      try { len = encode(x, p, w, h, q, 100, s) } catch (e) { len = String(e).slice(0, 60) }
      const f = `${dir}/${m.split('/').pop()}_${w}x${h}_${kind}_${q}_${s}.avif`; if (len > 0) writeFileSync(f, new Uint8Array(x.memory.buffer, x.fm_result(), len))
      line.push(`${m} ${(x.memory.buffer.byteLength / 1048576).toFixed(1)} MB (${len})`) }
    console.log(`${w}x${h}`, kind, `q${q} s${s}`, ss ? '4:2:0' : '4:4:4', '|', line.join(' | ')) } }
