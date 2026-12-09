// Run with --experimental-loader ./tests/node-real-ol-loader.mjs.
// DistortionField's provable smoothness (geo/distortion_smoothness.js,
// docs/proofs/projk/): opt-in only (no smoothness, the same data, without
// it); on random boxes of every supported pair, K ≥ every 5th difference
// quotient |Δ⁵f|/h⁵ (all a + b = 5) of an independent float formula of the
// exact field, which itself agrees with at() up to a constant; null at the
// singular points; and a pair it cannot bound gives null everywhere.
import assert from 'node:assert/strict'
import {get, getTransform} from 'ol/proj.js'
import {DistortionField} from '../../geo/distortion_field.js'
import {PROJECTION_STRINGS, get as wget} from '../../src/map/projections/worker-index.js'
import {HORIZONTAL_HALF_HEIGHT as KE} from '../../src/map/projections/peirce-horizontal.js'

// ---- independent float formulas of the exact fields (½·log2 area ratios)
const C = (re, im = 0) => ({re, im})
const add = (a, b) => C(a.re + b.re, a.im + b.im), sub = (a, b) => C(a.re - b.re, a.im - b.im)
const mul = (a, b) => C(a.re * b.re - a.im * b.im, a.re * b.im + a.im * b.re)
const div = (a, b) => { const d = b.re * b.re + b.im * b.im; return C((a.re * b.re + a.im * b.im) / d, (a.im * b.re - a.re * b.im) / d) }
const abs = a => Math.hypot(a.re, a.im)
const cos = z => C(Math.cos(z.re) * Math.cosh(z.im), -Math.sin(z.re) * Math.sinh(z.im))
const sin = z => C(Math.sin(z.re) * Math.cosh(z.im), Math.cos(z.re) * Math.sinh(z.im))
const expi = t => C(Math.cos(t), Math.sin(t))
const q = Math.exp(-Math.PI)
// Jacobi theta functions of nome e^{−π}
const theta = (j, z) => {
  let s = C(j >= 3 ? 1 : 0)
  for (let n = 0; n < 12; n++) {
    if (j === 1) s = add(s, mul(C(2 * (-1) ** n * q ** ((n + .5) ** 2)), sin(mul(C(2 * n + 1), z))))
    if (j === 2) s = add(s, mul(C(2 * q ** ((n + .5) ** 2)), cos(mul(C(2 * n + 1), z))))
    if (j === 3 && n) s = add(s, mul(C(2 * q ** (n * n)), cos(mul(C(2 * n), z))))
    if (j === 4 && n) s = add(s, mul(C(2 * (-1) ** n * q ** (n * n)), cos(mul(C(2 * n), z))))
  }
  return s
}
const c0 = theta(4, C(0)).re / theta(2, C(0)).re
const A = 6378137, LN2 = Math.LN2, WGS = 0.00669437999014, GRS = 0.00669438002290
// η = e^{−iπ/4}·cn(K + (1 − i)(u + K)/2, 1/√2), cn = c0·θ2/θ4 at z = πv/(2K)
const etaOf = u => {
  const z = mul(add(C(KE), mul(C(.5, -.5), add(u, C(KE)))), C(Math.PI / (2 * KE)))
  return mul(expi(-Math.PI / 4), mul(C(c0), div(theta(2, z), theta(4, z))))
}
// unimodular Möbius rotations: Triptychial's pole at (−45°, 45°); Peirce's 12.5° turn
const rotation = (latp, lonp) => {
  const t = Math.PI / 2 - latp * Math.PI / 180, c2 = Math.cos(t / 2), s2 = Math.sin(t / 2), h = expi(lonp * Math.PI / 360)
  return {al: mul(h, C(c2)), be: mul(h, C(s2)), ga: div(C(-s2), h), de: div(C(c2), h)}
}
const TRIP = rotation(-45, 45), PEIRCE = {al: expi(-25 * Math.PI / 360), be: C(0), ga: C(0), de: expi(25 * Math.PI / 360)}
// ln2·(ℓ_Peirce − ℓ_Mercator-sphere), harmonic in η
const peirce = (M, eta) => {
  const e4 = mul(mul(eta, eta), mul(eta, eta))
  return .5 * Math.log(abs(add(C(1), e4))) - Math.log(abs(sub(M.al, mul(M.ga, eta)))) - Math.log(abs(sub(mul(M.de, eta), M.be)))
}
const E = (s, e) => .5 * e * (Math.log(1 - e * s) - Math.log(1 + e * s))
const bisect = (g, v) => { let lo = -1, hi = 1; for (let i = 0; i < 200; i++) { const m = (lo + hi) / 2; if (g(m) < v) lo = m; else hi = m } return (lo + hi) / 2 }
const FIELDS = {
  'trip:source': ([x, y]) => { const zeta = mul(C(Math.exp(-y / A)), expi(x / A)); return peirce(TRIP, div(add(mul(TRIP.al, zeta), TRIP.be), add(mul(TRIP.ga, zeta), TRIP.de))) / LN2 },
  'trip:target': ([x, y]) => peirce(TRIP, etaOf(C(-x / A + KE, -y / A))) / LN2,
  'EPSG:PEIRCE>EPSG:3857': ([x, y]) => peirce(PEIRCE, etaOf(C(x / A, y / A))) / LN2,
  'EPSG:3857>EPSG:PEIRCE@source': ([x, y]) => -peirce(PEIRCE, etaOf(C(x / A, y / A))) / LN2,
  'EPSG:PEIRCE>ground': ([x, y]) => {
    const eta = etaOf(C(x / A, y / A)), r = abs(eta) ** 2, s = (1 - r) / (1 + r), e4 = mul(mul(eta, eta), mul(eta, eta))
    return (.5 * Math.log(abs(add(C(1), e4))) - Math.log(1 + r) - Math.log(1 - WGS * s * s)) / LN2
  },
  'EPSG:3857>ground': ([, y]) => { const s = Math.tanh(y / A); return (-Math.log(Math.cosh(y / A)) - Math.log(1 - WGS * s * s)) / LN2 },
  'EPSG:3035>EPSG:3857@source': ([, y]) => { const s = Math.tanh(y / A); return (Math.log(1 - GRS * s * s) + Math.log(Math.cosh(y / A))) / LN2 },
  'EPSG:3031>EPSG:3857@source': ([, y]) => { const s = Math.tanh(y / A), e = Math.sqrt(WGS); return (Math.log(Math.cosh(y / A)) + .5 * Math.log(1 - WGS * s * s) - E(s, e) + Math.log(1 - s)) / LN2 },
  'EPSG:3031>EPSG:4326@source': ([, y]) => { const p = y * Math.PI / 180, s = Math.sin(p), e = Math.sqrt(WGS); return (.5 * Math.log(1 - WGS * s * s) - .5 * Math.log(Math.cos(p)) - E(s, e) + Math.log(1 - s)) / LN2 },
}
{ // 3031's plane: s from v = (x² + y²)·(t_c/(a·m_c))² = (1 + s)/(1 − s)·e^{2E(s)}
  const e = Math.sqrt(WGS), pts = -71 * Math.PI / 180, sts = Math.sin(pts)
  const mc = Math.cos(pts) / Math.sqrt(1 - WGS * sts * sts), tc = Math.tan(Math.PI / 4 + pts / 2) * Math.exp(E(sts, e))
  const v = s => (1 + s) / (1 - s) * Math.exp(2 * E(s, e))
  FIELDS['EPSG:3031>ground'] = ([x, y]) => { const s = bisect(v, (x * x + y * y) * (tc / (A * mc)) ** 2); return -(E(s, e) + .5 * Math.log(1 - WGS * s * s) - Math.log(1 - s)) / LN2 }
}
{ // 3035's plane: s from Q = qp·sin β (LAEA's inverse), q(s) = (1 − e²)(s/(1 − e²s²) + atanh(es)/e)
  const e = Math.sqrt(GRS), qf = s => (1 - GRS) * (s / (1 - GRS * s * s) + Math.atanh(e * s) / e), qp = qf(1)
  const rq = A * Math.sqrt(qp / 2), p1 = 52 * Math.PI / 180, s1 = Math.sin(p1), sinb1 = qf(s1) / qp, cosb1 = Math.sqrt(1 - sinb1 * sinb1)
  const dd = A * Math.cos(p1) / Math.sqrt(1 - GRS * s1 * s1) / (rq * cosb1)
  const s3035 = ([X, Y]) => {
    const x = (X - 4321000) / dd, y = (Y - 3210000) * dd, r2 = x * x + y * y
    return bisect(qf, qp * (sinb1 * (1 - r2 / (2 * rq * rq)) + y / rq * cosb1 * Math.sqrt(1 - r2 / (4 * rq * rq))))
  }
  FIELDS['EPSG:3035>EPSG:3857'] = p => { const s = s3035(p); return (Math.log(1 - GRS * s * s) - .5 * Math.log(1 - s * s)) / LN2 }
  FIELDS['EPSG:3857>EPSG:3035@source'] = p => -FIELDS['EPSG:3035>EPSG:3857'](p)
}

