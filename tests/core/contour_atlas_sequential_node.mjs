// Run with --experimental-loader ./tests/node-real-ol-loader.mjs.
// ContourAtlas.fromDistortion in-process (InlineExecutor, core/ engine) against
// the current builder (src/map/reprojection/bounded-contour-atlas-builder.js):
// every stage identical, and the time per stage.
import assert from 'node:assert/strict'
import {get, PROJECTION_STRINGS} from '../../src/map/projections/worker-index.js'
import {getTransform} from 'ol/proj.js'
import {BoundedProjectionContourAtlas} from '../../src/map/reprojection/bounded-contour-atlas-builder.js'
import {ContourAtlas} from '../../geo/contour_atlas.js'
import {LegacyAtlasData} from '../helpers/legacy_atlas_data.mjs'

// Everything the engine produces (not the identity the builders add).
const KEYS = ['version', 'orientation', 'extent', 'steps', 'minStep', 'maxStep', 'periodicX', 'quality', 'paths', 'curveFitting']
const engineJson = data => JSON.stringify(KEYS.map(key => data[key]))

const pairs = (process.env.PAIRS ?? 'EPSG:3035>EPSG:3857,EPSG:3031>ground,FROST:TRIPTYCHIAL>EPSG:3857').split(',').map(p => p.split(/[>@]/))
for (const [t, s, coordinate = 'target'] of pairs) {
  const T = get(t), S = s === 'ground' ? 'ground' : get(s)
  let t0 = performance.now()
  const old = new BoundedProjectionContourAtlas(T, S, {coordinateProjection: coordinate === 'source' ? S : T, steps: 4, minZoom: -20, maxZoom: 20, start: false})
  const oldStages = []
  let r
  do { r = old.refineBlock(); oldStages.push({stage: r.stage, json: engineJson(r.atlas)}) } while (!r.done)
  const oldMs = performance.now() - t0
  t0 = performance.now()
  const newStages = []
  for await (const atlas of ContourAtlas.fromDistortion(T, S, {coordinate, definitions: PROJECTION_STRINGS, transforms: getTransform})) {
    newStages.push({stage: atlas.stage, json: engineJson(LegacyAtlasData.of(atlas.data)), complete: atlas.complete, data: atlas.data})
  }
  const newMs = performance.now() - t0
  assert.equal(newStages.length, oldStages.length, `${t}←${s}: stage count`)
  newStages.forEach((n, i) => {
    assert.equal(n.stage, oldStages[i].stage)
    assert.equal(n.json, oldStages[i].json, `${t}←${s} ${n.stage}: atlas differs`)
  })
  const last = newStages.at(-1).data
  assert.ok(newStages.at(-1).complete)
  assert.equal(last.target, t); assert.equal(last.source, s); assert.equal(last.coordinateProjection, coordinate === 'source' ? s : t)
  assert.equal(last.targetDefinition, PROJECTION_STRINGS[t])
  console.log(`${t} ← ${s} (${coordinate}): ${newStages.length} identical stages · old ${oldMs.toFixed(0)} ms · new ${newMs.toFixed(0)} ms`)
}
