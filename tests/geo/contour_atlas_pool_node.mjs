// Run with --experimental-loader ./tests/node-real-ol-loader.mjs.
// A DistortionField's ContourAtlas through the worker pool on real worker threads
// (levels spread over workers) against the same build in-process: the same
// stages with the same data. Reports the time to the first stage and to the
// complete atlas on the pool (RUNS builds per pair).
import assert from 'node:assert/strict'
import {PROJECTION_STRINGS} from '../../src/map/projections/index.js'
import {get, getTransform} from 'ol/proj.js'
import {WorkerPool} from '../../src/workers/pool.js'
import {PoolExecutor} from '../../src/workers/pool_executor.js'
import {ContourAtlas} from '../../geo/contour_atlas.js'
import {DistortionField} from '../../geo/distortion_field.js'
import {NodeWorkerShim} from '../helpers/node_worker_shim.mjs'

const size = Number(process.env.POOL_SIZE ?? 3), runs = Number(process.env.RUNS ?? 2)
const pairs = (process.env.PAIRS ?? 'FROST:TRIPTYCHIAL>EPSG:3857,EPSG:3035>EPSG:3857').split(',').map(p => p.split('>'))

async function build(t, s, executor) {
  const t0 = performance.now(), stages = []
  for await (const atlas of ContourAtlas.fromField(new DistortionField(get(t), get(s), {definitions: PROJECTION_STRINGS, transforms: getTransform}), {executor})) {
    stages.push({stage: atlas.stage, ms: performance.now() - t0, json: JSON.stringify(atlas.toData())})
  }
  return {stages, first: stages[0].ms, ms: performance.now() - t0}
}

for (const [t, s] of pairs) {
  const inline = await build(t, s), pooled = []
  for (let i = 0; i < runs; i++) {
    const pool = new WorkerPool({size, createWorker: () => new NodeWorkerShim()})
    pooled.push(await build(t, s, new PoolExecutor(pool)))
    pool.dispose()
  }
  for (const run of pooled) {
    assert.deepEqual(run.stages.map(x => x.stage), inline.stages.map(x => x.stage), `${t}←${s}: stages`)
    run.stages.forEach((x, i) => assert.equal(x.json, inline.stages[i].json, `${t}←${s} ${x.stage}: the pool's atlas differs`))
  }
  const ms = list => list.map(r => `${r.first.toFixed(0)}/${r.ms.toFixed(0)}`).join(' ')
  console.log(`${t} ← ${s}: ${inline.stages.map(x => x.stage)} identical on ${size} workers · first stage / complete, ms · pool ${ms(pooled)} · in-process ${ms([inline])}`)
}
