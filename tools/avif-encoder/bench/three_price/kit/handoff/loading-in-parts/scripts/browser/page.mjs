const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i])
window.run = async (count, how) => {
  const t0 = performance.now(), load = (f) => WebAssembly.compileStreaming(fetch(f)), log = [], at = () => Math.round(performance.now() - t0)
  const px = await Promise.all([...Array(count).keys()].map(async (i) => new Uint8Array(await (await fetch('t' + i)).arrayBuffer())))
  const start = performance.now(), first = await load('p1.wasm'); log.push(`first module compiled after ${Math.round(performance.now() - start)} ms`)
  const W = [0, 1].map(() => new Worker('w.mjs', {type: 'module'})), results = [], changes = []; let sent = 0, stop = false
  const jobs = []; for (const s of [.8, .5]) for (let i = 0; i < count; ++i) jobs.push([i, s])
  const total = jobs.length * 3
  const done = new Promise((ok) => { for (const w of W) { const next = () => { if (sent < total) { const [i, s] = jobs[sent % jobs.length]; w.postMessage({id: sent++, px: px[i], db: 38, s}) } else if (results.length === total) ok() }
    w.onmessage = ({data}) => { if (data.change) return changes.push(`${data.change} ${data.ms.toFixed(1)} ms`); results.push(data); next(); if (results.length === total) ok() }; w.onerror = (e) => { log.push('error ' + e.message); ok() }
    w.postMessage({first}); next() } })
  setTimeout(async () => { const b = performance.now(), m = await load(how === 'parts' ? 'p2.wasm' : 'one.wasm'); log.push(`${how}: second file compiled in ${(performance.now() - b).toFixed(0)} ms while encoding, ${results.length} encodes done`); for (const w of W) w.postMessage(how === 'parts' ? {part: m} : {full: m}) }, 700)
  await done; W.forEach((w) => w.terminate())
  const ref = new Worker('w.mjs', {type: 'module'}), one = await load('one.wasm'), alone = {}, whole = {}, ask = (d) => new Promise((ok) => { ref.onmessage = ({data}) => ok(data); ref.postMessage(d) })
  for (const [m, w, o] of [[one, true, whole], [first, false, alone]]) { await ask({first: m, whole: w}); for (let k = 0; k < jobs.length; ++k) o[k] = (await ask({id: k, px: px[jobs[k][0]], db: 38, s: jobs[k][1]})).out }
  ref.terminate(); let bad = 0; const n = {}; for (const r of results) { n[r.mode] = (n[r.mode] ?? 0) + 1; if (!same(r.out, (r.mode === 'first' ? alone : whole)[r.id % jobs.length])) bad++ }
  const later = results.filter((r) => r.mode !== 'first' && r.id >= jobs.length).map((r) => r.ms)
  const img = await createImageBitmap(new Blob([results.at(-1).out], {type: 'image/avif'}))
  return {how, log, changes, encodes: n, different: bad, decoded: `${img.width}x${img.height}`}
}
