// SPDX-License-Identifier: BSD-2-Clause
// Two workers (src/worker.js) keep encoding in Chromium while the page loads the later part once and hands it to both; every file is
// the first part's before that and the single module's after it, and the browser decodes it. node bench/test_parts_browser.cjs FIRST LATER SINGLE
const http = require('node:http'), {readFileSync} = require('node:fs'), {join} = require('node:path'), {chromium} = require('playwright')
const root = join(__dirname, '..'), modules = {'/first.wasm': process.argv[2], '/later.wasm': process.argv[3], '/single.wasm': process.argv[4]}

async function run() {
  const {picture} = await import('/bench/parts_picture.mjs'), {createEncoder} = await import('/src/fmavif.js')
  const compile = f => WebAssembly.compileStreaming(fetch(f)), first = await compile('/first.wasm'), check = (ok, what) => { if (!ok) throw new Error(what) }
  const jobs = [[256, 256, false, {db: 42, speedTune: 0}], [200, 120, true, {db: 38, speedTune: .3}], [256, 256, false, {lossless: true}], [65, 33, true, {db: 34, speedTune: 0}]]
    .map(([w, h, alpha, options]) => ({p: picture(w, h, alpha), options: {...options, quality: undefined, alphaQuality: undefined, width: w, height: h}}))
  const encodeAll = async e => { const out = []; for (const {p, options} of jobs) out.push(await e.encodeTile(p.rgba, options)); return out }
  const whole = await encodeAll(await createEncoder(await compile('/single.wasm'), {variant: 'tiny'})), alone = await encodeAll(await createEncoder(first, {variant: 'tiny'}))
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]), count = {first: 0, complete: 0}
  check(alone.some((a, i) => !same(a, whole[i])), 'no job needs the later part')
  const workers = [0, 1].map(() => {
    const worker = new Worker('/src/worker.js', {type: 'module'}), waiting = new Map(); let id = 0
    worker.onmessage = ({data}) => { const [ok, no] = waiting.get(data.id); data.error ? no(new Error(data.error)) : ok(data) }
    return {worker, ask: message => new Promise((ok, no) => { waiting.set(++id, [ok, no]); worker.postMessage({id, ...message}) })}
  })
  let arrived = false, last
  await Promise.all(workers.map(async w => {
    await w.ask({type: 'init', variant: 'tiny', wasm: first})
    let complete = false
    for (let after = 0, i = 0; after < 2 * jobs.length; i = (i + 1) % jobs.length) {
      if (arrived && !complete) { await w.ask({type: 'later', wasm: arrived}); complete = true }
      const {avif} = await w.ask({type: 'encode', rgba: jobs[i].p.rgba.slice().buffer, options: jobs[i].options}), file = new Uint8Array(avif)
      check(same(file, (complete ? whole : alone)[i]), `job ${i} differs ${complete ? 'with both parts' : 'with the first part alone'}`)
      ++count[complete ? 'complete' : 'first']; after += complete
      const image = await createImageBitmap(new Blob([file], {type: 'image/avif'})); check(image.width === jobs[i].options.width && image.height === jobs[i].options.height, 'decoded size')
      if (count.first === 3) last ??= compile('/later.wasm').then(m => { arrived = m })
    }
  }))
  workers.forEach(w => w.worker.terminate())
  return count
}

const server = http.createServer((request, response) => {
  const path = new URL(request.url, 'http://x').pathname
  if (path === '/') return response.setHeader('content-type', 'text/html').end('<!doctype html>')
  try {
    const body = readFileSync(modules[path] ?? join(root, path))
    response.setHeader('content-type', path.endsWith('.wasm') ? 'application/wasm' : 'text/javascript').end(body)
  } catch { response.writeHead(404).end() }
}).listen(0, '127.0.0.1', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage(); await page.goto(`http://127.0.0.1:${server.address().port}/`)
    const {first, complete} = await page.evaluate(run)
    console.log(`Chromium ${browser.version()}: ${first} encodes with the first part, ${complete} once complete, all equal and decoded`)
  } catch (e) { console.error(e); process.exitCode = 1 } finally { await browser.close(); server.close() }
})
