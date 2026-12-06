// Run with --experimental-loader ./tests/node-real-ol-loader.mjs.
// A path that ends on the domain's boundary ends on a vertex snapped to
// within an ulp of it (#snapInside()). On a periodic field that vertex
// must stay inside however it is stored or carried: wrapped into [0, 1)
// (exactly, when it is there already) and unwrapped along a path as
// x ± 1. Otherwise the path's validation reads NaN at its end and the
// whole component is dropped. Holes in a periodic field, placed where
// the former (x % 1 + 1) % 1 wrap dropped a path (and one where the
// unwrapped form did): no component is dropped by validation, and every
// open path ends inside the domain.
import assert from 'node:assert/strict'
import {ContourAtlas} from '../../geo/contour_atlas.js'

const holes = [
  [.36362159999999905, .6362536000000005, .11935810000000019],
  [.31903919999999886, .4872232000000011, .09063969999999984],
  [.6606799999999993, .5842800000000011, .11025500000000009],
  [.33281599999999967, .6411360000000002, .14230599999999996],
  [.3105247999999989, .3666208000000012, .12794680000000014],
  [.647672, .6351120000000037, .11537700000000087],
]
for (const [cx, cy, r] of holes) {
  const at = ([x, y]) => Math.hypot(x - cx, y - cy) < r ? NaN : 1 + y + .3 * Math.sin(2 * Math.PI * x)
  let atlas
  for await (atlas of ContourAtlas.fromField(at, {extent: [0, 0, 1, 1], periodicX: true, steps: 4, minZoom: -2, maxZoom: 2})) {
    assert.equal(atlas.stats.omitReasons.validation, undefined, `hole ${[cx, cy, r]}, ${atlas.stage}: a component dropped by validation`)
  }
  for (const path of atlas.data.paths) {
    if (path.closed) continue
    const p = path.points
    for (const [x, y] of [[p[0], p[1]], [p.at(-2), p.at(-1)]]) assert.ok(Number.isFinite(at([x - Math.floor(x), y])), `hole ${[cx, cy, r]}: a path ends outside the domain at ${[x, y]}`)
  }
}
console.log(`Snapped path ends stay inside the domain: ${holes.length} holes in a periodic field`)
