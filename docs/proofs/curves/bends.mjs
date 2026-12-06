// Checks for the bend bounds of the non-conformal pairs (docs/proofs/curves/README.md §10).
// Run from the repository root:
//   node --experimental-loader ./tests/node-real-ol-loader.mjs docs/proofs/curves/bends.mjs
// For 3031>3857 (the 3857 world's south edge in the south polar
// stereographic), 3857>3031 (the 3031 square in Web Mercator) and 3857>3035
// (the LAEA Europe rectangle in Web Mercator):
// 1. The formulas the proofs read off the code (numerically, at many points):
//    - 3031: a parallel's image is a circle about the origin (|p| constant);
//    - 3031 inverse: atanh(sin φ) − e·atanh(e sin φ) − ln ρ is constant
//      (ρ = C·exp(ψ_ell(φ)): the polar stereographic's radius);
//    - LAEA: proj4's inverse equals the unit-vector form of §10.3 (λ, and φ
//      through the authalic series).
// 2. The bound against second differences of the curve (|p''| sampled at
//    1e-4 of an edge's parameter, 4,096 points per edge): never above it.
// 3. The bound against the curve (as koebe.mjs 3): over chords at the
//    builder's steps and smaller, the curve's largest distance from the chord
//    (2,047 interior points) never exceeds M·h²/8.
import {get, getTransform} from 'ol/proj.js'
import {PROJECTION_STRINGS, get as wget} from '../../../src/map/projections/worker-index.js'
import {DistortionField} from '../../../geo/distortion_field.js'
const a = 6378137
let failures = 0
const check = (ok, text) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${text}`); if (!ok) failures++ }

// 1. Formulas.
{
  const toS = getTransform('EPSG:4326', 'EPSG:3031'), fromS = getTransform('EPSG:3031', 'EPSG:4326')
  let spread = 0
  for (const lat of [-85.0511287798, -70, -50, -30]) {
    let lo = Infinity, hi = 0
    for (let k = 0; k < 3600; k++) { const p = toS([-180 + k / 10, lat]), r = Math.hypot(p[0], p[1]); lo = Math.min(lo, r); hi = Math.max(hi, r) }
    spread = Math.max(spread, (hi - lo) / hi)
  }
  check(spread < 1e-12, `3031: parallels are circles about the origin (relative radius spread ${spread.toExponential(1)})`)
  const f = 1 / 298.257223563, es = f * (2 - f), e = Math.sqrt(es)
  let c0 = null, worst = 0
  for (let k = 1; k < 400; k++) {
    const x = k * 2e4 - 4e6, y = 3e6 - k * 1e4, [, lat] = fromS([x, y]), s = Math.sin(lat * Math.PI / 180)
    const c = Math.atanh(s) - e * Math.atanh(e * s) - Math.log(Math.hypot(x, y))
    if (c0 === null) c0 = c
    worst = Math.max(worst, Math.abs(c - c0))
  }
  check(worst < 1e-9, `3031 inverse: ψ_ell(φ) − ln ρ constant (largest change ${worst.toExponential(1)})`)
  // LAEA: the unit-vector form against proj4.
  const toL = getTransform('EPSG:3035', 'EPSG:4326'), lat0 = 52 * Math.PI / 180, fl = 1 / 298.257222101, esl = fl * (2 - fl), el = Math.sqrt(esl)
  const qs = s => (1 - esl) * (s / (1 - esl * s * s) - .5 / el * Math.log((1 - el * s) / (1 + el * s)))
  const qp = qs(1), R = Math.sqrt(qp / 2), sinb1 = qs(Math.sin(lat0)) / qp, cosb1 = Math.sqrt(1 - sinb1 * sinb1)
  const dd = Math.cos(lat0) / (Math.sqrt(1 - esl * Math.sin(lat0) ** 2) * R * cosb1)
  const A0 = esl / 3 + esl * esl * .17222222222222222 + esl ** 3 * .10257936507936508, A1 = esl * esl * .06388888888888889 + esl ** 3 * .0664021164021164, A2 = esl ** 3 * .016415012942191544
  let dl = 0, dp = 0
  for (let k = 0; k < 2000; k++) {
    const x = 1.9e6 + (k * 7919 % 2000) / 2000 * 5e6, y = .9e6 + (k * 104729 % 2000) / 2000 * 4.6e6
    const qx = (x - 4321000) / a / dd, qy = (y - 3210000) / a * dd, w = qx * qx + qy * qy, g = Math.sqrt(1 - w / (4 * R * R))
    const P = [(1 - w / (2 * R * R)) * cosb1 - qy * g / R * sinb1, qx * g / R, (1 - w / (2 * R * R)) * sinb1 + qy * g / R * cosb1]
    const beta = Math.asin(P[2]), phi = beta + A0 * Math.sin(2 * beta) + A1 * Math.sin(4 * beta) + A2 * Math.sin(6 * beta)
    const [lon, lat] = toL([x, y])
    dl = Math.max(dl, Math.abs(10 + Math.atan2(P[1], P[0]) * 180 / Math.PI - lon)); dp = Math.max(dp, Math.abs(phi * 180 / Math.PI - lat))
  }
  check(dl < 1e-9 && dp < 1e-9, `3035 inverse: the unit-vector form matches proj4 (λ ${dl.toExponential(1)}°, φ ${dp.toExponential(1)}°)`)
}

// 2 and 3, on DistortionField's own curves and bends.
for (const [t, s] of [['EPSG:3031', 'EPSG:3857'], ['EPSG:3857', 'EPSG:3031'], ['EPSG:3857', 'EPSG:3035']]) {
  const T = wget(t), S = wget(s), W = T.canWrapX() ? T.getExtent()[2] - T.getExtent()[0] : 0
  const field = new DistortionField(T, S, {definitions: PROJECTION_STRINGS, transforms: getTransform})
  const sub = (p, q) => { let dx = p[0] - q[0]; if (W) dx -= W * Math.round(dx / W); return [dx, p[1] - q[1]] }
  let fd = 0, worst = 0, chords = 0, curves = 0
  for (const c of field.boundary()) {
    if (!c.bend) { check(false, `${t}>${s}: a curve without a bend`); continue }
    curves++
    const pieces = c.breaks ? [0, 1, 2, 3].map(k => [k, k + 1]) : [[c.t0, c.t1]]
    for (const [u0, u1] of pieces) {
      const span = u1 - u0
      // 2. second differences
      for (let i = 0; i < 4096; i++) {
        const h = 1e-4 * span, tm = u0 + h + (span - 2 * h) * (i + .5) / 4096
        const p0 = c.at(tm - h), p1 = c.at(tm), p2 = c.at(tm + h), d1 = sub(p2, p1), d0 = sub(p1, p0)
        const M = c.bend(tm - h, tm + h, p0, p2)
        fd = Math.max(fd, Math.hypot(d1[0] - d0[0], d1[1] - d0[1]) / (h * h) / M)
      }
      // 3. chords
      for (const n of [64, 256, 1024, 4096]) for (let i = 0; i < n; i += Math.max(1, n >> 7)) {
        const ta = u0 + span * i / n, tb = u0 + span * (i + 1) / n, pa = c.at(ta), pb = c.at(tb), M = c.bend(ta, tb, pa, pb), sg = M * (tb - ta) ** 2 / 8
        const d = sub(pb, pa), L = Math.hypot(d[0], d[1])
        let dev = 0
        for (let j = 1; j < 2048; j++) {
          const q = sub(c.at(ta + (tb - ta) * j / 2048), pa), v = Math.max(0, Math.min(1, (q[0] * d[0] + q[1] * d[1]) / (L * L)))
          dev = Math.max(dev, Math.hypot(q[0] - v * d[0], q[1] - v * d[1]))
        }
        worst = Math.max(worst, dev / sg); chords++
      }
    }
  }
  check(curves > 0 && fd <= 1 && worst <= 1, `${t}>${s}: ${curves} curves; |p''| by second differences ≤ ${fd.toFixed(3)} of the bound; ${chords} chords, largest deviation / bound ${worst.toFixed(3)}`)
}
if (failures) process.exit(1)
