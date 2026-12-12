// Run with --experimental-loader ./tests/node-real-ol-loader.mjs.
// Band masks from the distortion spline (src/map/reprojection/band-mask.js)
// on tiles of OpenLayers' default grid of each view projection: every pixel
// where the spline has a value is in band floor(steps·at(centre)), exactly;
// against the distortion field itself, a pixel's band differs only where the
// field is within the spline's tolerance of a level. A tile without any value
// has no mask. The same masks come from the spline's worker (spline-host.js,
// run in process behind a RemoteSpline, remote-spline.js, with every message
// structured-cloned and its buffers transferred, as postMessage does), and
// BandSpans (band-spans.js) returns them and caches them.
import assert from 'node:assert/strict'
import {getTransform} from 'ol/proj.js'
import {get, PROJECTION_STRINGS} from '../src/map/projections/worker-index.js'
import {DistortionField} from '../geo/distortion_field.js'
import {distortionSplineField} from '../geo/distortion_spline_field.js'
import {TriangularSpline} from '../spline/index.js'
import {bandSpans} from '../src/map/reprojection/band-mask.js'
import {BandSpans} from '../src/map/reprojection/band-spans.js'
import {BandTile} from '../src/map/reprojection/band-tile.js'
import {RemoteSpline} from '../src/map/reprojection/remote-spline.js'
import {SplineHost, isExpensive} from '../src/map/reprojection/spline-host.js'
import {candidateCount} from '../src/map/reprojection/band-mask.js'

// A worker running spline-host.js in this process: messages are cloned (and
// their buffers transferred) and delivered as separate tasks, both ways. The
// tile store is the location whose prefix names band tiles.
function inProcessWorker(store, tiles = tileStore()) {
  const listeners = {message: [], error: []}, log = []
  const deliver = (message, transfer, to) => { const copy = structuredClone(message, {transfer}); setImmediate(() => to(copy)) }
  const host = new SplineHost({post: (message, transfer = []) => deliver(message, transfer, data => listeners.message.forEach(f => f({data}))),
    store: location => String(location.prefix).startsWith('band-tile') ? tiles : store,
    projections: async () => ({projection: get, transforms: getTransform, definitions: PROJECTION_STRINGS})})
  return {log, host, tiles, addEventListener: (type, f) => listeners[type].push(f), terminate() {},
    postMessage(message, transfer = []) { log.push(message.type); deliver(message, transfer, data => host.receive(data)) }}
}
const memoryStore = record => ({records: [], async get() { return record }, touch() {}, async put(key, value) { this.records.push(value) }})
// IndexedDB as the tile cache sees it (records cloned in and out).
// Two plans of one tile (spans, or null) agree on the band of every pixel with a value (a tile planned from blocks
// may choose differently where a pixel has none, and orders its spans alike but not always the same).
function sameBands(spline, [l, b, r, t], size, planned, spans, label) {
  if (planned === null || spans === null) { assert.equal(planned, spans, label); return }
  const image = list => { const im = new Int32Array(size * size).fill(-2147483648); for (let i = 0; i < list.length; i += 4) im.fill(list[i + 3], list[i + 1] * size + list[i], list[i + 1] * size + list[i] + list[i + 2]); return im }
  const a = image(planned), c = image(spans), pixel = (r - l) / size
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (spline.at([l + (x + .5) * pixel, t - (y + .5) * pixel]) !== null) assert.equal(a[y * size + x], c[y * size + x], `${label} at ${x},${y}`)
}
const tileStore = () => ({map: new Map(), async get(key) { const r = this.map.get(key); return r && structuredClone(r) }, touch() {}, setPolicy() {}, async put(key, record) { assert.ok(record.bytes > 0, 'a tile record states its bytes'); this.map.set(key, structuredClone(record)) }})

const STEPS = 4, TOLERANCE = .003

// Tiles of the default grid over the spline's extent: every tile through
// `full`, then `per` tiles per zoom (through 16) whose centre has a value.
function tiles(extent, value, {full = 3, per = 4} = {}) {
  const side = Math.max(extent[2] - extent[0], extent[3] - extent[1]), ox = extent[0], oy = extent[3], out = []
  let seed = 7; const random = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296 }
  for (let z = 0; z <= 16; z++) {
    const n = 2 ** z, size = side / n, tile = (x, y) => [ox + x * size, oy - (y + 1) * size, ox + (x + 1) * size, oy - y * size]
    if (z <= full) { for (let x = 0; x < n; x++) for (let y = 0; y < n; y++) { const e = tile(x, y); if (e[1] < extent[3] && e[3] > extent[1]) out.push({z, extent: e}) } continue }
    for (let got = 0, tries = 0; got < per && tries < 200 * per; tries++) {
      const e = tile(Math.floor(random() * n), Math.floor(random() * n))
      if (value([(e[0] + e[2]) / 2, (e[1] + e[3]) / 2]) !== null) { out.push({z, extent: e}); got++ }
    }
  }
  return out
}

