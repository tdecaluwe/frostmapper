// Run with --experimental-loader ./tests/node-real-ol-loader.mjs.
// The atlas build through the worker pool on real worker threads: the current
// preparer (contour-atlas-job.js) against ContourAtlas.fromDistortion on a
// PoolExecutor. Same stages, same final atlas; time to the first stage and
// to the complete atlas, alternating which runs first.
import assert from 'node:assert/strict'
import {PROJECTION_STRINGS} from '../../src/map/projections/index.js'
import {get} from 'ol/proj.js'
import {WorkerPool} from '../../src/workers/pool.js'
import {ContourAtlasPreparer} from '../../src/map/reprojection/contour-atlas-preparer.js'
import {PoolExecutor} from '../../src/workers/pool_executor.js'
import {ContourAtlas} from '../../geo/contour_atlas.js'
import {LegacyAtlasData} from '../helpers/legacy_atlas_data.mjs'
import {NodeWorkerShim} from '../helpers/node_worker_shim.mjs'

const size = Number(process.env.POOL_SIZE ?? 3), runs = Number(process.env.RUNS ?? 2)
const pairs = (process.env.PAIRS ?? 'FROST:TRIPTYCHIAL>EPSG:3857,EPSG:3035>EPSG:3857').split(',').map(p => p.split('>'))
const pool = () => new WorkerPool({size, createWorker: () => new NodeWorkerShim()})

async function runOld(t, s) {
  const p = pool(), t0 = performance.now(), stages = []
  const data = await new ContourAtlasPreparer({pool: p}).prepare(t, s, 'target', 4, (d, stage) => stages.push({stage, ms: performance.now() - t0}))
  const ms = performance.now() - t0
  p.dispose()
  return {ms, first: stages[0].ms, stages: stages.map(x => x.stage), json: JSON.stringify(data.paths), data}
}

async function runNew(t, s) {
  const p = pool(), t0 = performance.now(), stages = []
  let last
  for await (const atlas of ContourAtlas.fromDistortion(get(t), get(s), {executor: new PoolExecutor(p), definitions: PROJECTION_STRINGS})) {
    stages.push({stage: atlas.stage, ms: performance.now() - t0})
    last = atlas
  }
  const ms = performance.now() - t0
  p.dispose()
  return {ms, first: stages[0].ms, stages: stages.map(x => x.stage), json: JSON.stringify(LegacyAtlasData.of(last.data).paths), data: LegacyAtlasData.of(last.data)}
}

for (const [t, s] of pairs) {
  const old = [], neu = []
  for (let i = 0; i < runs; i++) {
    if (i % 2) { neu.push(await runNew(t, s)); old.push(await runOld(t, s)) }
    else { old.push(await runOld(t, s)); neu.push(await runNew(t, s)) }
  }
  for (const n of neu) assert.equal(n.json, old[0].json, `${t}←${s}: final atlas differs`)
  for (const key of ['target', 'source', 'coordinateProjection', 'targetDefinition', 'sourceDefinition', 'highestSourceZoom', 'version', 'steps']) {
    assert.equal(neu[0].data[key], old[0].data[key], `${t}←${s}: ${key}`)
  }
  const fmt = list => list.map(r => `${r.first.toFixed(0)}/${r.ms.toFixed(0)}`).join(' ')
  console.log(`${t} ← ${s} (${size} workers) first stage / complete, ms · old ${fmt(old)} · new ${fmt(neu)} · stages old ${old[0].stages} new ${neu[0].stages}`)
}
