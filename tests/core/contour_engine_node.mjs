// The core/ ContourEngine against the engine it replaces
// (src/map/reprojection/compact-contours.js), on synthetic fields and option
// sets chosen to reach budget, boundary, periodic, preview and retention
// branches: every pass's atlas and statistics identical, and levels
// extracted on a second engine from the first one's mesh state identical.
import assert from 'node:assert/strict'
import {CompactContourAtlas} from '../../src/map/reprojection/compact-contours.js'
import {ContourEngine} from '../../core/contours/engine/contour_engine.js'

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
const run = (Engine, field, opts) => {
  try {
    const engine = new Engine({...field, ...opts}), out = []
    for (let i = 0; i < 6 && !engine.complete; i++) {
      const r = engine.next()
      out.push(JSON.stringify([r.stage, r.done, r.atlas]), withoutTiming(r.stats))
    }
    return out
  } catch (error) {
    return [`error: ${error.message}`]
  }
}
// Levels of each pass extracted on a second engine from the first's mesh.
const spread = (Engine, field, opts) => {
  const a = new Engine({...field, ...opts}), b = new Engine({...field, ...opts}), out = []
  while (!a.complete) {
    const stage = a.beginPass()
    let results = []
    if (stage.meshReady && !stage.reason) {
      b.loadMeshState(a.meshState())
      results = stage.steps.map(step => b.levelResult(step))
    }
    out.push(JSON.stringify(results), JSON.stringify(a.finishPass(stage, results).atlas))
  }
  return out
}
let cases = 0
for (const [fieldName, field] of Object.entries(fields)) for (const [optionName, opts] of Object.entries(options)) {
  const old = run(CompactContourAtlas, field, opts), neu = run(ContourEngine, field, opts)
  assert.deepEqual(neu, old, `${fieldName} / ${optionName}`)
  cases++
}
for (const fieldName of ['bumps', 'periodic', 'holes']) {
  assert.deepEqual(spread(ContourEngine, fields[fieldName], {minZoom: -6, maxZoom: 6}), spread(CompactContourAtlas, fields[fieldName], {minZoom: -6, maxZoom: 6}), `${fieldName}: spread levels`)
  cases++
}
for (const invalid of [{tolerance: 0}, {cacheSize: 100}, {steps: 1.5}, {preset: 'other'}, {maxPathVertices: 9999}, {passes: [{maxDepth: 30, minimumDepth: 0, boundaryDepth: 0}]}]) {
  assert.deepEqual(run(ContourEngine, fields.bumps, invalid), run(CompactContourAtlas, fields.bumps, invalid))
  cases++
}
console.log(`ContourEngine matches the current engine in ${cases} cases (fields × options, spread levels, invalid options)`)
