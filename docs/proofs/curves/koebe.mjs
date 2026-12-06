// Checks for the supplied-curve bend bound (docs/proofs/curves/README.md).
// Run from the repository root:
//   node --experimental-loader ./tests/node-real-ol-loader.mjs docs/proofs/curves/koebe.mjs
// 1. Conformality of f = target ∘ (spherical Mercator)⁻¹ near the edges:
//    the Cauchy–Riemann residual of central differences (inside the
//    extent: OpenLayers clamps Mercator latitude beyond it, the analytic map
//    does not; the curves are evaluated on the edge only).
// 2. The tears: neighbouring lon/lat points whose images are far apart,
//    compared across a wrapped target's seam; their latitude range (the
//    bound uses 0 for PEIRCE, [−45°, 45°] for Triptychial; tears.mjs derives
//    both).
// 3. The bound against the curve: chords of the edge curves at the steps
//    the builder takes and smaller; the curve's largest distance from each
//    chord (2,049 points) never exceeds M·h²/8.
import {get, getTransform} from 'ol/proj.js'
import {PROJECTION_STRINGS, get as wget} from '../../../src/map/projections/worker-index.js'
import {DistortionField} from '../../../geo/distortion_field.js'
const a = 6378137, P = Math.PI * a
let failures = 0
for (const [code, south, north] of [['EPSG:PEIRCE', 0, 0], ['FROST:TRIPTYCHIAL', -45, 45]]) {
  const T = code.startsWith('FROST:') ? get(code) : wget(code), S = wget('EPSG:3857')
  const f = getTransform(S, T), g = getTransform('EPSG:4326', T)
  // 1. Cauchy–Riemann: ∂f/∂x = J ∂f/∂y rotated (f_x = (u_x, v_x), f_y = (u_y, v_y): u_x = v_y, u_y = −v_x).
  let cr = 0, det = Infinity
  for (let k = 0; k < 400; k++) {
    const x = -P + 2 * P * (k + .5) / 400, y = (k % 2 ? 1 : -1) * (P - (k % 7 + .01) * .3 * a), h = 1e-3 * a
    const fx1 = f([x + h, y]), fx0 = f([x - h, y]), fy1 = f([x, y + h]), fy0 = f([x, y - h])
    const ux = (fx1[0] - fx0[0]) / (2 * h), vx = (fx1[1] - fx0[1]) / (2 * h), uy = (fy1[0] - fy0[0]) / (2 * h), vy = (fy1[1] - fy0[1]) / (2 * h)
    cr = Math.max(cr, Math.hypot(ux - vy, uy + vx) / Math.hypot(ux, vx))
    det = Math.min(det, (ux * vy - uy * vx) / (ux * ux + vx * vx))
  }
  // 2. Tears at 0.05°.
  const e = T.getExtent(), W = e[2] - e[0], period = T.canWrapX() ? W : 0, d = .05
  let lo = 90, hi = -90
  for (let lat = -89.5; lat <= 89.5; lat += d) for (let lon = -180; lon < 180 - 1.5 * d; lon += d) {
    const p = g([lon, lat])
    for (const q of [g([lon + d, lat]), g([lon, lat + d])]) {
      let dx = q[0] - p[0]
      if (period) dx -= period * Math.round(dx / period)
      if (Math.hypot(dx, q[1] - p[1]) > .02 * W) lo = Math.min(lo, lat), hi = Math.max(hi, lat + d)
    }
  }
  // 3. The bound (DistortionField's own curves and bend).
  const field = new DistortionField(T, S, {coordinate: 'target', definitions: PROJECTION_STRINGS, transforms: getTransform})
  let worst = 0, chords = 0
  for (const c of field.boundary()) {
    if (!c.bend) { console.log(code, 'no bend: FAIL'); failures++; continue }
    for (const n of [1024, 4096, 16384, 65536]) for (let i = 0; i < n; i += Math.max(1, n >> 9)) {
      const ta = i / n, tb = (i + 1) / n, pa = c.at(ta), pb = c.at(tb), M = c.bend(ta, tb, pa, pb), s = M * (tb - ta) ** 2 / 8
      let dev = 0
      const dx = pb[0] - pa[0], dy = pb[1] - pa[1], L = Math.hypot(dx, dy)
      for (let j = 1; j < 2048; j++) {
        const p = c.at(ta + (tb - ta) * j / 2048), u = Math.max(0, Math.min(1, ((p[0] - pa[0]) * dx + (p[1] - pa[1]) * dy) / (L * L)))
        dev = Math.max(dev, Math.hypot(p[0] - pa[0] - u * dx, p[1] - pa[1] - u * dy))
      }
      worst = Math.max(worst, dev / s); chords++
    }
  }
  const ok = cr < 1e-4 && det > 0 && worst <= 1 && lo >= south - d && hi <= north + d
  if (!ok) failures++
  console.log(`${code}: Cauchy–Riemann residual ${cr.toExponential(1)}, det J / |f'|² ≥ ${det.toFixed(3)}; tears at latitudes ${lo.toFixed(2)}..${hi.toFixed(2)}; ${chords} chords, largest deviation / bound ${worst.toFixed(3)} ${ok ? 'ok' : 'FAIL'}`)
}
if (failures) process.exit(1)
