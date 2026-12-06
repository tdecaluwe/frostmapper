// The analytic identities docs/proofs/projk/README.md (1) and (2) rest on,
// checked in floating point at random points:
//   (1) the Peirce plane's inverse η(u) = e^{−iπ/4}·cn(K + (1 − i)(u + K)/2, 1/√2)
//       against the PROJ port's inverse (to its own approximation error);
//   (2) cn = c0·θ2/θ4, and the Jacobi forms used for (2): 1 + η⁴ = 2·sn²·dn²,
//       |dη/du| ∝ |sn·dn| ∝ |θ1·θ3|/|θ4|², i.e. log|dη/du| − log|θ1θ3| + 2·log|θ4|
//       constant, and the field (2) equal to the η form up to a constant.
// Run from the repository root:
//   node --experimental-loader ./tests/node-real-ol-loader.mjs docs/proofs/projk/identities.mjs
import {horizontalInverse, HORIZONTAL_HALF_HEIGHT as K} from '../../../src/map/projections/peirce-horizontal.js'

const C = (re, im = 0) => ({re, im})
const add = (a, b) => C(a.re + b.re, a.im + b.im), sub = (a, b) => C(a.re - b.re, a.im - b.im)
const mul = (a, b) => C(a.re * b.re - a.im * b.im, a.re * b.im + a.im * b.re)
const div = (a, b) => { const d = b.re * b.re + b.im * b.im; return C((a.re * b.re + a.im * b.im) / d, (a.im * b.re - a.re * b.im) / d) }
const abs = a => Math.hypot(a.re, a.im)
const cos = z => C(Math.cos(z.re) * Math.cosh(z.im), -Math.sin(z.re) * Math.sinh(z.im))
const sin = z => C(Math.sin(z.re) * Math.cosh(z.im), Math.cos(z.re) * Math.sinh(z.im))
const expi = t => C(Math.cos(t), Math.sin(t))
const q = Math.exp(-Math.PI)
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
const t2 = theta(2, C(0)).re, t3 = theta(3, C(0)).re, t4 = theta(4, C(0)).re, c0 = t4 / t2
let seed = 3
const random = () => (seed = seed * 16807 % 2147483647) / 2147483647
const zOf = u => mul(add(C(K), mul(C(.5, -.5), add(u, C(K)))), C(Math.PI / (2 * K)))
const eta = u => { const z = zOf(u); return mul(expi(-Math.PI / 4), mul(C(c0), div(theta(2, z), theta(4, z)))) }

console.log('2K/π against θ3(0)²:', (2 * K / Math.PI).toFixed(15), (t3 * t3).toFixed(15))
// (1) against the PROJ port (u in units of a: the raw layout, half-height K)
let e1 = 0
for (let i = 0; i < 2000; i++) {
  const x = (random() * 4 - 2) * K, y = (random() * 2 - 1) * K
  const [lon, lat] = horizontalInverse(x, y), want = mul(C(Math.tan(Math.PI / 4 - lat / 2)), expi(lon)), got = eta(C(x, y))
  e1 = Math.max(e1, abs(sub(got, want)) / (1 + abs(want)))
}
console.log('(1) max |η − η_PROJ|/(1 + |η|):', e1.toExponential(2))
// (2) 1 + η⁴ = 2·sn²·dn², sn = (θ3(0)/θ2(0))·θ1/θ4, dn = (θ4(0)/θ3(0))·θ3/θ4, and
// log|η'| − log|θ1θ3| + 2·log|θ4| constant (η' by a central difference).
let e2 = 0, lo = Infinity, hi = -Infinity
for (let i = 0; i < 2000; i++) {
  const u = C((random() * 4 - 2) * K, (random() * 2 - 1) * K), z = zOf(u)
  const [T1, T3, T4] = [1, 3, 4].map(j => theta(j, z))
  const sn = mul(C(t3 / t2), div(T1, T4)), dn = mul(C(t4 / t3), div(T3, T4)), e = eta(u)
  const lhs = add(C(1), mul(mul(e, e), mul(e, e))), rhs = mul(C(2), mul(mul(sn, sn), mul(dn, dn)))
  e2 = Math.max(e2, abs(sub(lhs, rhs)) / (1 + abs(lhs)))
  const h = 1e-6, d = div(sub(eta(add(u, C(h))), eta(sub(u, C(h)))), C(2 * h))
  const v = Math.log(abs(d)) - Math.log(abs(mul(T1, T3))) + 2 * Math.log(abs(T4))
  if (Number.isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v) }
}
console.log('(2) max |1 + η⁴ − 2sn²dn²|/(1 + |1 + η⁴|):', e2.toExponential(2), ' spread of log|η\'| − log|θ1θ3| + 2log|θ4|:', (hi - lo).toExponential(2))
// The field (2) against the η form, for PEIRCE against the sphere's Mercator (c = −1, R = 0):
// ln2·f = ½·log|1 + η⁴| − log|α − γη| − log|δη − β| (the η form) and
// (c − 1)/2·Re log(ND) + Re log(θ1θ3) − (c + 1)/2·log Σ (the theta form, the + sign of (2)).
const al = expi(-12.5 * Math.PI / 180), de = expi(12.5 * Math.PI / 180)
let flo = Infinity, fhi = -Infinity
for (let i = 0; i < 2000; i++) {
  const u = C((random() * 4 - 2) * K, (random() * 2 - 1) * K), z = zOf(u), e = eta(u)
  const etaForm = .5 * Math.log(abs(add(C(1), mul(mul(e, e), mul(e, e))))) - Math.log(abs(al)) - Math.log(abs(mul(de, e)))
  const [T1, T2, T3, T4] = [1, 2, 3, 4].map(j => theta(j, z))
  const N = mul(mul(de, mul(expi(-Math.PI / 4), C(c0))), T2), D = mul(al, T4)
  const thetaForm = -1 * Math.log(abs(N) * abs(D)) + Math.log(abs(T1) * abs(T3))
  const v = etaForm - thetaForm
  if (Number.isFinite(v)) { flo = Math.min(flo, v); fhi = Math.max(fhi, v) }
}
console.log('(2) spread of the η form − the theta form (PEIRCE, Mercator):', (fhi - flo).toExponential(2))
