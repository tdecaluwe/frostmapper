// PROTOTYPE comparison: DualPlaneContours against a single-plane build (time,
// evaluations, field error along every path, band masks). Run with
// --experimental-loader ./tests/node-real-ol-loader.mjs; env: C (source |
// target), SEAM, SKIP_SINGLE, T, SRC, ROUNDS.
import {get, getTransform} from 'ol/proj.js'
import {PROJECTION_STRINGS} from '../../src/map/projections/worker-index.js'
import {ContourAtlas} from '../../geo/contour_atlas.js'
import {DistortionField} from '../../geo/distortion_field.js'
import {DualPlaneContours} from '../../geo/dual_plane_contours.js'
import {BezierPath} from '../../core/bezier_path.js'
import {bandCheck} from './band_check.mjs'
const T = get(process.env.T ?? 'FROST:TRIPTYCHIAL'), Src = get(process.env.SRC ?? 'EPSG:3857'), coordinate = process.env.C ?? 'source'
const own = new DistortionField(T, Src, {coordinate, transforms: getTransform, definitions: PROJECTION_STRINGS})
// Field error along every path: largest |d - level|, and how many paths exceed .05.
const errors = atlas => {
  const e = atlas.data.extent; let max = 0, bad = 0, mappedMax = 0, n = 0
  for (const p of atlas.data.paths) {
    const level = p.step / atlas.data.steps; let pm = 0
    for (const [x, y] of new BezierPath(p.points).samples(8)) {
      const v = own.at([e[0] + (x - Math.floor(x)) * (e[2] - e[0]), e[1] + y * (e[3] - e[1])]); n++
      if (v !== null) pm = Math.max(pm, Math.abs(v - level))
    }
    max = Math.max(max, pm); if (pm > .05) bad++; if (p.quality?.mapped) mappedMax = Math.max(mappedMax, pm)
  }
  return {maxError: +max.toFixed(4), pathsOver05: bad, mappedMaxError: +mappedMax.toFixed(4), checkedPoints: n}
}
const summary = r => r.map(x => `z${x.sourceZoom}: ${x.wrong}/${x.checked} wrong`).join(', ')
for (let round = 0; round < (+process.env.ROUNDS || 1); round++) {
  let t0 = performance.now(), atlas
  if (!process.env.SKIP_SINGLE) {
  for await (atlas of ContourAtlas.fromField(own, {steps: 4}));
  const singleMs = performance.now() - t0
  console.log(`single ${coordinate}: ${singleMs.toFixed(0)} ms, samples ${atlas.stats.samples}, paths ${atlas.data.paths.length}`, JSON.stringify(errors(atlas)), coordinate === 'source' && !process.env.T ? 'bands ' + summary(bandCheck(atlas)) : '')
  }
  t0 = performance.now()
  const dual = await DualPlaneContours.build(T, Src, {coordinate, transforms: getTransform, definitions: PROJECTION_STRINGS, ...(process.env.SEAM ? {seam: +process.env.SEAM} : {})})
  const dualMs = performance.now() - t0, st = dual.stats
  console.log(`dual   seam ${st.seam}: ${dualMs.toFixed(0)} ms (own ${st.ownMs.toFixed(0)}, other ${st.otherMs.toFixed(0)}, map ${st.mapMs.toFixed(0)}), samples ${st.ownSamples}+${st.otherSamples}, paths ${st.ownPaths}+${st.mappedPaths} (from ${st.otherPaths}), transforms ${st.transforms}, dropped ${st.droppedCurves}, chords ${st.chords}`, JSON.stringify(errors(dual.atlas)), coordinate === 'source' && !process.env.T ? 'bands ' + summary(bandCheck(dual.atlas)) : '')
}