const projection = c => c.startsWith('FROST:') ? get(c) : wget(c)
const make = (name, options = {}) => {
  let t, s, coordinate
  if (name.startsWith('trip:')) [t, s, coordinate] = ['FROST:TRIPTYCHIAL', 'EPSG:3857', name.slice(5)]
  else [t, s, coordinate = 'target'] = name.split(/[>@]/)
  return new DistortionField(projection(t), s === 'ground' ? 'ground' : projection(s), {coordinate, definitions: PROJECTION_STRINGS, transforms: getTransform, ...options})
}
let seed = 11
const random = () => (seed = seed * 16807 % 2147483647) / 2147483647
const comb = (n, k) => { let r = 1; for (let i = 0; i < k; i++) r = r * (n - i) / (i + 1); return r }

// Opt-in: without it, no smoothness and the same data as before.
{
  const plain = make('EPSG:3857>ground'), data = plain.serialize()
  assert.equal(plain.smoothness, undefined)
  assert.equal('smoothness' in data, false)
  const opted = make('EPSG:3857>ground', {smoothness: true})
  assert.equal(typeof opted.smoothness[5], 'function')
  assert.equal(typeof opted.smoothness[4], 'function')
  assert.equal(opted.serialize().smoothness, true)
  const revived = DistortionField.deserialize(opted.serialize(), {projection, transforms: getTransform, definitions: PROJECTION_STRINGS})
  assert.equal(typeof revived.smoothness[5], 'function')
  assert.equal(DistortionField.deserialize(data, {projection, transforms: getTransform, definitions: PROJECTION_STRINGS}).smoothness, undefined)
  for (const p of [[0, 0], [1e6, -3e6], [-1.5e7, 1.2e7]]) assert.equal(opted.at(p), plain.at(p))
  // A 1-D plane: K per partial, ∂y⁵'s only (the field varies in y alone);
  // a 2-D one: a single K.
  const k = opted.smoothness[5]([0, 1e6, 1e6, 2e6])
  assert.ok(Array.isArray(k) && k.slice(0, 5).every(v => v === 0) && k[5] > 0, `3857>ground per partial: ${k}`)
  assert.equal(typeof make('EPSG:3035>EPSG:3857', {smoothness: true}).smoothness[5]([0, 0, 1e5, 1e5]), 'number')
}

