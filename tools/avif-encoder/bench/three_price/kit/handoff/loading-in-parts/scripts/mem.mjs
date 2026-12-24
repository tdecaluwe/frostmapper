// mem.mjs OUT_DIR TILES WASM..: memory after encoding a mosaic of tiles at several sizes, lossy (with alpha) and lossless; writes the files
import {readFileSync, writeFileSync} from 'node:fs'
const [out, tiles, ...mods] = process.argv.slice(2), paths = readFileSync(tiles, 'utf8').trim().split('\n').map(l => l.split(' ')[1]).filter((_, i) => i % 5 == 1), T = paths.map(p => readFileSync(p))
for (const m of mods) {
  const mod = new WebAssembly.Module(readFileSync(m))
  for (const [w, h, s, alpha, lossless] of [[256, 256, 0, 0, 0], [1024, 1024, .7, 1, 0], [2048, 1152, .9, 0, 0], [4096, 2304, 1, 1, 0], [256, 256, 1, 1, 1], [1024, 1024, 1, 1, 1]]) {
    const x = new WebAssembly.Instance(mod, {}).exports; x.fm_effort(s, 0); const start = x.memory.buffer.byteLength, n = w * h * 4, px = new Uint8Array(n)
    for (let y = 0; y < h; ++y) for (let c = 0; c < w; ++c) { const t = T[((y >> 8) * 16 + (c >> 8)) % T.length], i = 4 * (y * w + c), j = 4 * ((y & 255) * 256 + (c & 255)); px[i] = t[j]; px[i + 1] = t[j + 1]; px[i + 2] = t[j + 2]; px[i + 3] = alpha ? (c * 5 + y * 3) & 255 : 255 }
    const p = x.fm_alloc(n); new Uint8Array(x.memory.buffer, p, n).set(px)
    const len = lossless ? x.fm_encode_lossless(p, w, h, s, 0) : x.fm_encode_db(p, w, h, 42, 42, alpha ? 0 : 2, s)
    if (len > 0) writeFileSync(`${out}/${m.split('/').pop()}_${w}x${h}_${lossless ? 'll' : 'q60'}.avif`, new Uint8Array(x.memory.buffer, x.fm_result(), len))
    console.log(m.split('/').pop(), `${w}x${h}`, lossless ? 'lossless' : 's' + s, alpha ? 'alpha' : '', 'bytes', len, 'memory MB', (start / 1048576).toFixed(2), '->', (x.memory.buffer.byteLength / 1048576).toFixed(2))
  }
}
