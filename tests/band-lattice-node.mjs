// Band plans as lattice blocks (src/map/reprojection/band-lattice.js, spline-host.js): a tile's plan joined from the
// blocks of its pixel lattice agrees with the plan made for the whole tile on every pixel with a value, whatever the
// tile's place, size and pixel size; the host stores the expensive blocks only, shares them between tiles that cut the
// same lattice differently, and reads them back.
import assert from 'node:assert/strict'
import {LevelSpline} from '../spline/index.js'
import {steep} from './spline/fields.mjs'
import {bandSpans, candidateCount} from '../src/map/reprojection/band-mask.js'
import {latticeOf, blocksOf, joinBlocks, BLOCK} from '../src/map/reprojection/band-lattice.js'
import {SplineHost, BLOCK_WORK, keepDearest} from '../src/map/reprojection/spline-host.js'
import {MemoryStore} from '../src/tiles/stores.js'

const STEPS = 4, NONE = -(2 ** 31), spline = LevelSpline.build(steep)
const image = (spans, w, h) => { const im = new Int32Array(w * h).fill(NONE); if (spans) for (let i = 0; i < spans.length; i += 4) im.fill(spans[i + 3], spans[i + 1] * w + spans[i], spans[i + 1] * w + spans[i] + spans[i + 2]); return im }
// the tile of w × h pixels of size p whose top left pixel is lattice cell (i, j), the lattice at phase (fx, fy) of a pixel
const tile = (p, i, j, w, h, fx = 0, fy = 0) => { const left = (i + fx) * p, top = (fy - j) * p; return [left, top - h * p, left + w * p, top] }
const compare = (extent, w, h, parts, label) => {
  const lattice = latticeOf(extent, w, h), joined = image(joinBlocks(lattice, parts(lattice)), w, h), whole = image(bandSpans(spline, extent, w, h, STEPS, minArea(extent, w)), w, h)
  const pixel = (extent[2] - extent[0]) / w; let valued = 0, differing = 0
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const f = spline.at([extent[0] + (x + .5) * pixel, extent[3] - (y + .5) * pixel]); if (f === null || f === undefined || Number.isNaN(f)) continue
    valued++; if (joined[y * w + x] !== whole[y * w + x]) differing++
  }
  assert.equal(differing, 0, `${label}: ${differing} of ${valued} valued pixels differ`)
  return valued
}
// as the page asks (band-reprojection.js): a share of a 256-pixel tile at the pixel size, whatever the tile's own size
const minArea = (extent, w) => .01 * (256 * (extent[2] - extent[0]) / w) ** 2
const computed = (extent, w, h) => lattice => blocksOf(lattice).map(b => ({bi: b.bi, bj: b.bj, spans: bandSpans(spline, b.extent, BLOCK, BLOCK, STEPS, minArea(extent, w))}))

// 1. The lattice: tiles of any size and place on one lattice agree on it; a shifted phase is another lattice.
{
  const a = latticeOf(tile(.001, 37, -91, 256, 256, .25, .5), 256, 256), b = latticeOf(tile(.001, -40, -3, 100, 70, .25, .5), 100, 70)
  assert.equal(a.key, b.key); assert.equal(a.x0, 37); assert.equal(a.y0, -91); assert.equal(b.x0, -40)
  assert.notEqual(a.key, latticeOf(tile(.001, 37, -91, 256, 256, .5, .5), 256, 256).key)
  assert.equal(latticeOf([0, 0, 1, 2], 10, 10), null, 'non-square pixels have no lattice')
}
// 2. Joined = whole, over places, sizes, pixel sizes and phases, the minArea fixed per case (the blocks use the tile's).
let total = 0
// the front x = .5 crosses every tile: about a pixel apart at 1/20000, a few pixels at 1/8000
const at = (p, w, h, dx, dy) => [Math.round(.5 / p) - (w >> 1) + dx, -Math.round(.5 / p) - (h >> 1) + dy]
for (const [p, w, h, dx, dy, fx, fy] of [[1 / 20000, 256, 256, 0, 0, 0, 0], [1 / 20000, 256, 256, 37, 91, .3, .7], [1 / 12000, 362, 362, 5, 200, 0, .25], [1 / 30000, 128, 200, 13, 13, .1, .9], [1 / 8000, 768, 768, 0, 0, 0, 0], [1 / 20000, 37, 301, 3, 50, .5, .5]]) {
  const [i, j] = at(p, w, h, dx, dy)
  const extent = tile(p, i, j, w, h, fx, fy)
  total += compare(extent, w, h, lattice => {
    const parts = blocksOf(lattice).map(b => ({bi: b.bi, bj: b.bj, spans: bandSpans(spline, b.extent, BLOCK, BLOCK, STEPS, minArea(extent, w))})); return parts
  }, `p=${p} at ${i},${j} ${w}x${h}`)
}
assert.ok(total > 5e5, `${total} valued pixels compared`)

