// Run with --experimental-loader ./tests/node-real-ol-loader.mjs.
// ContourAtlas builds against recorded digests: every stage's data and
// statistics, on synthetic fields with option sets chosen to reach budget,
// boundary, periodic, preview and retention branches, and on projection
// distortion fields. The digests were recorded when the builder was
// bit-identical to the engine it replaced; any change to what the builder
// produces shows here. UPDATE=1 records them anew (say why in the commit).
// PAIRS adds distortion pairs (the slow FROST:TRIPTYCHIAL>EPSG:3857 is
// recorded but not run by default).
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFile, writeFile} from 'node:fs/promises'
import {get, PROJECTION_STRINGS} from '../../src/map/projections/worker-index.js'
import {getTransform} from 'ol/proj.js'
import {ContourAtlas} from '../../geo/contour_atlas.js'
import {DistortionField} from '../../geo/distortion_field.js'

const FILE = new URL('../fixtures/contour_atlas_digests.json', import.meta.url)
const update = process.env.UPDATE === '1'
const recorded = update ? {} : JSON.parse(await readFile(FILE, 'utf8'))
const digest = text => createHash('sha256').update(text).digest('hex').slice(0, 16)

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
const invalid = [{tolerance: 0}, {cacheSize: 100}, {steps: 1.5}, {preset: 'other'}, {maxPathVertices: 9999}, {passes: [{maxDepth: 30, minimumDepth: 0, boundaryDepth: 0}]}]
const pairs = ['EPSG:3035>EPSG:3857', 'EPSG:3031>ground', 'EPSG:3857>EPSG:3035@source', 'EPSG:3031>EPSG:3857@source', 'EPSG:3857>ground', ...(process.env.PAIRS?.split(',') ?? [])]
if (update && !pairs.includes('FROST:TRIPTYCHIAL>EPSG:3857')) pairs.push('FROST:TRIPTYCHIAL>EPSG:3857')

// One line per stage: stage, completeness, data, statistics (less timing).
// The field's module URL depends on where the repository is: left out.
const stageText = atlas => {
  const {elapsedMs, ...stats} = atlas.stats ?? {}, data = atlas.toData()
  if (data.field) data.field = {...data.field, module: data.field.module.split('/').pop()}
  return JSON.stringify([atlas.stage, atlas.complete, data, stats])
}
const fromField = async ({sample, ...field}, opts) => {
  try {
    const out = []
    for await (const atlas of ContourAtlas.fromField(sample, {...field, ...opts})) out.push(digest(stageText(atlas)))
    return out
  } catch (error) {
    return [`error: ${error.message}`]
  }
}
const fromDistortion = async pair => {
  const [t, s, coordinate = 'target'] = pair.split(/[>@]/), out = []
  const field = new DistortionField(get(t), s === 'ground' ? 'ground' : get(s), {coordinate, definitions: PROJECTION_STRINGS, transforms: getTransform})
  for await (const atlas of ContourAtlas.fromField(field)) {
    out.push(digest(stageText(atlas)))
  }
  return out
}

const results = {}, check = (key, value) => {
  if (update) results[key] = value
  else assert.deepEqual(value, recorded[key], `${key}: the build differs from the recorded digest`)
}
let cases = 0
for (const [fieldName, field] of Object.entries(fields)) for (const [optionName, opts] of Object.entries(options)) {
  check(`field ${fieldName} / ${optionName}`, await fromField(field, opts)); cases++
}
for (const opts of invalid) { check(`invalid ${JSON.stringify(opts)}`, await fromField(fields.bumps, opts)); cases++ }
for (const pair of pairs) {
  const t0 = performance.now()
  check(`distortion ${pair}`, await fromDistortion(pair)); cases++
  console.log(`${pair}: ${(performance.now() - t0).toFixed(0)} ms`)
}
if (update) await writeFile(FILE, JSON.stringify(results, null, 1) + '\n')
console.log(`${update ? 'Recorded' : 'Matched'} ContourAtlas digests in ${cases} cases (fields × options, invalid options, distortion pairs)`)
