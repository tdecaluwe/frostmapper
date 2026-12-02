// ContourAtlas.fromField against the engine it replaces
// (src/map/reprojection/compact-contours.js), on synthetic fields and option
// sets chosen to reach budget, boundary, periodic, preview and retention
// branches: every stage's atlas and statistics identical. (Levels spread
// over workers: tests/core/contour_atlas_pool_node.mjs.)
import assert from 'node:assert/strict'
import {CompactContourAtlas} from '../../src/map/reprojection/compact-contours.js'
import {ContourAtlas} from '../../geo/contour_atlas.js'
import {LegacyAtlasData} from '../helpers/legacy_atlas_data.mjs'

const bump = (x, y, cx, cy, r, h) => h * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (r * r))
const fields = {
  // Closed contours around maxima and minima (extremum search).
  bumps: {extent: [0, 0, 1, 1], sample: ([x, y]) => 2 * x - y + bump(x, y, .3, .4, .08, 1.5) - bump(x, y, .7, .6, .05, 1.2) + bump(x, y, .52, .21, .02, .6)},
  // Wraps in x: contours across the seam.
  periodic: {extent: [-180, -80, 180, 80], periodicX: true, sample: ([x, y]) => Math.sin(x * Math.PI / 90) * 1.5 + y / 40},
  // A hole and an outer boundary: cut edges, boundary roots, snapping inside.
  holes: {extent: [0, 0, 1, 1], sample: ([x, y]) => Math.hypot(x - .5, y - .5) < .15 || x + y > 1.7 ? NaN : 3 * x + Math.sin(y * 9)},
  // A singular point: contours crowd towards it until budgets stop them.
  singular: {extent: [-1, -1, 1, 1], sample: ([x, y]) => Math.log2(Math.hypot(x - .1, y + .2) + 1e-9) * 2},
  // Throws in part of the domain: evaluation failures.
  throwing: {extent: [0, 0, 1, 1], sample: ([x, y]) => { if (x > .8 && y > .8) throw Error('outside'); return 4 * y + x * x } },
}
const options = {
  default: {},
  coarse: {steps: 2, minZoom: -4, maxZoom: 4, tolerance: .05},
  responsive: {preset: 'responsive', minZoom: -6, maxZoom: 6},
  fast: {preset: 'fast', minZoom: -6, maxZoom: 6},
  progressive: {preset: 'progressive', minZoom: -6, maxZoom: 6},
  invisible: {minPatchPixels: 0, minZoom: -6, maxZoom: 6},
  noExtrema: {extrema: false, minZoom: -6, maxZoom: 6},
  nodes: {maxNodes: 401, minZoom: -6, maxZoom: 6},
  vertices: {maxVertices: 64, maxPathVertices: 32, minZoom: -6, maxZoom: 6},
  samples: {maxSamplesPerPass: 30000, maxSamplesPerComponent: 400, minZoom: -6, maxZoom: 6},
  curves: {maxOutputCurves: 40, maxExtremumSeeds: 2, minZoom: -6, maxZoom: 6},
  continueOnBudget: {preset: 'responsive', preview: {sampleBudget: 2000}, minZoom: -6, maxZoom: 6},
}
const withoutTiming = stats => { const {elapsedMs, ...rest} = stats; return JSON.stringify(rest) }
const runOld = (field, opts) => {
  try {
    const engine = new CompactContourAtlas({...field, ...opts}), out = []
    for (let i = 0; i < 6 && !engine.complete; i++) {
      const r = engine.next()
      out.push(JSON.stringify([r.stage, r.done, r.atlas]), withoutTiming(r.stats))
    }
    return out
  } catch (error) {
    return [`error: ${error.message}`]
  }
}
const runNew = async ({sample, ...field}, opts) => {
  try {
    const out = []
    for await (const atlas of ContourAtlas.fromField(sample, {...field, ...opts})) {
      out.push(JSON.stringify([atlas.stage, atlas.complete, LegacyAtlasData.of(atlas.data)]), withoutTiming(atlas.stats))
    }
    return out
  } catch (error) {
    return [`error: ${error.message}`]
  }
}
let cases = 0
for (const [fieldName, field] of Object.entries(fields)) for (const [optionName, opts] of Object.entries(options)) {
  assert.deepEqual(await runNew(field, opts), runOld(field, opts), `${fieldName} / ${optionName}`)
  cases++
}
for (const invalid of [{tolerance: 0}, {cacheSize: 100}, {steps: 1.5}, {preset: 'other'}, {maxPathVertices: 9999}, {passes: [{maxDepth: 30, minimumDepth: 0, boundaryDepth: 0}]}]) {
  assert.deepEqual(await runNew(fields.bumps, invalid), runOld(fields.bumps, invalid))
  cases++
}
console.log(`ContourAtlas.fromField matches the current engine in ${cases} cases (fields × options, invalid options)`)