for (const [target, options] of [['FROST:TRIPTYCHIAL', {full: 3, per: 6}], ['EPSG:3031', {full: 2, per: 3}]]) {
  const field = new DistortionField(get(target), get('EPSG:3857'), {transforms: getTransform, definitions: PROJECTION_STRINGS})
  const built = TriangularSpline.build(distortionSplineField(field), {tolerance: TOLERANCE}), data = built.toData()
  // As the page gets it: a structured clone with the buffers transferred.
  const spline = TriangularSpline.fromData(structuredClone(data, {transfer: TriangularSpline.transferables(data)}))
  const truth = p => { try { const v = field.at(p); return Number.isFinite(v) ? v : null } catch { return null } }
  // The worker's copy, read from its cache (a record of this field).
  const fieldData = field.toData(), worker = inProcessWorker(memoryStore({value: {field: fieldData, spline: spline.toData()}}))
  const remote = new RemoteSpline({worker})
  assert.equal((await remote.init({key: 'k', field: fieldData, tolerance: TOLERANCE, store: {}, tiles: {prefix: 'band-tile:test'}})).origin, 'cache')
  let valued = 0, compared = 0, differing = 0, worst = 0, masks = 0
  for (const {extent: [l, b, r, t]} of tiles(spline.extent, p => spline.at(p), options)) {
    for (const size of [256, 191]) {
      const spans = bandSpans(spline, [l, b, r, t], size, size, STEPS)
      // from the worker: the same spans, or (a tile planned from blocks) the same band on every pixel with a value
      const planned = await remote.spans({extent: [l, b, r, t], width: size, height: size, steps: STEPS})
      sameBands(spline, [l, b, r, t], size, planned, spans, `worker spans ${target} ${[l, b, r, t]} ${size}px`)
      const band = new Int32Array(size * size).fill(-2147483648)
      if (spans) { masks++; for (let i = 0; i < spans.length; i += 4) band.fill(spans[i + 3], spans[i + 1] * size + spans[i], spans[i + 1] * size + spans[i] + spans[i + 2]) }
      // the spans tile every row exactly once
      if (spans) { const covered = new Int32Array(size); for (let i = 0; i < spans.length; i += 4) { assert.ok(spans[i + 2] > 0); covered[spans[i + 1]] += spans[i + 2] } assert.ok(covered.every(w => w === size), 'every row covered once') }
      for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
        const p = [l + (x + .5) * (r - l) / size, t - (y + .5) * (t - b) / size], v = spline.at(p)
        if (v === null) continue
        assert.ok(spans, `a tile with a value has a mask (${target} ${[l, b, r, t]})`)
        valued++
        assert.equal(band[y * size + x], Math.floor(STEPS * v), `${target} ${size}px tile ${[l, b, r, t]} pixel ${x},${y}`)
        if ((x | y) % 3) continue
        const f = truth(p); if (f === null) continue
        compared++
        if (band[y * size + x] !== Math.floor(STEPS * f)) { differing++; worst = Math.max(worst, Math.abs(STEPS * f - Math.round(STEPS * f)) / STEPS) }
      }
    }
  }
  assert.ok(valued > 1e6 && compared > 1e5, `${target}: ${valued} valued pixels, ${compared} compared with the field`)
  assert.ok(worst <= TOLERANCE + 1e-5, `${target}: a band differs from the field's ${worst} from a level`)
  // Beyond the spline's extent: no value, no mask.
  const E = spline.extent, w = E[2] - E[0]
  assert.equal(bandSpans(spline, [E[2] + w, E[1], E[2] + 2 * w, E[3]], 64, 64, STEPS), null)
  assert.equal(await remote.spans({extent: [E[2] + w, E[1], E[2] + 2 * w, E[3]], width: 64, height: 64, steps: STEPS}), null)
  // BandSpans: the direct mask from the worker, asked once by two tiles at
  // once, then the same array again from its cache.
  const planner = new BandSpans(), tile = [E[0], E[1], E[0] + w / 2, E[1] + (E[3] - E[1]) / 2], request = {extent: tile, width: 200, height: 200, steps: STEPS}
  assert.equal(planner.peek('tile'), undefined)
  const asked = remote.stats.requested, [planned, again] = await Promise.all([planner.plan(remote, 'tile', request), planner.plan(remote, 'tile', request)])
  assert.equal(remote.stats.requested - asked, 1, 'one request for two tiles waiting for the same plan')
  sameBands(spline, tile, 200, planned, bandSpans(spline, tile, 200, 200, STEPS), 'planned tile')
  assert.equal(again, planned)
  assert.equal(await planner.plan(remote, 'tile', request), planned)
  assert.equal(planner.peek('tile'), planned)
  // The worker's block cache (IndexedDB, band-lattice.js): a tile with expensive blocks is planned from them, each
  // computed once, then read; one of cheap blocks only is planned whole and nothing is stored. The same band on every
  // pixel with a value (a pixel with none carries its row's, which tiles and blocks may choose differently).
  {
    const list = tiles(spline.extent, p => spline.at(p), {full: 2, per: 6}).map(t => t.extent)
    const expensive = list.filter(e => isExpensive(candidateCount(spline, e), 256)), cheap = list.filter(e => !isExpensive(candidateCount(spline, e), 256))
    assert.ok(expensive.length >= 5 && cheap.length >= 5, `${expensive.length} expensive and ${cheap.length} cheap tiles`)
    const image = spans => { const im = new Int32Array(256 * 256).fill(-(2 ** 31)); if (spans) for (let i = 0; i < spans.length; i += 4) im.fill(spans[i + 3], spans[i + 1] * 256 + spans[i], spans[i + 1] * 256 + spans[i] + spans[i + 2]); return im }
    const sources = async e => { const before = {...remote.stats}, spans = await remote.spans({extent: e, width: 256, height: 256, steps: STEPS})
      const a = image(spans), b = image(bandSpans(spline, e, 256, 256, STEPS)), pixel = (e[2] - e[0]) / 256
      for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) if (spline.at([e[0] + (x + .5) * pixel, e[3] - (y + .5) * pixel]) !== null) assert.equal(a[y * 256 + x], b[y * 256 + x], 'the band of a pixel with a value')
      return ['computed', 'disk'].find(k => remote.stats[k] > before[k]) }
    worker.tiles.map.clear()
    // a tile with a block of work BLOCK_WORK or more stores it; one of cheaper blocks only is planned whole every time
    const storing = []
    for (const e of expensive) { const before = worker.tiles.map.size; assert.equal(await sources(e), 'computed'); if (worker.tiles.map.size > before) storing.push(e) }
    const stored = worker.tiles.map.size
    assert.ok(stored > 0 && storing.length >= expensive.length / 2, `${storing.length} of ${expensive.length} expensive tiles store blocks`)
    for (const e of storing) assert.equal(await sources(e), 'disk')
    for (const e of cheap) { assert.equal(await sources(e), 'computed'); assert.equal(await sources(e), 'computed') }
    assert.equal(worker.tiles.map.size, stored, 'no cheap tile stored')
    console.log(`${target}: block cache: ${expensive.length} expensive tiles planned from ${stored} stored blocks, then read from IndexedDB; ${cheap.length} cheap ones computed each time`)
  }
  // Stale requests: queued ones are dropped once every tile waiting has given
  // up (two are posted at a time; the third and fourth wait in the page's
  // queue), and the most needed queued one is posted next.
  {
    const quarter = (i, j) => ({extent: [E[0] + i * w / 4, E[1] + j * (E[3] - E[1]) / 4, E[0] + (i + 1) * w / 4, E[1] + (j + 1) * (E[3] - E[1]) / 4], width: 64, height: 64, steps: STEPS})
    const controllers = [0, 1, 2, 3].map(() => new AbortController()), before = {...remote.stats}, order = []
    const plans = [0, 1, 2, 3].map(i => planner.plan(remote, `q${i}`, quarter(i, 1), {signal: controllers[i].signal, demand: () => -i}).then(spans => { order.push(i); return spans }, error => error.name))
    controllers[2].abort()
    const results = await Promise.all(plans)
    assert.equal(results[2], 'AbortError')
    // (Aborted before the level asked the worker, so it was never queued; one aborted while queued is dropped.)
    assert.equal(remote.stats.requested - before.requested - (remote.stats.dropped - before.dropped), 3, 'the abandoned request was not served')
    assert.equal(remote.stats.answered - before.answered, 3)
    assert.deepEqual(order, [0, 1, 3], 'the two first posted, then the most needed')
    for (const i of [0, 1, 3]) assert.deepEqual(results[i], bandSpans(spline, quarter(i, 1).extent, 64, 64, STEPS))
    assert.equal(planner.peek('q2'), undefined)
  }
  // The notch at ?loc=@-1.588738,-93.211250,10.27z (Triptychial, 2x screen):
  // in this tile band -9 (zoom 11) only clips the top-right corner (0.35% of
  // its pixels), but it goes on into the next tile, where it is drawn at zoom
  // 11. Merged into the zoom-10 layer, it ended at the tile edge in a step.
  if (target === 'FROST:TRIPTYCHIAL') {
    const extent = [-14597153.776635254, 9793027.21723631, -14412379.678196833, 9977801.315674732], size = 724
    const spans = bandSpans(spline, extent, size, size, STEPS)
    for (let i = 0; i < spans.length; i += 4) for (let x = spans[i]; x < spans[i] + spans[i + 2]; x += 7) {
      const v = spline.at([extent[0] + (x + .5) * (extent[2] - extent[0]) / size, extent[3] - (spans[i + 1] + .5) * (extent[3] - extent[1]) / size])
      if (v !== null) assert.equal(spans[i + 3], Math.floor(STEPS * v), 'notch tile: the mask is the spline\'s')
    }
    const zoomOf = band => band <= -9 ? 11 : 10
    const tile = new BandTile([34, 49, 10], {extent, resolution: (extent[2] - extent[0]) / size, width: size, height: size, spans, zoomOf}, {})
    const fine = tile.layers.find(layer => layer.zoom === 11)
    assert.ok(fine && fine.pixels > 0 && fine.pixels < .01 * size * size, `a small band at the tile's border keeps its own layer (${tile.layers.map(l => l.zoom + ':' + l.pixels)})`)
    // A small band inside the tile (no border pixel) still joins the coarser layer.
    const inner = new BandTile([0, 0, 0], {extent, resolution: 1, width: 100, height: 100, zoomOf, spans: Int32Array.from(Array.from({length: 100}, (_, y) => y === 50 ? [[0, y, 50, -8], [50, y, 5, -9], [55, y, 45, -8]] : [[0, y, 100, -8]]).flat(2))}, {})
    assert.deepEqual(inner.layers.map(layer => layer.zoom), [10], 'a small band inside the tile joins the coarser layer')
  }
  console.log(`${target}: ${masks} masks, ${valued} valued pixels exact; ${differing} of ${compared} differ from the field's bands, all within ${worst.toFixed(4)} of a level`)
}

