let x, mode
const make = (m) => new WebAssembly.Instance(m, {}).exports
const enc = (px, db, s) => { const p = x.fm_alloc(px.length); new Uint8Array(x.memory.buffer, p, px.length).set(px); x.fm_effort(s, 0); const n = x.fm_encode_db(p, 256, 256, db, 0, 2, s); if (n <= 0) throw Error('encode ' + n); return new Uint8Array(x.memory.buffer, x.fm_result(), n).slice() }
onmessage = ({data: d}) => {
  const t = performance.now()
  if (d.first) { x = make(d.first); x.fm_parts(d.whole ? 1 : 0); mode = 'first' }
  else if (d.part) { new WebAssembly.Instance(d.part, {e: x}); x.fm_parts(1); mode = 'attached' }
  else if (d.full) { x = make(d.full); x.fm_parts(1); mode = 'swapped' }
  else { const out = enc(d.px, d.db, d.s); return postMessage({id: d.id, out, ms: performance.now() - t, mode}) }
  postMessage({change: mode, ms: performance.now() - t})
}
