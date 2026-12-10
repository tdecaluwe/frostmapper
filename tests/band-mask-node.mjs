// Run with --experimental-loader ./tests/node-real-ol-loader.mjs.
// Band masks from the distortion spline (src/map/reprojection/band-mask.js)
// on tiles of OpenLayers' default grid of each view projection: every pixel
// where the spline has a value is in band floor(steps·at(centre)), exactly;
// against the distortion field itself, a pixel's band differs only where the
// field is within the spline's tolerance of a level. A tile without any value
// has no mask. BandPlanner (band-planner.js) returns the direct mask and
// caches it.
import assert from 'node:assert/strict'
import {getTransform} from 'ol/proj.js'
import {get, PROJECTION_STRINGS} from '../src/map/projections/worker-index.js'
import {DistortionField} from '../geo/distortion_field.js'
import {distortionSplineField} from '../geo/distortion_spline_field.js'
import {TriangularSpline} from '../spline/index.js'
import {bandSpans} from '../src/map/reprojection/band-mask.js'
import {BandPlanner} from '../src/map/reprojection/band-planner.js'
import {BandTile} from '../src/map/reprojection/band-tile.js'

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
  let valued = 0, compared = 0, differing = 0, worst = 0, masks = 0
  for (const {extent: [l, b, r, t]} of tiles(spline.extent, p => spline.at(p), options)) {
    for (const size of [256, 191]) {
      const spans = bandSpans(spline, [l, b, r, t], size, size, STEPS)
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
  // BandPlanner: the direct mask, the same array again from its cache.
  const planner = new BandPlanner(), tile = [E[0], E[1], E[0] + w / 2, E[1] + (E[3] - E[1]) / 2]
  const planned = planner.plan(spline, 'tile', {extent: tile, width: 200, height: 200, steps: STEPS})
  assert.deepEqual(planned, bandSpans(spline, tile, 200, 200, STEPS))
  assert.equal(planner.plan(spline, 'tile', {extent: tile, width: 200, height: 200, steps: STEPS}), planned)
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

// SplinePreparer (spline-preparer.js): a cached record of this field is
// read as it is; one of another field is rebuilt.
{
  const {SplinePreparer} = await import('../src/map/reprojection/spline-preparer.js')
  const {get: olGet, getTransform: olTransform} = await import('ol/proj.js')
  const {PROJECTION_STRINGS: strings} = await import('../src/map/projections/index.js')
  const target = 'EPSG:3031', source = 'EPSG:3857'
  const fieldData = new DistortionField(olGet(target), olGet(source), {coordinate: 'target', transforms: olTransform, definitions: strings}).toData()
  const built = TriangularSpline.build(distortionSplineField(DistortionField.fromData(fieldData, {projection: get, transforms: getTransform, definitions: PROJECTION_STRINGS})), {tolerance: TOLERANCE})
  let submitted = 0
  const pool = {submit: () => { submitted++; return {promise: Promise.resolve({spline: built.toData()})} }}
  const store = record => ({records: [], async get() { return record }, touch() {}, async put(key, value) { this.records.push(value) }})
  const other = store({value: {field: {...fieldData, sourceDefinition: 'another'}, spline: built.toData()}})
  const rebuilt = await new SplinePreparer({pool, store: other}).prepare(target, source)
  assert.equal(submitted, 1, 'a record of another field is rebuilt')
  assert.equal(other.records.length, 1)
  const read = await new SplinePreparer({pool, store: store(other.records[0])}).prepare(target, source)
  assert.equal(submitted, 1, 'a record of this field is read')
  assert.equal(read.at([0, 0]), rebuilt.at([0, 0]))
  console.log('SplinePreparer: a record of another field rebuilt, one of this field read')
}
