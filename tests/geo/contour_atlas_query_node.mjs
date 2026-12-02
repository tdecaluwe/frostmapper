// ContourAtlas queries against the index they replace
// (src/map/reprojection/contour-atlas-index.js) on the same atlases (the
// latter through LegacyAtlasData): the same curves, steps, bounds, origins
// and seam copies for random extents, including across a periodic seam.
import assert from 'node:assert/strict'
import {ContourAtlasIndex} from '../../src/map/reprojection/contour-atlas-index.js'
import {ContourAtlas} from '../../geo/contour_atlas.js'
import {LegacyAtlasData} from '../helpers/legacy_atlas_data.mjs'

const bump = (x, y, cx, cy, r, h) => h * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (r * r))
const fields = {
  bumps: {extent: [0, 0, 1, 1], sample: ([x, y]) => 2 * x - y + bump(x, y, .3, .4, .08, 1.5) - bump(x, y, .7, .6, .05, 1.2) + bump(x, y, .52, .21, .02, .6)},
  periodic: {extent: [-180, -80, 180, 80], periodicX: true, sample: ([x, y]) => Math.sin(x * Math.PI / 90) * 1.5 + y / 40},
}
let random = 1
const next = () => (random = Math.imul(random, 48271) % 2147483647) / 2147483647
const key = s => JSON.stringify([s.step, s.level, s.curve, s.originId, s.copyShift, s.bounds])
let queries = 0
for (const [name, {sample, ...field}] of Object.entries(fields)) {
  let atlas
  for await (atlas of ContourAtlas.fromField(sample, {...field, minZoom: -6, maxZoom: 6}));
  const old = new ContourAtlasIndex(LegacyAtlasData.of(atlas.data))
  for (let i = 0; i < 400; i++) {
    const x = next() * 3 - 1, y = next() * 1.2 - .1, w = next() * .6, h = next() * .6, extent = [x, y, x + w, y + h]
    const a = atlas.query(extent).map(key).sort(), b = old.query(extent).map(key).sort()
    assert.deepEqual(a, b, `${name} ${extent}`)
    queries++
  }
}
console.log(`ContourAtlas.query matches the current index in ${queries} queries`)
