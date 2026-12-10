// Run with --experimental-loader ./tests/node-real-ol-loader.mjs.
// Band masks from the distortion spline (src/map/reprojection/band-mask.js)
// on tiles of OpenLayers' default grid of each view projection: every pixel
// where the spline has a value is in band floor(steps·at(centre)), exactly;
// against the distortion field itself, a pixel's band differs only where the
// field is within the spline's tolerance of a level. A tile without any value
// has no mask. The precomputed masks of the coarsest grid levels
// (band-planner.js) equal the direct ones exactly, and a tile they do not
// hold is planned directly.
import assert from 'node:assert/strict'
import {getTransform} from 'ol/proj.js'
import {get, PROJECTION_STRINGS} from '../src/map/projections/worker-index.js'
import {DistortionField} from '../geo/distortion_field.js'
import {distortionSplineField} from '../geo/distortion_spline_field.js'
import {TriangularSpline} from '../spline/index.js'
import {createForProjection} from 'ol/tilegrid.js'
import {bandSpans} from '../src/map/reprojection/band-mask.js'
import {BandPlanner, precomputeMasks} from '../src/map/reprojection/band-planner.js'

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
  // Precomputed masks, as the page gets them, against the direct ones.
  const grid = createForProjection(get(target)), budget = spline.bytes
  for (const ratio of [1, Math.SQRT2, 2 * Math.SQRT2]) {
    const pre = precomputeMasks(spline, grid, {ratio, steps: STEPS, budget})
    const bytes = pre.tiles.byteLength + pre.rows.byteLength, page = spline; page.masks = structuredClone(pre, {transfer: [pre.tiles.buffer, pre.rows.buffer]})
    const planner = new BandPlanner(), size = Math.round(256 * ratio); let tiles = 0
    assert.ok(pre.levels >= 3, `${target}: ${pre.levels} levels precomputed at ${ratio}`)
    for (let z = 0; z <= pre.levels; z++) {
      const range = grid.getFullTileRange(z)
      for (let x = range.minX; x <= range.maxX; x++) for (let y = range.minY; y <= range.maxY; y++) {
        const extent = grid.getTileCoordExtent([z, x, y]), request = {extent, width: size, height: size, steps: STEPS}
        // the first level not precomputed: planned directly
        assert.deepEqual(planner.plan(page, `${z}/${x}/${y}`, request), bandSpans(spline, extent, size, size, STEPS), `${target} precomputed ${z}/${x}/${y} at ${ratio}`)
        tiles++
      }
    }
    // not held: another size, another step count
    const extent = grid.getTileCoordExtent([1, 0, grid.getFullTileRange(1).minY])
    assert.deepEqual(planner.plan(page, 'other size', {extent, width: size + 1, height: size + 1, steps: STEPS}), bandSpans(spline, extent, size + 1, size + 1, STEPS))
    assert.deepEqual(planner.plan(page, 'other steps', {extent, width: size, height: size, steps: 2}), bandSpans(spline, extent, size, size, 2))
    console.log(`${target}: ${tiles} precomputed masks at ratio ${ratio.toFixed(3)} exact (${pre.levels} levels, ${bytes} bytes, spline ${budget})`)
  }
  console.log(`${target}: ${masks} masks, ${valued} valued pixels exact; ${differing} of ${compared} differ from the field's bands, all within ${worst.toFixed(4)} of a level`)
}