// SplinePreparer (spline-preparer.js) with its worker (spline-host.js): a
// cached record of this field is read as it is; one of another field is
// rebuilt and stored. The debugging copy is the same spline.
{
  const {SplinePreparer} = await import('../src/map/reprojection/spline-preparer.js')
  const {get: olGet, getTransform: olTransform} = await import('ol/proj.js')
  const {PROJECTION_STRINGS: strings} = await import('../src/map/projections/index.js')
  const target = 'EPSG:3031', source = 'EPSG:3857'
  const fieldData = new DistortionField(olGet(target), olGet(source), {coordinate: 'target', transforms: olTransform, definitions: strings}).toData()
  const built = TriangularSpline.build(distortionSplineField(DistortionField.fromData(fieldData, {projection: get, transforms: getTransform, definitions: PROJECTION_STRINGS})), {tolerance: TOLERANCE})
  const other = memoryStore({value: {field: {...fieldData, sourceDefinition: 'another'}, spline: built.toData()}})
  const rebuilt = await new SplinePreparer({createWorker: () => inProcessWorker(other)}).prepare(target, source)
  assert.equal(rebuilt.info.origin, 'built', 'a record of another field is rebuilt')
  assert.equal(other.records.length, 1)
  const read = await new SplinePreparer({createWorker: () => inProcessWorker(memoryStore(other.records[0]))}).prepare(target, source)
  assert.equal(read.info.origin, 'cache', 'a record of this field is read')
  assert.equal(read.info.checksum, rebuilt.info.checksum)
  const [a, b] = await Promise.all([rebuilt.copy(), read.copy()])
  assert.equal(a.at([0, 0]), b.at([0, 0]))
  assert.equal(a.at([0, 0]), built.at([0, 0]))
  console.log('SplinePreparer: a record of another field rebuilt, one of this field read, in the spline\'s worker')
}
