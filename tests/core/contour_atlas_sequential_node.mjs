// Run with --experimental-loader ./tests/node-real-ol-loader.mjs.
// ContourAtlas.fromDistortion in-process (InlineExecutor) against the current
// builder (src/map/reprojection/bounded-contour-atlas-builder.js): every stage
// identical, and the time per stage.
import assert from 'node:assert/strict'
import {get, PROJECTION_STRINGS} from '../../src/map/projections/worker-index.js'
import {getTransform} from 'ol/proj.js'
import {BoundedProjectionContourAtlas} from '../../src/map/reprojection/bounded-contour-atlas-builder.js'
import {ContourAtlas} from '../../core/contours/contour_atlas.js'

const pairs = (process.env.PAIRS ?? 'EPSG:3035>EPSG:3857,EPSG:3031>ground,FROST:TRIPTYCHIAL>EPSG:3857').split(',').map(p => p.split('>'))
for (const [t, s] of pairs) {
  const T = get(t), S = s === 'ground' ? 'ground' : get(s)
  let t0 = performance.now()
  const old = new BoundedProjectionContourAtlas(T, S, {coordinateProjection: T, steps: 4, minZoom: -20, maxZoom: 20, start: false})
  const oldStages = []
  let r
  do { r = old.refineBlock(); oldStages.push({stage: r.stage, json: JSON.stringify(r.atlas.paths), quality: JSON.stringify(r.atlas.quality)}) } while (!r.done)
  const oldMs = performance.now() - t0
  t0 = performance.now()
  const newStages = []
  for await (const atlas of ContourAtlas.fromDistortion(T, S, {definitions: PROJECTION_STRINGS, transforms: getTransform})) {
    newStages.push({stage: atlas.stage, json: JSON.stringify(atlas.paths), quality: JSON.stringify(atlas.data.quality), complete: atlas.complete, data: atlas.data})
  }
  const newMs = performance.now() - t0
  assert.equal(newStages.length, oldStages.length, `${t}←${s}: stage count`)
  newStages.forEach((n, i) => {
    assert.equal(n.stage, oldStages[i].stage)
    assert.equal(n.json, oldStages[i].json, `${t}←${s} ${n.stage}: paths differ`)
    assert.equal(n.quality, oldStages[i].quality, `${t}←${s} ${n.stage}: quality differs`)
  })
  const last = newStages.at(-1).data
  assert.ok(newStages.at(-1).complete)
  assert.equal(last.target, t); assert.equal(last.source, s); assert.equal(last.coordinateProjection, t)
  assert.equal(last.targetDefinition, PROJECTION_STRINGS[t])
  console.log(`${t} ← ${s}: ${newStages.length} identical stages · old ${oldMs.toFixed(0)} ms · new ${newMs.toFixed(0)} ms`)
}