const report = []
for (const [name, exact] of Object.entries(FIELDS)) {
  const field = make(name, {smoothness: true}), e = field.extent, W = e[2] - e[0], H = e[3] - e[1]
  // The formula is the field: at() less it is a constant (its own error ≲ 1e-5).
  const at = field.unclipped ? p => field.unclipped(p) : p => field.at(p), d = []
  for (let i = 0; i < 300; i++) {
    const p = [e[0] + random() * W, e[1] + random() * H], a = at(p), b = exact(p)
    if (a !== null && Number.isFinite(b)) d.push(a - b)
  }
  assert.ok(d.length > 30, `${name}: compared`)
  d.sort((a, b) => a - b)
  const offset = d[d.length >> 1], dev = d.map(v => Math.abs(v - offset)).sort((a, b) => a - b)
  assert.ok(dev[Math.floor(.95 * (dev.length - 1))] < 2e-5, `${name}: formula against at(): ${dev[Math.floor(.95 * (dev.length - 1))]}`)
  // Soundness: K over a box ≥ every 5th difference quotient inside it, less
  // the float formula's own rounding (≤ 32·1e-13·|f|/h⁵).
  let bounded = 0, worst = 0
  for (let b = 0; b < 24; b++) {
    const size = 10 ** (-2.7 + 2.4 * random()), bw = size * W, bh = size * H
    const x0 = e[0] + random() * (W - bw), y0 = e[1] + random() * (H - bh), K = field.smoothness[5]([x0, y0, x0 + bw, y0 + bh])
    if (K === null) continue
    // (Per partial on the 1-D planes: [0, 0, 0, 0, 0, K], each checked.)
    const Ks = Array.isArray(K) ? K : [K, K, K, K, K, K]
    assert.ok(Ks.length === 6 && Ks.every(k => k >= 0 && Number.isFinite(k)), `${name}: K`)
    bounded++
    for (let r = 0; r < 6; r++) {
      const h = Math.min(bw, bh) / (6 + 10 * random()), px = x0 + random() * (bw - 5 * h), py = y0 + random() * (bh - 5 * h)
      const v = []
      let finite = true, fmax = 0
      for (let j = 0; j <= 5 && finite; j++) {
        v.push([])
        for (let i = 0; i <= 5; i++) { const y = exact([px + i * h, py + j * h]); finite &&= Number.isFinite(y); v[j].push(y); fmax = Math.max(fmax, Math.abs(y)) }
      }
      if (!finite) continue
      for (let a = 0; a <= 5; a++) {
        let s = 0
        for (let i = 0; i <= a; i++) for (let j = 0; j <= 5 - a; j++) s += (-1) ** (5 - i - j) * comb(a, i) * comb(5 - a, j) * v[j][i]
        const quotient = Math.abs(s) / h ** 5, noise = 32e-13 * fmax / h ** 5, Ka = Ks[5 - a]
        assert.ok(quotient - noise <= Ka, `${name}: box ${[x0, y0, x0 + bw, y0 + bh]} K ${Ka} < |Δ⁵f|/h⁵ ${quotient} (a = ${a})`)
        if (noise < .05 * quotient && Ka > 0) worst = Math.max(worst, quotient / Ka)
      }
    }
  }
  assert.ok(bounded >= 12, `${name}: ${bounded} of 24 boxes bounded`)
  // K4 (order 4) likewise against every 4th difference quotient: over the
  // box (need ∞: its cover alone), and refined on its 3 × 3 cells towards a
  // need below that (the cells' bounds, their splits, the parent's where
  // less). None for the latitude planes not 1-D.
  let bounded4 = 0, worst4 = 0
  for (let b = 0; b < 16; b++) {
    const size = 10 ** (-2.7 + 2.4 * random()), bw = size * W, bh = size * H
    const x0 = e[0] + random() * (W - bw), y0 = e[1] + random() * (H - bh), box = [x0, y0, x0 + bw, y0 + bh]
    const K0 = field.smoothness[4](box, Infinity)
    if (K0 === null) continue
    const K1 = field.smoothness[4](box, K0 / 8, [bw / 3, bh / 3])
    assert.ok(K1 !== null && K1 >= 0 && K1 <= K0, `${name}: K4 refined ${K1} against ${K0}`)
    bounded4++
    for (let r = 0; r < 6; r++) {
      const h = Math.min(bw, bh) / (5 + 10 * random()), px = x0 + random() * (bw - 4 * h), py = y0 + random() * (bh - 4 * h)
      const v = []
      let finite = true, fmax = 0
      for (let j = 0; j <= 4 && finite; j++) {
        v.push([])
        for (let i = 0; i <= 4; i++) { const y = exact([px + i * h, py + j * h]); finite &&= Number.isFinite(y); v[j].push(y); fmax = Math.max(fmax, Math.abs(y)) }
      }
      if (!finite) continue
      for (let a = 0; a <= 4; a++) {
        let s = 0
        for (let i = 0; i <= a; i++) for (let j = 0; j <= 4 - a; j++) s += (-1) ** (4 - i - j) * comb(a, i) * comb(4 - a, j) * v[j][i]
        const quotient = Math.abs(s) / h ** 4, noise = 16e-13 * fmax / h ** 4
        assert.ok(quotient - noise <= K1, `${name}: box ${box} K4 ${K1} < |Δ⁴f|/h⁴ ${quotient} (a = ${a})`)
        if (noise < .05 * quotient && K1 > 0) worst4 = Math.max(worst4, quotient / K1)
      }
    }
  }
  if (name.startsWith('trip') || name.includes('PEIRCE')) assert.ok(bounded4 >= 8, `${name}: K4 on ${bounded4} of 16 boxes`)
  report.push(`${name} ${bounded}/24 bounded, max |Δ⁵f|/h⁵/K ${worst.toFixed(3)}, ${field.smoothnessStats.cells} cells ${field.smoothnessStats.ms.toFixed(0)} ms; K4 ${bounded4}/16, max |Δ⁴f|/h⁴/K4 ${worst4.toFixed(3)}`)
}