// 3. The host: expensive blocks stored once, shared across tiles cutting one lattice differently, then read.
{
  const tiles = new MemoryStore({}), host = Object.assign(new SplineHost({post() {}, store: () => tiles, projections: async () => ({})}), {spline, tiles, key: 'steep', checksum: 1, tag: 'steep1'})
  const p = 1 / 500, ask = async (extent, w, h) => { const [{spans, source}] = await host.spans({id: 1, extent, width: w, height: h, steps: STEPS, minArea: minArea(extent, w)}); return {spans, source} }
  const big = tile(p, ...at(p, 256, 256, 0, 0), 256, 256), small = tile(p, ...at(p, 256, 256, 110, 30), 96, 100)
  const blocks = blocksOf(latticeOf(big, 256, 256)), work = blocks.map(b => candidateCount(spline, b.extent) * BLOCK / 256)
  assert.ok(work.some(w => w >= BLOCK_WORK) && work.some(w => w < BLOCK_WORK), 'the tile has expensive and cheap blocks')
  const first = await ask(big, 256, 256)
  assert.equal(first.source, 'computed'); const stored = tiles.records.size
  assert.equal(stored, work.filter(w => w >= BLOCK_WORK).length, 'the expensive blocks stored, not the cheap ones')
  assert.deepEqual(await ask(big, 256, 256), {spans: first.spans, source: 'disk'})
  const part = await ask(small, 96, 100); assert.equal(part.source, 'disk', 'a smaller tile on the same lattice reads the same blocks')
  assert.equal(tiles.records.size, stored)
  const w = image(first.spans, 256, 256), s = image(part.spans, 96, 100)
  for (let y = 0; y < 100; y++) for (let x = 0; x < 96; x++) assert.equal(s[y * 96 + x], w[(y + 30) * 256 + x + 110], 'one pixel, one band')
  // a tile of cheap blocks only: planned whole, nothing stored
  const far = tile(p, 10, -300, 100, 100); const before = tiles.records.size, answer = await ask(far, 100, 100)
  assert.equal(answer.source, 'computed'); assert.equal(tiles.records.size, before)
}
// 4. Eviction by cost against disuse (GreedyDual): the dearest are kept, but a dear block unused while others are used goes.
{
  const store = new MemoryStore({}); keepDearest(store, 3)
  for (const [i, cost] of [5, 2, 9, 2, 7, 2, 3, 8].entries()) await store.put(`b${i}`, {version: 1, value: new Uint8Array(1), bytes: 1, cost}, {owner: 'band'})
  await store.prune()
  assert.deepEqual([...store.records.keys()].sort(), ['b2', 'b4', 'b7'], 'the three dearest kept')
  // the floor is 5 now (b0, the dearest dropped): a record of cost 2 stored since is worth 7, as is the kept b4, until used again
  for (let k = 0; k < 6; k++) { await store.put(`n${k}`, {version: 1, value: new Uint8Array(1), bytes: 1, cost: 2}, {owner: 'band'}); await store.prune() }
  assert.ok(!store.records.has('b4') || !store.records.has('b7') || !store.records.has('b2'), 'dear blocks unused for long enough are dropped for the recent ones')
  assert.equal(store.records.size, 3)
  store.touch?.('n5', 'band'); await store.prune()
}
// 5. The limit is bytes: the dearest records that fit.
{
  const store = new MemoryStore({}); keepDearest(store, 100)
  for (const [i, [bytes, cost]] of [[40, 3], [40, 9], [40, 5], [10, 1], [30, 8]].entries()) await store.put(`s${i}`, {version: 1, value: new Uint8Array(bytes), bytes, cost}, {owner: 'band'})
  await store.prune()
  const sizes = [...store.records.values()].reduce((sum, r) => sum + r.bytes, 0)
  assert.ok(sizes <= 100, `${sizes} bytes kept`)
  assert.deepEqual([...store.records.keys()].sort(), ['s1', 's4'], 'the cheapest dropped until the rest fit')
}
console.log(`band lattice: ${total} valued pixels joined from blocks equal the whole-tile plans; expensive blocks stored, shared across tiles, the dearest kept`)
