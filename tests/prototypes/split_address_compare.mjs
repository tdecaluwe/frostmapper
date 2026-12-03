// PROTOTYPE comparison: SplitAddressContourBuilder against the single-plane
// builder (time, evaluations, paths, field error along every path, band
// masks). Run with --experimental-loader ./tests/node-real-ol-loader.mjs;
// env: C (source | target), T, SRC, DEPTH (planeMaxDepth), SEAM, SKIP_SINGLE, ROUNDS.
import {get, getTransform} from 'ol/proj.js'
import {PROJECTION_STRINGS} from '../../src/map/projections/worker-index.js'
import {ContourAtlas} from '../../geo/contour_atlas.js'
import {DistortionField} from '../../geo/distortion_field.js'
import {SplitAddressContourBuilder} from '../../geo/split_address_contours.js'
import {BezierPath} from '../../core/bezier_path.js'
import {bandCheck} from './band_check.mjs'
const T = get(process.env.T ?? 'FROST:TRIPTYCHIAL'), Src = get(process.env.SRC ?? 'EPSG:3857'), coordinate = process.env.C ?? 'source'
const own = new DistortionField(T, Src, {coordinate, transforms: getTransform, definitions: PROJECTION_STRINGS})
const errors = atlas => {
  const e = atlas.data.extent; let max = 0, bad = 0, open = 0
  for (const p of atlas.data.paths) {
    const level = p.step / atlas.data.steps; let pm = 0
    if (!p.closed) open++
    for (const [x, y] of new BezierPath(p.points).samples(8)) {
      const v = own.at([e[0] + (x - Math.floor(x)) * (e[2] - e[0]), e[1] + y * (e[3] - e[1])])
      if (v !== null) pm = Math.max(pm, Math.abs(v - level))
    }
    max = Math.max(max, pm); if (pm > .05) bad++
  }
  return {maxError: +max.toFixed(4), pathsOver05: bad, open}
}
const perLevel = atlas => { const m = new Map(); for (const p of atlas.data.paths) m.set(p.step, (m.get(p.step) || 0) + 1); return m }
const bands = atlas => coordinate === 'source' && !process.env.T ? 'bands ' + bandCheck(atlas).map(x => `z${x.sourceZoom}: ${x.wrong}/${x.checked}`).join(', ') : ''
for (let round = 0; round < (+process.env.ROUNDS || 1); round++) {
  let single
  if (!process.env.SKIP_SINGLE) {
    const t0 = performance.now()
    for await (single of ContourAtlas.fromField(own, {steps: 4}));
    console.log(`single: ${(performance.now() - t0).toFixed(0)} ms, samples ${single.stats.samples}, nodes ${single.stats.nodes}, depthLimited ${single.stats.depthLimited}, paths ${single.data.paths.length}`, JSON.stringify(errors(single)), bands(single))
  }
  const t0 = performance.now()
  const builder = new SplitAddressContourBuilder(T, Src, {coordinate, transforms: getTransform, definitions: PROJECTION_STRINGS, steps: 4,
    ...(process.env.DEPTH ? {planeMaxDepth: +process.env.DEPTH} : {}), ...(process.env.SEAM ? {seam: +process.env.SEAM} : {})})
  let split
  for await (split of builder.stages()) {
    const s = split.stats
    console.log(`  ${split.stage}: ${s.elapsedMs.toFixed(0)} ms, samples ${s.passSamples}, nodes ${s.nodes}, maxDepth ${s.maxDepth}, meshSamples ${s.meshSamples}, depthLimited ${s.depthLimited}, levels ${s.levels}, seeds ${s.extremumSeeds}, paths ${split.data.paths.length}, ${s.termination}`, JSON.stringify(s.omitReasons))
  }
  const s = split.stats
  console.log(`split seam ${s.seam}: ${(performance.now() - t0).toFixed(0)} ms, samples ${s.samples}, transforms ${s.transforms}, paths ${split.data.paths.length}`, JSON.stringify(errors(split)), bands(split))
  if (single) {
    const a = perLevel(single), b = perLevel(split), diff = []
    for (const step of new Set([...a.keys(), ...b.keys()])) if ((a.get(step) || 0) !== (b.get(step) || 0)) diff.push(`${step}:${a.get(step) || 0}→${b.get(step) || 0}`)
    console.log('levels whose path counts differ:', diff.sort((x, y) => parseInt(x) - parseInt(y)).join(' ') || 'none')
  }
}