// Null at the singular points: Peirce's corners, Triptychial's in its source plane.
{
  const p = make('EPSG:PEIRCE>EPSG:3857', {smoothness: true}), e = p.extent, w = (e[2] - e[0]) * 1e-3
  for (const [x, y] of [[e[0], e[1]], [e[2], e[3]], [e[0], e[3]], [e[2], e[1]]]) assert.equal(p.smoothness[5]([x - w, y - w, x + w, y + w]), null)
  const t = make('trip:source', {smoothness: true}), f = t.extent, u = (f[2] - f[0]) * 1e-4
  // (a singular point of the Triptychial in its Mercator source plane: at() diverges there)
  const c = [f[0] + .75 * (f[2] - f[0]), (f[1] + f[3]) / 2]
  assert.equal(t.smoothness[5]([c[0] - u, c[1] - u, c[0] + u, c[1] + u]), null)
}
// at() (the builder's samples) is ill-conditioned near the other
// projection's singular point, 3035's antipode and 3031's north pole: K is
// null within the cap its error model gives (docs/proofs/stencil/ 4: about
// 2.9° and 0.125° for the default step), and wherever K is non-null at() is
// within DistortionField.STENCIL_ACCURACY (1e-6) of the field (less its
// constant).
for (const [name, lon, lat, range] of [['EPSG:3035>EPSG:3857@source', -170, -52, [2.8, 3]], ['EPSG:3031>EPSG:4326@source', 0, 90, [.12, .13]]]) {
  const field = make(name, {smoothness: true}), e = field.extent, exact = FIELDS[name], D = Math.PI / 180
  const {radius} = field.smoothnessCap
  assert.ok(field.smoothnessCap.lon === lon && field.smoothnessCap.lat === lat && radius > range[0] && radius < range[1], `${name}: cap ${JSON.stringify(field.smoothnessCap)}`)
  const plane = name.includes('3857') ? ([l, p]) => [A * l * D, A * Math.atanh(Math.sin(p * D))] : g => g
  const d = []
  for (let i = 0; i < 400; i++) {
    const p = [e[0] + (i % 20 + .5) / 20 * (e[2] - e[0]), e[1] + (Math.floor(i / 20) + .5) / 20 * (e[3] - e[1])], a = field.unclipped(p), b = exact(p)
    if (a !== null && Number.isFinite(b)) d.push(a - b)
  }
  d.sort((a, b) => a - b)
  const offset = d[d.length >> 1], u = 1e-4 * (e[3] - e[1])
  let bounded = 0, nulled = 0
  for (let i = 0; i < 600; i++) {
    const r = radius * D * 100 ** random() / 20, az = 2 * Math.PI * random(), p0 = lat * D
    const sp = Math.sin(p0) * Math.cos(r) + Math.cos(p0) * Math.sin(r) * Math.cos(az), phi = Math.asin(Math.max(-1, Math.min(1, sp)))
    const l = lon * D + Math.atan2(Math.sin(az) * Math.sin(r) * Math.cos(p0), Math.cos(r) - Math.sin(p0) * sp)
    const q = plane([((l / D + 540) % 360) - 180, phi / D])
    if (!(q[1] > e[1] && q[1] < e[3])) continue
    const K = field.smoothness[5]([q[0] - u, q[1] - u, q[0] + u, q[1] + u])
    if (r < radius * D) { assert.equal(K, null, `${name}: K within ${radius}° of the singular point (${r / D}°)`); nulled++; continue }
    const v = field.unclipped(q), b = exact(q)
    if (K === null || v === null || !Number.isFinite(b)) continue
    bounded++
    assert.ok(Math.abs(v - b - offset) <= DistortionField.STENCIL_ACCURACY, `${name}: at() off the field by ${v - b - offset} at ${r / D}° where K = ${K}`)
  }
  assert.ok(nulled > 100 && bounded > 100, `${name}: ${nulled} nulled, ${bounded} bounded`)
}
// A pair it cannot bound: smoothness null everywhere (the build unchanged).
{
  const f = make('EPSG:3031>EPSG:3035', {smoothness: true}), e = f.extent
  assert.equal(f.smoothness[5]([e[0], e[1], e[0] + (e[2] - e[0]) / 8, e[1] + (e[3] - e[1]) / 8]), null)
}
console.log(report.join('\n'))
console.log('distortion smoothness tests passed')
