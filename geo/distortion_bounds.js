// The K model: a proved upper bound K on every 4th partial ∂⁴f/∂xᵃ∂yᵇ
// (a + b = 4) of a DistortionField's exact values over a box of its plane,
// or none (UNBOUNDED) where nothing is proved. The spline's Hermite part is
// ∝ K·L⁴ (spline/certificate.js), so K is what lets a leaf be certified.
//
// Outward-rounded interval arithmetic over the projection formulas below,
// with two outputs the spline's K cover uses:
//   - cell(box, 'both') → [lo, hi]: hi the enclosure, lo a lower end that
//     every box meeting `box` exceeds (the K cover's "fail" stop);
//   - cellDT / cell5DT: the harmonic theta model's bound through a disc
//     Taylor model (point jets at the box centre, the remainder from box
//     jets), ×1.0–1.2 of the sampled sup on leaf boxes where the plain
//     interval cell overestimates by ×40–400.
// kModel (at the end) builds the model from the field's serialize(): the
// projection codes and definitions.
//
// The field at a point is ℓ_S − ℓ_T of its geographic position g, ℓ_P =
// ½·log2 of P's area element per (λ, φ) (DistortionField's comment; ground is
// the ellipsoid). Every supported projection has ℓ in closed form:
//
//   latitude-only (s = sin φ):  ℓ·ln2 = c·¼·log(1 − s²) + Σ w·log(poly(s))
//     3857 (spherical Mercator on geodetic latitudes)   c = −1
//     4326 (degrees)                                    c = 0
//     ground, 3035 (equal area)                         c = 1, −log(1 − e²s²)
//     3031 (polar stereographic, lat_ts −71°)           c = 1, −½·log(1 − e²s²)
//                                  + (e/2)·log((1 − es)/(1 + es)) − log(1 − s)
//   conformal on the sphere: PEIRCE (Peirce quincuncial, horizontal) and
//     FROST:TRIPTYCHIAL (the same, pole-rotated and scrolled). With ζ =
//     tan(π/4 − φ/2)·e^{iλ}, η = M(ζ) the Möbius rotation and the Peirce
//     scale k = (1 + |η|²)/√|1 + η⁴| (Peirce's 4 singular points: η⁴ = −1).
//
// and each plane's inverse is analytic: s = tanh(y/a) (3857), sin(y°)
// (4326), the solution of a polynomial ODE in a polynomial of (x, y) (3031,
// 3035), or a Jacobi elliptic function (Peirce planes: η = e^{−iπ/4}·cn(v,
// 1/√2), v affine in the plane point; cn = c0·θ2/θ4 in theta functions of
// nome e^{−π}). K is then computed, not estimated:
//   - In a Mercator plane against a Peirce projection the field is harmonic,
//     f = Re G/ln2 with G = ½·Σ_k log(e^{iz/a} − r_k) + linear (r_k the
//     singular points), so |∂⁴f| ≤ |G⁽⁴⁾|/ln2 in every direction, in closed
//     form (Eulerian polynomials), bounded over the box's polar sector exactly.
//   - In a Peirce plane: Taylor-mode interval arithmetic through the theta
//     series (tails bounded); the harmonic part through complex jets
//     (|∂⁴ Re G| ≤ |G⁽⁴⁾|), the rest (where the other projection is not
//     conformal) through real jets in x and y.
//   - Latitude-only planes against latitude-only projections (1-D: f varies
//     in y only) through the ODE recurrences.
//   - The 2-D latitude planes (3031, 3035): f = h(t(x, y)), t the plane's
//     simple variable as a box jet in (x/a, y/a) (3031: k·(x² + y²); 3035:
//     the authalic Q = q_p·sin β through the inverse oblique LAEA), h the
//     univariate jet in t of the latitude terms (the same ODE recurrences,
//     over the box's t range), composed to order 4 (composeOrd: Faà di
//     Bruno in jet form). No series is truncated (the inverse authalic
//     latitude is the ODE's solution, not its series): every coefficient is
//     a finite recurrence, so there is no tail to bound.
// Only the exact field is bounded: what at() adds to it (the stencil's
// truncation, the Peirce series' approximation, edge extrapolation; measured
// ≤ ~5e-6 away from singular points) is evaluation error, the builder's δ.
//
// Pure computation, no I/O: runs in a browser worker.

// ---------------------------------------------------------------- intervals
// [lo, hi], widened outward after every operation: by one ulp for the
// correctly rounded ones (+ − × ÷ √), by 4 ulps for Math's elementary
// functions (V8's are within 1).
const EPS = 2 ** -52, LIB = 4 * EPS, TINY = Number.MIN_VALUE
const UNBOUNDED = new Error('unbounded')
const fail = () => { throw UNBOUNDED }
// V8's Math.hypot (math.tq MathHypot) for two arguments, in JS: bitwise the same result (checked on 2·10⁷ random
// pairs incl. subnormals, ±0, ±∞, NaN), without the builtin's FixedDoubleArray and boxed result per call
const hypot2 = (a, b) => { const x = Math.abs(a), y = Math.abs(b); if (x === Infinity || y === Infinity) return Infinity; if (x !== x || y !== y) return NaN
  const m = x > y ? x : y; if (m === 0) return 0; const p = x / m, q = y / m; return Math.sqrt(p * p + q * q) * m }
const dn = x => x - (Math.abs(x) * EPS + TINY), up = x => x + (Math.abs(x) * EPS + TINY)
const dnl = x => x - (Math.abs(x) * LIB + TINY), upl = x => x + (Math.abs(x) * LIB + TINY)
const exact = x => [x, x]
const FACT_N = n => { let f = 1; for (let i = 2; i <= n; i++) f *= i; return f }
const num = x => [dn(x), up(x)]
const ZERO = exact(0), ONE = exact(1)
const ia = (a, b) => [dn(a[0] + b[0]), up(a[1] + b[1])]
const is = (a, b) => [dn(a[0] - b[1]), up(a[1] - b[0])]
const ineg = a => [-a[1], -a[0]]
const im = (a, b) => {
  const p = a[0] * b[0], q = a[0] * b[1], r = a[1] * b[0], s = a[1] * b[1]
  const lo = Math.min(p, q, r, s), hi = Math.max(p, q, r, s)
  if (!(lo <= hi)) fail()
  return [dn(lo), up(hi)]
}
const irec = b => { if (!(b[0] > 0 || b[1] < 0)) fail(); return [dn(1 / b[1]), up(1 / b[0])] }
const id = (a, b) => im(a, irec(b))
const isq = a => a[0] >= 0 ? [dn(a[0] * a[0]), up(a[1] * a[1])] : a[1] <= 0 ? [dn(a[1] * a[1]), up(a[0] * a[0])] : [0, up(Math.max(a[0] * a[0], a[1] * a[1]))]
const isqrt = a => { if (!(a[0] >= 0)) fail(); return [Math.max(0, dn(Math.sqrt(a[0]))), up(Math.sqrt(a[1]))] }
const iexp = a => [Math.max(0, dnl(Math.exp(a[0]))), upl(Math.exp(a[1]))]
const ilog = a => { if (!(a[0] > 0)) fail(); return [dnl(Math.log(a[0])), upl(Math.log(a[1]))] }
const isinh = a => [dnl(Math.sinh(a[0])), upl(Math.sinh(a[1]))]
const itanh = a => [Math.max(-1, dnl(Math.tanh(a[0]))), Math.min(1, upl(Math.tanh(a[1])))]
const icosh = a => {
  const m = Math.max(Math.abs(a[0]), Math.abs(a[1])), l = a[0] <= 0 && a[1] >= 0 ? 0 : Math.min(Math.abs(a[0]), Math.abs(a[1]))
  return [Math.max(1, dnl(Math.cosh(l))), upl(Math.cosh(m))]
}
const iabs = a => a[0] >= 0 ? a : a[1] <= 0 ? ineg(a) : [0, Math.max(-a[0], a[1])]
const mag = a => Math.max(Math.abs(a[0]), Math.abs(a[1]))
// cos over an interval: its extremes inside (2kπ: 1, (2k+1)π: −1), found
// with a margin that can only include one too many.
const TAU = 2 * Math.PI
const hits = (a, phase) => {
  const k = Math.ceil((a[0] - phase) / TAU - 1e-9)
  return k * TAU + phase <= a[1] + 1e-9 * (1 + Math.abs(a[1]))
}
const icos = a => {
  if (!(a[1] - a[0] < 6)) return [-1, 1]
  const c0 = Math.cos(a[0]), c1 = Math.cos(a[1])
  return [hits(a, Math.PI) ? -1 : Math.max(-1, dnl(Math.min(c0, c1))), hits(a, 0) ? 1 : Math.min(1, upl(Math.max(c0, c1)))]
}
const isin = a => {
  if (!(a[1] - a[0] < 6)) return [-1, 1]
  const s0 = Math.sin(a[0]), s1 = Math.sin(a[1])
  return [hits(a, -Math.PI / 2) ? -1 : Math.max(-1, dnl(Math.min(s0, s1))), hits(a, Math.PI / 2) ? 1 : Math.min(1, upl(Math.max(s0, s1)))]
}
// the same interval functions on scalars, the result written to out[o], out[o + 1]: no array per call
const hitsS = (a0, a1, phase) => { const k = Math.ceil((a0 - phase) / TAU - 1e-9); return k * TAU + phase <= a1 + 1e-9 * (1 + Math.abs(a1)) }
const icosS = (a0, a1, out, o) => { if (!(a1 - a0 < 6)) { out[o] = -1; out[o + 1] = 1; return } const c0 = Math.cos(a0), c1 = Math.cos(a1)
  out[o] = hitsS(a0, a1, Math.PI) ? -1 : Math.max(-1, dnl(Math.min(c0, c1))); out[o + 1] = hitsS(a0, a1, 0) ? 1 : Math.min(1, upl(Math.max(c0, c1))) }
const isinS = (a0, a1, out, o) => { if (!(a1 - a0 < 6)) { out[o] = -1; out[o + 1] = 1; return } const s0 = Math.sin(a0), s1 = Math.sin(a1)
  out[o] = hitsS(a0, a1, -Math.PI / 2) ? -1 : Math.max(-1, dnl(Math.min(s0, s1))); out[o + 1] = hitsS(a0, a1, Math.PI / 2) ? 1 : Math.min(1, upl(Math.max(s0, s1))) }
const icoshS = (a0, a1, out, o) => { const m = Math.max(Math.abs(a0), Math.abs(a1)), l = a0 <= 0 && a1 >= 0 ? 0 : Math.min(Math.abs(a0), Math.abs(a1))
  out[o] = Math.max(1, dnl(Math.cosh(l))); out[o + 1] = upl(Math.cosh(m)) }
const isinhS = (a0, a1, out, o) => { out[o] = dnl(Math.sinh(a0)); out[o + 1] = upl(Math.sinh(a1)) }
const isqS = (a0, a1, out, o) => { if (a0 >= 0) { out[o] = dn(a0 * a0); out[o + 1] = up(a1 * a1) } else if (a1 <= 0) { out[o] = dn(a1 * a1); out[o + 1] = up(a0 * a0) } else { out[o] = 0; out[o + 1] = up(Math.max(a0 * a0, a1 * a1)) } }
// icosS … isinhS with the interval read from S[i], S[i + 1] and written to S[o], S[o + 1] (the same operations)
const icosA = (S, i, o) => { const a0 = S[i], a1 = S[i + 1]; if (!(a1 - a0 < 6)) { S[o] = -1; S[o + 1] = 1; return } const c0 = Math.cos(a0), c1 = Math.cos(a1)
  S[o] = hitsS(a0, a1, Math.PI) ? -1 : Math.max(-1, dnl(Math.min(c0, c1))); S[o + 1] = hitsS(a0, a1, 0) ? 1 : Math.min(1, upl(Math.max(c0, c1))) }
const isinA = (S, i, o) => { const a0 = S[i], a1 = S[i + 1]; if (!(a1 - a0 < 6)) { S[o] = -1; S[o + 1] = 1; return } const s0 = Math.sin(a0), s1 = Math.sin(a1)
  S[o] = hitsS(a0, a1, -Math.PI / 2) ? -1 : Math.max(-1, dnl(Math.min(s0, s1))); S[o + 1] = hitsS(a0, a1, Math.PI / 2) ? 1 : Math.min(1, upl(Math.max(s0, s1))) }
const icoshA = (S, i, o) => { const a0 = S[i], a1 = S[i + 1], m = Math.max(Math.abs(a0), Math.abs(a1)), l = a0 <= 0 && a1 >= 0 ? 0 : Math.min(Math.abs(a0), Math.abs(a1))
  S[o] = Math.max(1, dnl(Math.cosh(l))); S[o + 1] = upl(Math.cosh(m)) }
const isinhA = (S, i, o) => { const a0 = S[i], a1 = S[i + 1]; S[o] = dnl(Math.sinh(a0)); S[o + 1] = upl(Math.sinh(a1)) }
const ZB = new Float64Array(4)
const PI = num(Math.PI), LN2 = num(Math.LN2)
const iscale = (a, k) => im(a, exact(k))
const idivn = (a, k) => id(a, exact(k))

// ----------------------------------------------------- complex intervals
// {re, im}: a rectangle.
const cx = (re, im = ZERO) => ({re, im})
const cadd = (a, b) => cx(ia(a.re, b.re), ia(a.im, b.im))
const csub = (a, b) => cx(is(a.re, b.re), is(a.im, b.im))
const cmul = (a, b) => cx(is(im(a.re, b.re), im(a.im, b.im)), ia(im(a.re, b.im), im(a.im, b.re)))
const creal = (a, r) => cx(im(a.re, r), im(a.im, r))
const crec = b => {
  const n = ia(isq(b.re), isq(b.im))
  if (!(n[0] > 0)) fail()
  return cx(id(b.re, n), ineg(id(b.im, n)))
}
const cdiv = (a, b) => cmul(a, crec(b))
const ccos = z => cx(im(icos(z.re), icosh(z.im)), ineg(im(isin(z.re), isinh(z.im))))
const csin = z => cx(im(isin(z.re), icosh(z.im)), im(icos(z.re), isinh(z.im)))
const cneg = a => cx(ineg(a.re), ineg(a.im))
const cabsHi = z => upl(hypot2(mag(z.re), mag(z.im)))
const cabsLo = z => {
  const d = v => v[0] <= 0 && v[1] >= 0 ? 0 : Math.min(Math.abs(v[0]), Math.abs(v[1]))
  return Math.max(0, dnl(hypot2(d(z.re), d(z.im))))
}
const cexpi = t => cx(icos(t), isin(t)) // e^{it}, t a real interval
const CZERO = cx(ZERO), CONE = cx(ONE)
const czero = z => z === CZERO

// ------------------------------------------------------------------- jets
// Degree-5 Taylor jets over a box: parts[k] holds the homogeneous degree-k
// coefficients (1 of them in one variable; k + 1 in two, by the power of
// y), each an interval holding the exact coefficient at every point of the
// box. The recurrences are the univariate ones along every direction, so
// they hold for the homogeneous parts (polynomials in the direction).
const N = 6 // (jets to order 6; K4 cells still stop at ORD)
const ORD = 4 // (every bound here is on the 4th partials)
const R = { // real intervals
  zero: ZERO, add: ia, sub: is, mul: im, neg: ineg, int: (a, k) => iscale(a, k), divInt: idivn, rec: irec, isZero: a => a === ZERO,
}
const C = { // complex intervals
  zero: CZERO, add: cadd, sub: csub, mul: cmul, neg: cneg, int: (a, k) => creal(a, exact(k)), divInt: (a, k) => creal(a, irec(exact(k))), rec: crec, isZero: czero,
}
const zeros = (F, k, dim) => new Array(dim === 1 ? 1 : k + 1).fill(F.zero)
// (Real intervals: accumulated in place, the same outward rounding as im
// then ia, with no interval allocated per product.)
const imR = (p, q) => {
  const a = p[0] * q[0], b = p[0] * q[1], c = p[1] * q[0], d = p[1] * q[1]
  const l = dn(Math.min(a, b, c, d)), h = up(Math.max(a, b, c, d))
  if (!(l <= h)) fail()
  return [l, h]
}
const pmulR = (P, Q) => {
  if (P.length === 1 && Q.length === 1) return [P[0] === ZERO || Q[0] === ZERO ? ZERO : imR(P[0], Q[0])]
  const n = P.length + Q.length - 1, lo = new Array(n).fill(0), hi = new Array(n).fill(0), used = new Array(n).fill(false)
  for (let i = 0; i < P.length; i++) {
    const p = P[i]
    if (p === ZERO) continue
    const p0 = p[0], p1 = p[1]
    for (let j = 0; j < Q.length; j++) {
      const q = Q[j]
      if (q === ZERO) continue
      const a = p0 * q[0], b = p0 * q[1], c = p1 * q[0], d = p1 * q[1]
      const l = dn(Math.min(a, b, c, d)), h = up(Math.max(a, b, c, d))
      if (!(l <= h)) fail()
      const k = i + j
      if (used[k]) { lo[k] = dn(lo[k] + l); hi[k] = up(hi[k] + h) } else { lo[k] = l; hi[k] = h; used[k] = true }
    }
  }
  const out = new Array(n)
  for (let k = 0; k < n; k++) out[k] = used[k] ? [lo[k], hi[k]] : ZERO
  return out
}
const pmul = (F, P, Q) => {
  if (F === R) return pmulR(P, Q)
  const out = new Array(P.length + Q.length - 1).fill(F.zero)
  for (let i = 0; i < P.length; i++) {
    if (F.isZero(P[i])) continue
    for (let j = 0; j < Q.length; j++) if (!F.isZero(Q[j])) out[i + j] = F.isZero(out[i + j]) ? F.mul(P[i], Q[j]) : F.add(out[i + j], F.mul(P[i], Q[j]))
  }
  return out
}
const padd = (F, P, Q) => P.map((p, i) => F.isZero(p) ? Q[i] : F.isZero(Q[i]) ? p : F.add(p, Q[i]))
const psub = (F, P, Q) => P.map((p, i) => F.isZero(Q[i]) ? p : F.isZero(p) ? F.neg(Q[i]) : F.sub(p, Q[i]))
const pscale = (F, P, c) => P.map(p => F.isZero(p) ? p : F.mul(p, c))
const pint = (F, P, k) => P.map(p => F.isZero(p) ? p : F.int(p, k))
const pdivInt = (F, P, k) => P.map(p => F.isZero(p) ? p : F.divInt(p, k))

// A jet's order n is its parts' count − 1: N unless made shorter (constant / variable with n < N; the K cells of the
// 2-D latitude planes use n = ORD). Every recurrence's degree-k part reads its operands' parts ≤ k only, so a jet
// truncated at n holds the same parts 0..n as the full one; operands share one order.
class Jet {
  constructor(F, dim, parts) { this.F = F; this.dim = dim; this.parts = parts }
  get n() { return this.parts.length - 1 }
  static constant(F, dim, c, n = N) {
    const parts = [[c]]
    for (let k = 1; k <= n; k++) parts.push(zeros(F, k, dim))
    return new Jet(F, dim, parts)
  }
  // The variable of `axis` (0: x, 1: y) over the interval v.
  static variable(dim, v, axis, n = N) {
    const j = Jet.constant(R, dim, v, n)
    j.parts[1] = dim === 1 ? [ONE] : axis === 0 ? [ONE, ZERO] : [ZERO, ONE]
    return j
  }
  map(f) { return new Jet(this.F, this.dim, this.parts.map(f)) }
  add(b) { return new Jet(this.F, this.dim, this.parts.map((p, k) => padd(this.F, p, b.parts[k]))) }
  sub(b) { return new Jet(this.F, this.dim, this.parts.map((p, k) => psub(this.F, p, b.parts[k]))) }
  scale(c) { return this.map(p => pscale(this.F, p, c)) }
  addConstant(c) { const parts = this.parts.slice(); parts[0] = [this.F.add(parts[0][0], c)]; return new Jet(this.F, this.dim, parts) }
  mul(b) {
    const F = this.F, parts = [], n = this.parts.length - 1
    if (F === R && this.dim === 1) {
      const u = this.parts, v = b.parts
      for (let k = 0; k <= n; k++) {
        let s = ZERO
        for (let i = 0; i <= k; i++) {
          const p = u[i][0], q = v[k - i][0]
          if (p === ZERO || q === ZERO) continue
          const m = imR(p, q)
          s = s === ZERO ? m : ia(s, m)
        }
        parts.push([s])
      }
      return new Jet(F, 1, parts)
    }
    if (F === R) { // two variables: each part accumulated in place
      const u = this.parts, v = b.parts
      for (let k = 0; k <= n; k++) {
        const lo = new Array(k + 1).fill(0), hi = new Array(k + 1).fill(0), used = new Array(k + 1).fill(false)
        for (let i = 0; i <= k; i++) {
          const P = u[i], Q = v[k - i]
          for (let a = 0; a < P.length; a++) {
            const p = P[a]
            if (p === ZERO) continue
            for (let c = 0; c < Q.length; c++) {
              const q = Q[c]
              if (q === ZERO) continue
              const w = p[0] * q[0], x = p[0] * q[1], y = p[1] * q[0], z = p[1] * q[1]
              const l = dn(Math.min(w, x, y, z)), h = up(Math.max(w, x, y, z))
              if (!(l <= h)) fail()
              const m = a + c
              if (used[m]) { lo[m] = dn(lo[m] + l); hi[m] = up(hi[m] + h) } else { lo[m] = l; hi[m] = h; used[m] = true }
            }
          }
        }
        const out = new Array(k + 1)
        for (let m = 0; m <= k; m++) out[m] = used[m] ? [lo[m], hi[m]] : ZERO
        parts.push(out)
      }
      return new Jet(F, this.dim, parts)
    }
    for (let k = 0; k <= n; k++) {
      let s = zeros(F, k, this.dim)
      for (let i = 0; i <= k; i++) s = padd(F, s, pmul(F, this.parts[i], b.parts[k - i]))
      parts.push(s)
    }
    return new Jet(F, this.dim, parts)
  }
  // The degree-k part of this·b alone.
  mulPart(b, k) {
    const F = this.F
    let s = zeros(F, k, this.dim)
    for (let i = 0; i <= k; i++) s = padd(F, s, pmul(F, this.parts[i], b.parts[k - i]))
    return s
  }
  div(b) {
    const F = this.F, inv = F.rec(b.parts[0][0]), r = [[F.mul(this.parts[0][0], inv)]]
    for (let k = 1; k <= this.parts.length - 1; k++) {
      let s = this.parts[k]
      for (let j = 1; j <= k; j++) s = psub(F, s, pmul(F, b.parts[j], r[k - j]))
      r.push(pscale(F, s, inv))
    }
    return new Jet(F, this.dim, r)
  }
  // log u, with value(u0) the constant term (unused by the others).
  // (upTo: the parts up to that degree only; the others are not computed.)
  log(value = null, upTo = this.parts.length - 1) {
    const F = this.F, u = this.parts, inv = F.rec(u[0][0]), L = [[value === null ? F.zero : value(u[0][0])]]
    for (let k = 1; k <= upTo; k++) {
      let s = zeros(F, k, this.dim)
      for (let j = 1; j < k; j++) s = padd(F, s, pint(F, pmul(F, L[j], u[k - j]), j))
      L.push(pscale(F, psub(F, u[k], pdivInt(F, s, k)), inv))
    }
    return new Jet(F, this.dim, L)
  }
  exp() { // real only
    const F = this.F, u = this.parts, E = [[iexp(u[0][0])]]
    for (let k = 1; k <= u.length - 1; k++) {
      let s = zeros(F, k, this.dim)
      for (let j = 1; j <= k; j++) s = padd(F, s, pint(F, pmul(F, u[j], E[k - j]), j))
      E.push(pdivInt(F, s, k))
    }
    return new Jet(F, this.dim, E)
  }
  sqrt() { // real only
    const F = this.F, u = this.parts, r0 = isqrt(u[0][0]), inv = irec(iscale(r0, 2)), r = [[r0]]
    for (let k = 1; k <= u.length - 1; k++) {
      let s = u[k]
      for (let j = 1; j < k; j++) s = psub(F, s, pmul(F, r[j], r[k - j]))
      r.push(pscale(F, s, inv))
    }
    return new Jet(F, this.dim, r)
  }
  tanh() { // real only: t' = (1 − t²)·u'
    const F = this.F, u = this.parts, t = [[itanh(u[0][0])]], w = [[is(ONE, isq(t[0][0]))]]
    for (let k = 1; k <= u.length - 1; k++) {
      let s = zeros(F, k, this.dim)
      for (let j = 1; j <= k; j++) s = padd(F, s, pint(F, pmul(F, u[j], w[k - j]), j))
      t.push(pdivInt(F, s, k))
      let tt = zeros(F, k, this.dim)
      for (let j = 0; j <= k; j++) tt = padd(F, tt, pmul(F, t[j], t[k - j]))
      w.push(tt.map(F.neg))
    }
    return new Jet(F, this.dim, t)
  }
  sincos() { // real only: (sin, cos)' = (cos, −sin)·u'
    const F = this.F, u = this.parts, S = [[isin(u[0][0])]], Co = [[icos(u[0][0])]]
    for (let k = 1; k <= u.length - 1; k++) {
      let s = zeros(F, k, this.dim), c = zeros(F, k, this.dim)
      for (let j = 1; j <= k; j++) {
        s = padd(F, s, pint(F, pmul(F, u[j], Co[k - j]), j))
        c = psub(F, c, pint(F, pmul(F, u[j], S[k - j]), j))
      }
      S.push(pdivInt(F, s, k)); Co.push(pdivInt(F, c, k))
    }
    return [new Jet(F, this.dim, S), new Jet(F, this.dim, Co)]
  }
  // The largest a!·b!·|c_ab| over degree 5: a bound on every 5th partial.
  fifth() {
    const P = this.parts[ORD], fact = [1, 1, 2, 6, 24, 120]
    let k = 0
    for (let b = 0; b < P.length; b++) {
      const a = this.dim === 1 ? ORD : ORD - b, f = fact[a] * fact[this.dim === 1 ? 0 : b]
      k = Math.max(k, upl(mag(P[b]) * f))
    }
    return k
  }
}
// The jet of s solving ds = G(s)·dv (G a jet function) with s0 its value
// enclosure: s_k = (1/k)·Σ_j j·v_j·g_(k−j).
const solve = (v, s0, G) => {
  const F = R, s = Jet.constant(F, v.dim, s0, v.n)
  for (let k = 1; k <= v.n; k++) {
    const g = G(s).parts
    let t = zeros(F, k, v.dim)
    for (let j = 1; j <= k; j++) t = padd(F, t, pint(F, pmul(F, v.parts[j], g[k - j]), j))
    s.parts[k] = pdivInt(F, t, k)
  }
  return s
}
// A polynomial (coefficient intervals, ascending) of a jet.
const poly = (u, coefficients) => {
  let r = Jet.constant(u.F, u.dim, coefficients[coefficients.length - 1], u.n)
  for (let i = coefficients.length - 2; i >= 0; i--) r = r.mul(u).addConstant(coefficients[i])
  return r
}
// The value enclosure of s = h⁻¹(t) over t ∈ [t0, t1], h increasing on
// [lo, hi] (with h(lo) ≤ t ≤ h(hi) for every t the field takes): float
// bisection, then a check in interval arithmetic that h(s_lo) ≤ t0 and
// h(s_hi) ≥ t1.
const invert = (h, hf, t, lo, hi) => {
  const find = v => { let a = lo, b = hi; for (let i = 0; i < 80; i++) { const m = (a + b) / 2; if (hf(m) < v) a = m; else b = m } return (a + b) / 2 }
  const side = (v, below) => {
    const s = find(v)
    for (const d of [1e-13, 1e-10, 1e-7, 1e-4]) {
      const c = below ? Math.max(lo, s - d) : Math.min(hi, s + d)
      if (c === (below ? lo : hi)) return c
      try { const y = h(exact(c)); if (below ? y[1] <= v : y[0] >= v) return c } catch {}
    }
    return below ? lo : hi
  }
  return [side(t[0], true), side(t[1], false)]
}

// ------------------------------------------------------------ projections
const A = 6378137
const ellipsoid = rf => { const f = irec(num(rf)), e2 = is(iscale(f, 2), isq(f)); return {e2, e: isqrt(e2)} }
const WGS84 = ellipsoid(298.257223563), GRS80 = ellipsoid(298.257222101)
const deg = d => im(exact(d), id(PI, exact(180)))
const half = a => idivn(a, 2)
// ℓ·ln2 of a latitude-only projection: c·¼·log(1 − s²) + Σ w·log(p(s)).
const latitude = (c, terms = []) => ({kind: 'latitude', c, terms})
const ground = e => latitude(1, [[exact(-1), [ONE, ZERO, ineg(e.e2)]]])
const STERE = (() => {
  const {e2, e} = WGS84
  return latitude(1, [[exact(-.5), [ONE, ZERO, ineg(e2)]], [half(e), [ONE, ineg(e)]], [ineg(half(e)), [ONE, e]], [exact(-1), [ONE, exact(-1)]]])
})()
// Peirce: η = M(ζ) = (αζ + β)/(γζ + δ), αδ − βγ = 1, and the plane point w
// (metres) at u = σ·w/a + u0 of the horizontal layout (a square per
// hemisphere, half-side K(1/√2)).
const KE = [1.8540746773013717, 1.8540746773013721] // K(1/√2), and the layout's own constant
const peirce = (al, be, ga, de, sigma, u0) => ({kind: 'peirce', al, be, ga, de, sigma, u0})
const PEIRCE = (() => {
  const h = cexpi(deg(-12.5))
  return peirce(h, CZERO, CZERO, cexpi(deg(12.5)), 1, CZERO)
})()
const TRIPTYCHIAL = (() => {
  // ob_tran with o_lat_p −45°, o_lon_p 45°: a rotation by θ = 90° − (−45°)
  // about the y axis, then by 45° about the polar axis (h = e^{i·45°/2}).
  const t = deg(135 / 2), c2 = icos(t), s2 = isin(t), h = cexpi(deg(22.5))
  return peirce(creal(h, c2), creal(h, s2), creal(crec(h), ineg(s2)), creal(crec(h), c2), -1, cx(KE))
})()
// A singular point of a projection, where at() in a plane mapped through it
// is ill-conditioned (docs/proofs/stencil/ 4): at angular distance δ, the
// area's condition cond(δ) and the stencil's bend c = h/δ for a step of h
// radians on the ground; `noise(δ, h)`, the relative error in the area that
// the projection's own rounding brings (0: none above the stencil's).
//   LAEA's antipode: radially ρ = 2R·cos(δ/2) (compressed by δ/2), around
//     stretched by 2/δ: cond = 4/δ². proj's forward takes ρ from 1 + cos c,
//     c = π − δ, which cancels: its absolute error ε makes ρ off by
//     relatively ε/δ², differenced over the radial step δh/2: 4ε/(δ³h).
//   The polar stereographic's far pole: conformal, ρ ∝ 1/δ: cond = 1.
const SINGULAR = {
  antipode: (lon, lat) => ({lon, lat, condition: d => 4 / (d * d), noise: (d, h) => 4 * EPS / (d * d * d * h)}),
  pole: (lon, lat) => ({lon, lat, condition: () => 1, noise: () => 0}),
}
const DEFINITIONS = new Map([
  ['+proj=merc +a=6378137 +b=6378137 +lat_ts=0 +lon_0=0 +x_0=0 +y_0=0 +k=1 +units=m +nadgrids=@null +wktext +no_defs', {...latitude(-1), plane: 'mercator'}],
  ['+proj=longlat +datum=WGS84 +no_defs', {...latitude(0), plane: 'lonlat'}],
  ['ground:wgs84-ecef-area', ground(WGS84)],
  ['+proj=laea +lat_0=52 +lon_0=10 +x_0=4321000 +y_0=3210000 +ellps=GRS80 +units=m +no_defs', {...ground(GRS80), plane: 'laea', singular: SINGULAR.antipode(-170, -52)}],
  ['+proj=stere +lat_0=-90 +lat_ts=-71 +lon_0=0 +x_0=0 +y_0=0 +datum=WGS84 +units=m +no_defs', {...STERE, plane: 'stere', singular: SINGULAR.pole(0, 90)}],
  ['+proj=peirce_q +lon_0=25 +shape=horizontal +units=m +no_defs', {...PEIRCE, plane: 'theta'}],
  ['+proj=pipeline +step +proj=ob_tran +o_proj=peirce_q +o_lat_p=-45 +o_lon_p=45 +o_type=horizontal +o_scrollx=-0.25 +step +proj=affine +s11=-1 +s12=0 +s21=0 +s22=-1', {...TRIPTYCHIAL, plane: 'theta'}],
])
// OpenLayers' own codes, when no definition is given.
const CODES = {'EPSG:3857': '+proj=merc +a=6378137 +b=6378137 +lat_ts=0 +lon_0=0 +x_0=0 +y_0=0 +k=1 +units=m +nadgrids=@null +wktext +no_defs'}

// ℓ_S − ℓ_T of two latitude projections, as Σ w·log(p(s)).
const difference = (S, T) => {
  const terms = new Map()
  const put = (w, p) => {
    const key = p.map(c => c.join(':')).join('|'), t = terms.get(key)
    terms.set(key, t ? [ia(t[0], w), p] : [w, p])
  }
  if (S.c !== T.c) { const w = exact((S.c - T.c) / 4); put(w, [ONE, exact(-1)]); put(w, [ONE, ONE]) }
  for (const [P, sign] of [[S, 1], [T, -1]]) for (const [w, p] of P.terms) put(sign > 0 ? w : ineg(w), p)
  return [...terms.values()].filter(([w]) => !(w[0] === 0 && w[1] === 0))
}
const ofS = (s, terms) => {
  let f = null
  for (const [w, p] of terms) { const t = poly(s, p).log().scale(w); f = f ? f.add(t) : t }
  return f ?? Jet.constant(R, s.dim, ZERO, s.n)
}

// The planes of latitude projections. Each gives t, the plane's simple
// variable over a box (y/a for 3857, φ for 4326: an interval; the ODE's
// argument for 3031 and 3035: a box jet in x/a, y/a, to order ORD), and h(u, terms): the jet
// of f in t at the interval point u (a univariate jet), s with it. The pair
// a·log(1 − s) + b·log(1 + s) is taken in closed form where it has one
// (3857: −(a + b)·log cosh(y/a) + linear; 4326: (a + b)·log cos φ −
// (a − b)·atanh(sin φ)): its parts' large 5th derivatives cancel.
const integrate = j => { const parts = [[ZERO]]; for (let k = 1; k <= j.n; k++) parts.push(pdivInt(R, j.parts[k - 1], k)); return new Jet(R, j.dim, parts) }
const pairKey = p => p.map(c => c.join(':')).join('|')
const LOG_M = pairKey([ONE, exact(-1)]), LOG_P = pairKey([ONE, ONE])
const split = terms => {
  let a = ZERO, b = ZERO
  const rest = []
  for (const [w, p] of terms) { const key = pairKey(p); if (key === LOG_M) a = w; else if (key === LOG_P) b = w; else rest.push([w, p]) }
  return {a, b, rest}
}
const nonzero = w => !(w[0] === 0 && w[1] === 0)
const TANH_PI = Math.tanh(Math.PI)
const implicit = ({t, s0, G}) => ({
  yOnly: false, scale: A, t,
  h(u, {a, b, rest}) {
    const s = solve(u, s0(u.parts[0][0]), G)
    return {s, f: ofS(s, [...rest, ...nonzero(a) ? [[a, [ONE, exact(-1)]]] : [], ...nonzero(b) ? [[b, [ONE, ONE]]] : []])}
  },
})
// x² + y² of two box jets, its constant part x0² + y0² through isq (an interval product of x0 with itself would
// straddle 0 for a box about the axis)
const r2Of = (x, y) => { const r = x.mul(x).add(y.mul(y)); r.parts[0] = [ia(isq(x.parts[0][0]), isq(y.parts[0][0]))]; return r }
const latitudePlanes = {
  mercator: {
    yOnly: true, scale: A,
    t: ([, y0, , y1]) => [dn(dn(y0) / A), up(up(y1) / A)],
    h(u, {a, b, rest}) {
      const s = u.tanh()
      let f = ofS(s, rest)
      const w = ia(a, b)
      if (nonzero(w)) f = f.add(integrate(s).scale(ineg(w)))
      return {s, f}
    },
  },
  lonlat: {
    yOnly: true, scale: id(exact(180), PI)[0],
    t: ([, y0, , y1]) => im([y0, y1], id(PI, exact(180))),
    h(u, {a, b, rest}) {
      const [s, c] = u.sincos()
      let f = ofS(s, rest)
      const w = ia(a, b), v = is(a, b)
      if (nonzero(w)) f = f.add(integrate(s.div(c)).scale(ineg(w)))
      if (nonzero(v)) f = f.add(integrate(Jet.constant(R, 1, ONE).div(c)).scale(ineg(v)))
      return {s, f}
    },
  },
  laea: (() => {
    const {e2, e} = GRS80, one = is(ONE, e2)
    const qf = s => im(one, ia(id(s, is(ONE, im(e2, isq(s)))), id(half(is(ilog(ia(ONE, im(e, s))), ilog(is(ONE, im(e, s))))), e)))
    const qp = qf(ONE), rq = isqrt(half(qp)), p1 = deg(52), s1 = isin(p1), sinb1 = id(qf(s1), qp), cosb1 = isqrt(is(ONE, isq(sinb1)))
    const dd = id(icos(p1), im(im(isqrt(is(ONE, im(e2, isq(s1)))), rq), cosb1))
    const kx = irec(im(dd, rq)), ky = id(dd, rq)
    const qfloat = s => { const E2 = e2[0], E = e[0]; return (1 - E2) * (s / (1 - E2 * s * s) + Math.atanh(E * s) / E) }
    const g = irec(iscale(one, 2)), m = [ONE, ZERO, ineg(e2)]
    return implicit({
      // Q = qp·sin β, sin β = sinβ1·(1 − ρ²/2) + υ·cosβ1·√(1 − ρ²/4): ρ, υ in rq
      t([x0, y0, x1, y1]) {
        const x = Jet.variable(2, [dn(dn(x0 - 4321000) / A), up(up(x1 - 4321000) / A)], 0, ORD).scale(kx)
        const y = Jet.variable(2, [dn(dn(y0 - 3210000) / A), up(up(y1 - 3210000) / A)], 1, ORD).scale(ky)
        const r2 = r2Of(x, y)
        const ab = r2.scale(exact(-.5)).addConstant(ONE).scale(sinb1).add(y.mul(r2.scale(exact(-.25)).addConstant(ONE).sqrt()).scale(cosb1))
        return ab.scale(qp)
      },
      s0: Q => invert(qf, qfloat, Q, -1, 1),
      // ds/dQ = (1 − e²s²)²/(2(1 − e²))
      G: s => { const p = poly(s, m); return p.mul(p).scale(g) },
    })
  })(),
  stere: (() => {
    const {e2, e} = WGS84, one = is(ONE, e2)
    const E2 = s => iexp(im(e, is(ilog(is(ONE, im(e, s))), ilog(ia(ONE, im(e, s))))))
    const pts = deg(-71), sts = isin(pts), mc = id(icos(pts), isqrt(is(ONE, im(e2, isq(sts))))), tc = im(id(ia(ONE, sts), icos(pts)), isqrt(E2(sts)))
    const k = isq(id(tc, mc)), g = irec(iscale(one, 2)), m = [ONE, ZERO, ineg(e2)]
    const v = s => im(id(ia(ONE, s), is(ONE, s)), E2(s))
    const vfloat = s => (1 + s) / (1 - s) * Math.exp(e[0] * (Math.log(1 - e[0] * s) - Math.log(1 + e[0] * s)))
    return implicit({
      // v = t² = (x² + y²)·(t_c/(a·m_c))² = (1 + s)/(1 − s)·E(s)²
      t([x0, y0, x1, y1]) {
        const x = Jet.variable(2, [dn(dn(x0) / A), up(up(x1) / A)], 0, ORD), y = Jet.variable(2, [dn(dn(y0) / A), up(up(y1) / A)], 1, ORD)
        return r2Of(x, y).scale(k)
      },
      s0: V => invert(v, vfloat, V, -1, 1),
      // ds/dv = (1 − s)²·(1 − e²s²)/(2(1 − e²)·E(s)²)
      G: s => {
        const es = s.scale(e), E = es.scale(exact(-1)).addConstant(ONE).log(ilog).sub(es.addConstant(ONE).log(ilog)).scale(e).exp()
        const o = s.scale(exact(-1)).addConstant(ONE)
        return o.mul(o).mul(poly(s, m)).div(E).scale(g)
      },
    })
  })(),
}
// f∘t to degree ORD, f a univariate jet in t over T0 (f.parts[k] ∋ f⁽ᵏ⁾(τ)/k! at every τ ∈ T0) and t a box jet whose
// constant part T0 holds t(p) at every point p of the box: Faà di Bruno in jet form, the degree-ORD part
//   [f∘t]_ORD = Σ_{k=1..ORD} f_k·[dᵏ]_ORD,  d = t − t(p) (t's parts of degree ≥ 1),
// exact at every p (the Taylor series of f at t(p) in the increment d, whose kth power starts at degree k), so the
// interval sum holds every point's coefficient. Only the degree-ORD part is returned (all fifth() reads).
const composeOrd = (f, t) => {
  const dim = t.dim, d = [zeros(R, 0, dim)]
  for (let m = 1; m <= ORD; m++) d.push(t.parts[m])
  let pow = d, top = pscale(R, d[ORD], f.parts[1][0])
  for (let k = 2; k <= ORD; k++) { // pow = dᵏ⁻¹ (parts below k − 1 zero) → dᵏ, to degree ORD
    const next = []
    for (let m = 0; m <= ORD; m++) { let s = zeros(R, m, dim); for (let i = 1; i <= m - (k - 1); i++) s = padd(R, s, pmulR(d[i], pow[m - i])); next.push(s) }
    pow = next
    top = padd(R, top, pscale(R, pow[ORD], f.parts[k][0]))
  }
  const parts = [[f.parts[0][0]]]
  for (let k = 1; k < ORD; k++) parts.push(zeros(R, k, dim))
  parts.push(top)
  return new Jet(R, dim, parts)
}

// (speed) The degree-`upTo` part of log J for a one-variable complex jet J,
// with the same interval operations as Jet.log, in the same order, on [re lo, re hi, im lo, im hi]
// arrays (one allocation per operation, none per interval). A part that is the shared zero
// (CZERO) anywhere: Jet.log itself, whose zero-skipping this does not replicate.
const fimR = (a0, a1, b0, b1, out, o) => {
  const p = a0 * b0, q = a0 * b1, r = a1 * b0, s = a1 * b1
  const lo = Math.min(p, q, r, s), hi = Math.max(p, q, r, s)
  if (!(lo <= hi)) fail()
  out[o] = dn(lo); out[o + 1] = up(hi)
}
const FT = new Float64Array(8)
// fimR with its operands read from arrays: [A[ao], A[ao+1]]·[Bv[bo], Bv[bo+1]]; fimRk: × the exact integer k
const fimRA = (A, ao, Bv, bo, out, o) => { const a0 = A[ao], a1 = A[ao + 1], b0 = Bv[bo], b1 = Bv[bo + 1]
  const p = a0 * b0, q = a0 * b1, r = a1 * b0, s = a1 * b1
  const lo = Math.min(p, q, r, s), hi = Math.max(p, q, r, s)
  if (!(lo <= hi)) fail()
  out[o] = dn(lo); out[o + 1] = up(hi) }
// k > 0 (the callers' k = 1 … 8): the least product is a0·k, the largest a1·k (rounding is monotone; a ±0 there is made
// the same by dn/up below)
const fimRk = (A, ao, k, out, o) => { const a0 = A[ao], a1 = A[ao + 1]
  const lo = a0 * k, hi = a1 * k
  if (!(lo <= hi)) fail()
  out[o] = dn(lo); out[o + 1] = up(hi) }
// cmul(a, b): re = is(im(a.re, b.re), im(a.im, b.im)), im = ia(im(a.re, b.im), im(a.im, b.re))
const fcmul = (a, b) => {
  fimR(a[0], a[1], b[0], b[1], FT, 0); fimR(a[2], a[3], b[2], b[3], FT, 2)
  fimR(a[0], a[1], b[2], b[3], FT, 4); fimR(a[2], a[3], b[0], b[1], FT, 6)
  return [dn(FT[0] - FT[3]), up(FT[1] - FT[2]), dn(FT[4] + FT[6]), up(FT[5] + FT[7])]
}
// creal(a, r): cx(im(a.re, r), im(a.im, r))
const fcreal = (a, r0, r1) => { const o = [0, 0, 0, 0]; fimR(a[0], a[1], r0, r1, o, 0); fimR(a[2], a[3], r0, r1, o, 2); return o }
const fcadd = (a, b) => [dn(a[0] + b[0]), up(a[1] + b[1]), dn(a[2] + b[2]), up(a[3] + b[3])]
const fcsub = (a, b) => [dn(a[0] - b[1]), up(a[1] - b[0]), dn(a[2] - b[3]), up(a[3] - b[2])]
const flat = z => [z.re[0], z.re[1], z.im[0], z.im[1]]
const LPU = new Float64Array(4 * 8), LPL = new Float64Array(4 * 8), LPT = new Float64Array(4), LPS = new Float64Array(4), LPD = new Float64Array(4), LPI = new Float64Array(4)
// out[oo..] = a·b (fcmul's operations): a, b at offsets in their arrays
const fcmulTo = (A, ao, Bv, bo, out, oo) => {
  fimR(A[ao], A[ao + 1], Bv[bo], Bv[bo + 1], FT, 0); fimR(A[ao + 2], A[ao + 3], Bv[bo + 2], Bv[bo + 3], FT, 2)
  fimR(A[ao], A[ao + 1], Bv[bo + 2], Bv[bo + 3], FT, 4); fimR(A[ao + 2], A[ao + 3], Bv[bo], Bv[bo + 1], FT, 6)
  out[oo] = dn(FT[0] - FT[3]); out[oo + 1] = up(FT[1] - FT[2]); out[oo + 2] = dn(FT[4] + FT[6]); out[oo + 3] = up(FT[5] + FT[7])
}
const logPart = (J, upTo) => {
  const P = J.parts
  if (J.F !== C || J.dim !== 1 || upTo > 7) return J.log(null, upTo).parts[upTo][0]
  for (let k = 0; k <= upTo; k++) if (P[k][0] === CZERO) return J.log(null, upTo).parts[upTo][0]
  const u = LPU, L = LPL
  for (let k = 0; k <= upTo; k++) { const z = P[k][0], o = 4 * k; u[o] = z.re[0]; u[o + 1] = z.re[1]; u[o + 2] = z.im[0]; u[o + 3] = z.im[1] }
  { const r = crec(P[0][0]); LPI[0] = r.re[0]; LPI[1] = r.re[1]; LPI[2] = r.im[0]; LPI[3] = r.im[1] }
  for (let k = 1; k <= upTo; k++) {
    // s = Σ_{j<k} j·L_j·u_{k−j} (fcreal(fcmul(…), j, j), summed by fcadd)
    let has = false
    for (let j = 1; j < k; j++) {
      fcmulTo(L, 4 * j, u, 4 * (k - j), LPT, 0)
      fimR(LPT[0], LPT[1], j, j, LPT, 0); fimR(LPT[2], LPT[3], j, j, LPT, 2)
      if (!has) { LPS[0] = LPT[0]; LPS[1] = LPT[1]; LPS[2] = LPT[2]; LPS[3] = LPT[3]; has = true }
      else { LPS[0] = dn(LPS[0] + LPT[0]); LPS[1] = up(LPS[1] + LPT[1]); LPS[2] = dn(LPS[2] + LPT[2]); LPS[3] = up(LPS[3] + LPT[3]) }
    }
    const o = 4 * k
    if (has) { // d = u_k − s·[dn(1/k), up(1/k)] (fcsub(u[k], fcreal(s, …)))
      const r = 1 / k, r0 = dn(r), r1 = up(r)
      fimR(LPS[0], LPS[1], r0, r1, LPS, 0); fimR(LPS[2], LPS[3], r0, r1, LPS, 2)
      LPD[0] = dn(u[o] - LPS[1]); LPD[1] = up(u[o + 1] - LPS[0]); LPD[2] = dn(u[o + 2] - LPS[3]); LPD[3] = up(u[o + 3] - LPS[2])
    } else { LPD[0] = u[o]; LPD[1] = u[o + 1]; LPD[2] = u[o + 2]; LPD[3] = u[o + 3] }
    fcmulTo(LPD, 0, LPI, 0, L, o)
  }
  const o = 4 * upTo
  return cx([L[o], L[o + 1]], [L[o + 2], L[o + 3]])
}

// ------------------------------------------------------- theta functions
// θ1..θ4 of nome q = e^{−π} (Jacobi's lemniscatic case, k = 1/√2):
// θ1 = 2Σ(−1)ⁿq^((n+½)²) sin((2n+1)z), θ2 = 2Σq^((n+½)²) cos((2n+1)z),
// θ3,4 = 1 + 2Σ(±1)ⁿq^(n²) cos(2nz); the jet of each at Z + t (Z a complex
// rectangle), the series' tail bounded by Σ|c_n|·m⁵·cosh(m·|Im z|).
const TERMS = 4, FACT = [1, 1, 2, 6, 24, 120, 720] // (5 → 4, K changes ≤ 4e-13 relative, mostly smaller: fewer rounded terms; the tail bound covers n ≥ TERMS) (TERMS 7 → 5; the tail bound covers n ≥ TERMS; K changes ≤ 7e-13 relative, the cell ~10% faster)
const thetaCoefficients = (() => {
  const out = {}
  for (const j of [1, 2, 3, 4]) {
    out[j] = []
    for (let n = j <= 2 ? 0 : 1; n < TERMS + 40; n++) {
      const p = j <= 2 ? (n + .5) ** 2 : n * n, sign = (j === 1 || j === 4) && n % 2 ? -1 : 1
      const m = j <= 2 ? 2 * n + 1 : 2 * n, c = iscale(iexp(ineg(im(PI, exact(p)))), 2 * sign)
      // (the k-th Taylor coefficient's factor c·mᵏ/k!)
      out[j].push({m, c, p, ck: [0, 1, 2, 3, 4, 5, 6].map(k => im(c, id(exact(m ** k), exact(FACT[k]))))})
    }
  }
  return out
})()
const tailOf = (terms, B) => {
  let tail = 0
  for (let t = TERMS; t < terms.length; t++) {
    const {m, p} = terms[t], b = upl(2 * Math.exp(-Math.PI * p * (1 - 1e-15) + m * B) * m ** 6)
    tail = up(tail + b)
    if (b < tail * 1e-20 && t > TERMS + 2) { tail = up(tail * 2); break }
    if (t === terms.length - 1) fail()
  }
  if (!Number.isFinite(tail)) fail()
  return tail
}
const thetaJet = (j, Z, trig = new Map(), K = N) => { // K: the parts 0..K only (each part's operations are independent of the others': the same values)
  // (speed: the same interval operations, in the same order, on plain
  // numbers; no interval or complex object per term. acc: per k, re lo, hi, im lo, hi.)
  const acc = new Float64Array(4 * (N + 1))
  if (j >= 3) acc[0] = 1, acc[1] = 1
  const terms = thetaCoefficients[j]
  for (let t = 0; t < TERMS; t++) {
    const {m, ck} = terms[t]
    // (cos, sin of mZ: shared by θ1 and θ2, and by θ3 and θ4)
    let cs = trig.get(m)
    if (!cs) { const W = creal(Z, exact(m)), c = icos(W.re), sn = isin(W.re), ch = icosh(W.im), sh = isinh(W.im); trig.set(m, cs = [cx(im(c, ch), ineg(im(sn, sh))), cx(im(sn, ch), im(c, sh))]) } // (= [ccos(W), csin(W)], each real function once)
    const cw = cs[0], sw = cs[1]
    // the k-th derivative of sin or cos at W: a rotation of (sin, cos)
    for (let k = 0; k <= K; k++) {
      const r = k % 4
      let D, neg
      if (j === 1) D = r % 2 === 0 ? sw : cw, neg = r >= 2
      else D = r % 2 === 0 ? cw : sw, neg = r === 1 || r === 2
      const a0 = neg ? -D.re[1] : D.re[0], a1 = neg ? -D.re[0] : D.re[1], b0 = neg ? -D.im[1] : D.im[0], b1 = neg ? -D.im[0] : D.im[1]
      const c = ck[k], c0 = c[0], c1 = c[1]
      let p = a0 * c0, q = a0 * c1, u = a1 * c0, v = a1 * c1
      let lo = Math.min(p, q, u, v), hi = Math.max(p, q, u, v)
      if (!(lo <= hi)) fail()
      const r0 = dn(lo), r1 = up(hi)
      p = b0 * c0, q = b0 * c1, u = b1 * c0, v = b1 * c1
      lo = Math.min(p, q, u, v), hi = Math.max(p, q, u, v)
      if (!(lo <= hi)) fail()
      const i0 = dn(lo), i1 = up(hi), o = 4 * k
      acc[o] = dn(acc[o] + r0); acc[o + 1] = up(acc[o + 1] + r1); acc[o + 2] = dn(acc[o + 2] + i0); acc[o + 3] = up(acc[o + 3] + i1)
    }
  }
  // Tail: n ≥ TERMS, each coefficient's term ≤ |c|·m⁶·cosh(m·B) (≥ |c|·mᵏ/k!·cosh(m·B), k ≤ 6).
  // (θ1, θ2 have the same (m, p), as θ3, θ4: the tail computed once per pair, cached with the trig values)
  const tk = j <= 2 ? -1 : -2
  let tail = trig.get(tk)
  if (tail === undefined) { tail = tailOf(terms, mag(Z.im)); trig.set(tk, tail) }
  const parts = []
  for (let k = 0; k <= K; k++) { const o = 4 * k; parts.push([cx([dn(acc[o] + -tail), up(acc[o + 1] + tail)], [dn(acc[o + 2] + -tail), up(acc[o + 3] + tail)])]) }
  return new Jet(C, 1, parts)
}
const theta0 = j => thetaJet(j, cx(ZERO)).parts[0][0].re
const C0 = id(theta0(4), theta0(2)) // cn = c0·θ2/θ4
const EMIPI4 = cx(isqrt(half(ONE)), ineg(isqrt(half(ONE)))) // e^{−iπ/4}

// ------------------------------------------------------------------ models
// Each model bounds K over a cell [x0, y0, x1, y1] (plane coordinates),
// throwing UNBOUNDED where it cannot.
function latitudeModel(plane, terms, sLimit) {
  const p = latitudePlanes[plane], parts = split(terms), divisor = im(LN2, exact(dn(dn(dn(p.scale ** ORD)))))
  return {
    yOnly: p.yOnly,
    cell(box, lower = false) {
      if (!p.yOnly) return cell2(box, lower)
      const t = p.t(box), t0 = t
      const {s, f} = p.h(Jet.variable(1, t0, 0), parts)
      const s0 = s.parts[0][0]
      if (sLimit && !(s0[0] >= -sLimit && s0[1] <= sLimit)) fail()
      return id(exact(f.fifth()), divisor)[1]
    },
  }
  // 2-D latitude planes (3031, 3035): f = h(t(x, y)), t the plane's box jet in (x/a, y/a) (3031: k·(x² + y²); 3035: the
  // authalic Q = q_p·sin β of the inverse LAEA), h's univariate jet in t over the box's t range T0 (the latitude ODE,
  // s = sin φ, and the log terms), composed to order 4 (composeOrd). No domain limit (sLimit): the formula is the
  // field's analytic extension, finite up to the singular points, where an operation's enclosure throws (3031: the
  // south pole, log(1 + s) at s = −1, and the north pole, log(1 − s); 3035: the antipode, √(1 − ρ²/4) at ρ = 2).
  // lower: [lo, hi], lo = max i!·j!·mig(c_ij)/(ln2·A⁴) (c_ij the degree-4 coefficients, mig: the least |·| over the
  // interval): every point of the box has a 4th partial that large, so every enclosure over a box meeting this one is
  // at least lo.
  function cell2(box, lower) {
    if (!(box[0] <= box[2] && box[1] <= box[3]) || !box.every(Number.isFinite)) fail()
    const t = p.t(box), T0 = t.parts[0][0]
    if (!(T0[0] <= T0[1])) fail()
    const g = composeOrd(p.h(Jet.variable(1, T0, 0, ORD), parts).f, t)
    const hi = id(exact(g.fifth()), divisor)[1]
    if (!(hi < Infinity)) fail()
    if (lower !== 'both' && lower !== true) return hi
    const P = g.parts[ORD], fact = [1, 1, 2, 6, 24]
    let m = 0
    for (let b = 0; b < P.length; b++) { const c = P[b], mig = c[0] > 0 ? c[0] : c[1] < 0 ? -c[1] : 0; m = Math.max(m, dnl(mig * fact[ORD - b] * fact[b])) }
    const lo = Math.max(0, id(exact(m), divisor)[0])
    return lower === true ? lo : [lo, hi]
  }
}

// A Mercator plane against a Peirce projection: f·ln2 = Re G + linear, G =
// ½·Σ_k log(e^{iz/a} − r_k) (r_k = M⁻¹(e^{iπ(2k+1)/4}), the singular
// points), so ∂⁵f is within |G⁽⁵⁾|/ln2 = ½·a⁻⁵·Σ_k |q_k·A4(q_k)|/|1 − q_k|⁵
// /ln2, q_k = e^{iz/a}/r_k, A4(q) = 1 + 11q + 11q² + q³ (Eulerian).
function mercatorPeirceModel(P) {
  const roots = [1, 3, 5, 7].map(k => {
    const eta = cexpi(im(PI, exact(k / 4)))
    const r = cdiv(csub(cmul(P.de, eta), P.be), csub(P.al, cmul(P.ga, eta)))
    const rr = [cabsLo(r), cabsHi(r)]
    // arg r: from its corners (the rectangle is tiny and off the axis)
    const corners = [[r.re[0], r.im[0]], [r.re[0], r.im[1]], [r.re[1], r.im[0]], [r.re[1], r.im[1]]].map(([x, y]) => Math.atan2(y, x))
    let lo = Math.min(...corners), hi = Math.max(...corners)
    if (hi - lo > Math.PI) { const shifted = corners.map(t => t < 0 ? t + TAU : t); lo = Math.min(...shifted); hi = Math.max(...shifted) }
    if (!(rr[0] > 0) || hi - lo > 1e-6) throw Error('Peirce singular points not located')
    return {r: rr, arg: [dnl(lo) - 1e-15, upl(hi) + 1e-15]}
  })
  const K0 = up(id(half(ONE), im(LN2, exact(A ** ORD)))[1])
  // The least |1 − ρe^{it}| over ρ ∈ [r0, r1], t ∈ [t0, t1].
  const nearest = (r0, r1, t0, t1) => {
    if (t1 - t0 >= TAU - 1e-9) return r0 <= 1 && r1 >= 1 ? 0 : dn(Math.min(Math.abs(1 - r0), Math.abs(1 - r1)))
    const k = Math.floor((t0 + Math.PI) / TAU)
    t0 = t0 - k * TAU - 1e-12; t1 = t1 - k * TAU + 1e-12
    if (t0 <= 0 && t1 >= 0 || t1 >= TAU) return r0 <= 1 && r1 >= 1 ? 0 : dn(Math.min(dn(1 - r1) > 0 ? dn(1 - r1) : Infinity, dn(r0 - 1) > 0 ? dn(r0 - 1) : Infinity))
    const t = t0 > 0 && t0 <= TAU - t1 ? t0 : t1, c = icos(exact(t)), s2 = isq(isin(exact(t)))[0]
    if (c[1] >= r0 && c[0] <= r1) return Math.max(0, dn(Math.sqrt(s2)))
    const h = r => ia(is(ONE, im(iscale(exact(r), 2), c)), isq(exact(r)))[0]
    return Math.max(0, dn(Math.sqrt(Math.max(0, Math.min(h(r0), h(r1))))))
  }
  // nearest on scalars: icos/isin/isq/im/is/ia of exact arguments written out (the same operations)
  const NS = new Float64Array(4)
  const nearestS = (r0, r1, t0, t1) => {
    if (t1 - t0 >= TAU - 1e-9) return r0 <= 1 && r1 >= 1 ? 0 : dn(Math.min(Math.abs(1 - r0), Math.abs(1 - r1)))
    const k = Math.floor((t0 + Math.PI) / TAU)
    t0 = t0 - k * TAU - 1e-12; t1 = t1 - k * TAU + 1e-12
    if (t0 <= 0 && t1 >= 0 || t1 >= TAU) return r0 <= 1 && r1 >= 1 ? 0 : dn(Math.min(dn(1 - r1) > 0 ? dn(1 - r1) : Infinity, dn(r0 - 1) > 0 ? dn(r0 - 1) : Infinity))
    const t = t0 > 0 && t0 <= TAU - t1 ? t0 : t1
    icosS(t, t, NS, 0); isinS(t, t, NS, 2); isqS(NS[2], NS[3], NS, 2); const c0 = NS[0], c1 = NS[1], s2 = NS[2]
    if (c1 >= r0 && c0 <= r1) return Math.max(0, dn(Math.sqrt(s2)))
    const h = r => { fimR(r, r, 2, 2, NS, 0); fimR(NS[0], NS[1], c0, c1, NS, 2); const a = dn(1 - NS[3]); isqS(r, r, NS, 0); return dn(a + NS[0]) }
    return Math.max(0, dn(Math.sqrt(Math.max(0, Math.min(h(r0), h(r1)))))) }
  const RS = new Float64Array(roots.flatMap(({r, arg}) => [r[0], r[1], arg[0], arg[1], 0, 0]))
  const EUL = {3: [1, 4, 1], 4: [1, 11, 11, 1], 5: [1, 26, 66, 26, 1]} // A_m (Eulerian): Σ_{j≥1} jᵐwʲ = w·A_m(w)/(1 − w)^{m+1}
  // |F⁽ⁿ⁾| over the box (n = 4: cell()): ½/(ln2·aⁿ) Σ_k m·A_{n−1}(m)/dⁿ, m = sup|w|, d = inf|1 − w|
  const Kn = ([x0, y0, x1, y1], n) => {
    const X = [dn(dn(x0) / A), up(up(x1) / A)], Y = [dn(dn(y0) / A), up(up(y1) / A)], e = iexp(ineg(Y)), Am = EUL[n - 1]
    let sum = 0
    for (const {r, arg} of roots) { const rho = [dn(e[0] / r[1]), up(e[1] / r[0])], t = is(X, arg), m = rho[1]
      let a = 0; for (let i = Am.length - 1; i >= 0; i--) a = up(up(a * m) + Am[i]); a = upl(m * a)
      const d = nearest(rho[0], rho[1], t[0], t[1]); if (!(d > 0)) fail(); sum = up(sum + upl(a / dnl(d ** n))) }
    return up(id(exact(up(sum / 2)), im(LN2, exact(A ** n)))[1] * (1 + 2 ** -40)) }
  return {
    harmonic: true,
    cell5(box) { return Kn(box, 5) }, // (K₅ for the hexagonal gradient stencil, the same bound at order 5)
    yOnly: false,
    // cell() on scalars: the same operations in the same order (nearest → nearestS, the interval helpers
    // inlined), so the same value bit for bit (checked against the reference cell on every box of a full build); no arrays
    cell(box) {
      const X0 = dn(dn(box[0]) / A), X1 = up(up(box[2]) / A), Y0 = dn(dn(box[1]) / A), Y1 = up(up(box[3]) / A)
      const e0 = Math.max(0, dnl(Math.exp(-Y1))), e1 = upl(Math.exp(-Y0))
      let sum = 0
      for (let q = 0; q < RS.length; q += 6) {
        const rho0 = dn(e0 / RS[q + 1]), rho1 = up(e1 / RS[q]), t0 = dn(X0 - RS[q + 3]), t1 = up(X1 - RS[q + 2])
        const m = rho1, a4 = upl(m * (1 + 4 * m + m * m))
        const d = nearestS(rho0, rho1, t0, t1)
        if (!(d > 0)) fail()
        sum = up(sum + upl(a4 / dnl(d ** ORD)))
      }
      return upl(K0 * sum)
    },
  }
}

// A Peirce plane against a latitude projection L (c, R): with N = δ̃θ2 − βθ4
// and D = αθ4 − γ̃θ2 (ζ = N/D, δ̃ = δ·e^{−iπ/4}·c0, γ̃ likewise),
//   f·ln2 = ±[(c − 1)/2·Re log(ND) + Re log(θ1θ3) − (c + 1)/2·log Σ + R(s)]
// + const, Σ = |N|² + |D|², s = (|D|² − |N|²)/Σ. The harmonic part through
// complex jets (|∂⁵ Re G| ≤ |G⁽⁵⁾|), the rest through real jets.
function thetaModel(P, L, zetaLimit) {
  const k2 = id(PI, iscale(KE, 2)) // π/(2K)
  const kappa = im(k2, id(isqrt(half(ONE)), exact(A))) // |dz/dw|
  const unit = P.sigma > 0 ? EMIPI4 : cneg(EMIPI4) // dz/dw / |dz/dw|
  const kappa5 = upl(kappa[1] ** ORD), kappaLo = dnl(kappa[0] ** ORD) // (lower end: rounded down)
  const dt = cmul(P.de, creal(EMIPI4, C0)), gt = cmul(P.ga, creal(EMIPI4, C0)), nbe = cneg(P.be), ngt = cneg(gt)
  const plain = czero(P.be) && czero(P.ga)
  const hw = (L.c - 1) / 2, nonHarmonic = !(L.c === -1 && L.terms.length === 0)
  const lin = (a, J1, b, J2) => { // (= J1.scale(a).add(J2.scale(b)), the same operations, no temporaries)
    if (J1.F !== C || J1.dim !== 1 || J2.parts.length !== J1.parts.length || J1.parts.some(p => czero(p[0])) || J2.parts.some(p => czero(p[0])) || czero(a) || czero(b)) return J1.scale(a).add(J2.scale(b))
    return new Jet(C, 1, J1.parts.map((p, k) => [cadd(cmul(p[0], a), cmul(J2.parts[k][0], b))])) }
  // The 5th coefficient of log J (J a complex jet).
  const log5 = J => logPart(J, ORD) // (only the parts up to ORD, the same values)
  const toReal = (J, rot) => { // (Re, Im) of J(z0 + κ'·t), t = x + iy, as real jets
    const re = [], imag = []
    let r = CONE
    for (let n = 0; n <= N; n++) {
      const c = cmul(J.parts[n][0], r)
      const pr = [], pi = []
      for (let b = 0; b <= n; b++) {
        const binom = FACT[n] / (FACT[b] * FACT[n - b]), z = creal(c, exact(binom))
        const parts = [[z.re, z.im], [ineg(z.im), z.re], [ineg(z.re), ineg(z.im)], [z.im, ineg(z.re)]][b % 4]
        pr.push(parts[0]); pi.push(parts[1])
      }
      re.push(pr); imag.push(pi)
      r = cmul(r, rot)
    }
    return [new Jet(R, 2, re), new Jet(R, 2, imag)]
  }
  // The harmonic part's G of order o over a box, on flat Float64Arrays: the same interval operations as
  // cell()/Gs() (Zbox, thetaJet, lin, logPart, cadd, creal), in the same order, so every value is bitwise the same; no
  // interval, complex or Jet object per operation. Returns the scratch G (re lo, hi, im lo, hi) or throws UNBOUNDED;
  // zeta: also the zetaLimit test of cell(). (Checked bitwise against the reference cells on every box of full builds.)
  const FZ = new Float64Array(4), FT8 = new Float64Array(8), FG = new Float64Array(4), FG2 = new Float64Array(4)
  const TRIG = new Float64Array(8 * 11), TH = [null, new Float64Array(4 * 13), new Float64Array(4 * 13), new Float64Array(4 * 13), new Float64Array(4 * 13)] // (room for orders ≤ 12; GF fills only 0..K)
  const NJ = new Float64Array(4 * 13), DJ = new Float64Array(4 * 13), LU = new Float64Array(4 * 13), LT = new Float64Array(4), LS = new Float64Array(4), LD = new Float64Array(4), LI = new Float64Array(4)
  const CKF = [null, 1, 2, 3, 4].map(j => { if (!j) return null; const a = new Float64Array(TERMS * 14); for (let t = 0; t < TERMS; t++) for (let k = 0; k <= 6; k++) { const c = thetaCoefficients[j][t].ck[k]; a[t * 14 + 2 * k] = c[0]; a[t * 14 + 2 * k + 1] = c[1] } return a })
  // orders up to 12: c·mᵏ/k! as intervals (m ≤ 2·TERMS, mᵏ and k! exact), stride 26
  const CKX = [null, 1, 2, 3, 4].map(j => { if (!j) return null; const a = new Float64Array(TERMS * 26); for (let t = 0; t < TERMS; t++) for (let k = 0; k <= 12; k++) { const {c, m} = thetaCoefficients[j][t], v = im(c, id(exact(m ** k), exact(FACT_N(k)))); a[t * 26 + 2 * k] = v[0]; a[t * 26 + 2 * k + 1] = v[1] } return a })
  // the tail for orders ≤ e: each term ≤ |c|·mᵉ·cosh(m·B) (≥ |c|·mᵏ/k!·cosh(m·B) for k ≤ e, m ≥ 1), as tailOf with m⁶ → mᵉ
  // per term the exponent's constant part −π·p·(1 − 10⁻¹⁵) and upl(mᵉ) (e ≤ 12) from tables: the same expressions' values
  const TXA = new Map(), TXP = new Map()
  for (const terms of [thetaCoefficients[1], thetaCoefficients[3]]) { TXA.set(terms, terms.map(({p}) => -Math.PI * p * (1 - 1e-15))); TXP.set(terms, terms.map(({m}) => Array.from({length: 13}, (_, e) => upl(m ** e)))) }
  const tailX = (terms, B, e) => { let tail = 0; const XA = TXA.get(terms), XP = TXP.get(terms)
    for (let t = TERMS; t < terms.length; t++) { const m = terms[t].m, b = upl(2 * Math.exp(XA[t] + m * B) * XP[t][e])
      tail = up(tail + b); if (b < tail * 1e-20 && t > TERMS + 2) { tail = up(tail * 2); break } if (t === terms.length - 1) fail() }
    if (!Number.isFinite(tail)) fail(); return tail }
  const MS = [null, 1, 2, 3, 4].map(j => j && thetaCoefficients[j].slice(0, TERMS).map(c => c.m))
  const HH = cx(half(ONE), half(exact(-1))), KEC = cx(KE)
  const flatC = z => new Float64Array([z.re[0], z.re[1], z.im[0], z.im[1]])
  const DT = flatC(dt), NBE = flatC(nbe), AL = flatC(P.al), NGT = flatC(ngt)
  // out[oo..] = a·b (cmul(a, b)'s operations)
  const fmul = (A, ao, Bv, bo, out, oo) => {
    const ar0 = A[ao], ar1 = A[ao + 1], ai0 = A[ao + 2], ai1 = A[ao + 3], br0 = Bv[bo], br1 = Bv[bo + 1], bi0 = Bv[bo + 2], bi1 = Bv[bo + 3]
    let p = ar0 * br0, q = ar0 * br1, r = ar1 * br0, s = ar1 * br1
    let lo = Math.min(p, q, r, s), hi = Math.max(p, q, r, s); if (!(lo <= hi)) fail()
    const x0 = dn(lo), x1 = up(hi)
    p = ai0 * bi0; q = ai0 * bi1; r = ai1 * bi0; s = ai1 * bi1
    lo = Math.min(p, q, r, s); hi = Math.max(p, q, r, s); if (!(lo <= hi)) fail()
    const y0 = dn(lo), y1 = up(hi)
    p = ar0 * bi0; q = ar0 * bi1; r = ar1 * bi0; s = ar1 * bi1
    lo = Math.min(p, q, r, s); hi = Math.max(p, q, r, s); if (!(lo <= hi)) fail()
    const z0 = dn(lo), z1 = up(hi)
    p = ai0 * br0; q = ai0 * br1; r = ai1 * br0; s = ai1 * br1
    lo = Math.min(p, q, r, s); hi = Math.max(p, q, r, s); if (!(lo <= hi)) fail()
    const w0 = dn(lo), w1 = up(hi)
    out[oo] = dn(x0 - y1); out[oo + 1] = up(x1 - y0); out[oo + 2] = dn(z0 + w0); out[oo + 3] = up(z1 + w1) }
  // θ_j's jet parts 0..K at Z into TH[j] (thetaJet's loop); trig per m in TRIG (computed by the caller)
  const thetaF = (j, K, tail) => {
    const acc = TH[j]; acc.fill(0); if (j >= 3) { acc[0] = 1; acc[1] = 1 }
    const ck = CKF[j], ms = MS[j]
    for (let t = 0; t < TERMS; t++) { const tb = 8 * ms[t], cb = t * 14
      for (let k = 0; k <= K; k++) {
        const r = k % 4; let db, neg
        if (j === 1) { db = tb + (r % 2 === 0 ? 4 : 0); neg = r >= 2 } else { db = tb + (r % 2 === 0 ? 0 : 4); neg = r === 1 || r === 2 }
        const a0 = neg ? -TRIG[db + 1] : TRIG[db], a1 = neg ? -TRIG[db] : TRIG[db + 1], b0 = neg ? -TRIG[db + 3] : TRIG[db + 2], b1 = neg ? -TRIG[db + 2] : TRIG[db + 3]
        const c0 = ck[cb + 2 * k], c1 = ck[cb + 2 * k + 1]
        let p = a0 * c0, q = a0 * c1, u = a1 * c0, v = a1 * c1
        let lo = Math.min(p, q, u, v), hi = Math.max(p, q, u, v)
        if (!(lo <= hi)) fail()
        const r0 = dn(lo), r1 = up(hi)
        p = b0 * c0; q = b0 * c1; u = b1 * c0; v = b1 * c1
        lo = Math.min(p, q, u, v); hi = Math.max(p, q, u, v)
        if (!(lo <= hi)) fail()
        const i0 = dn(lo), i1 = up(hi), o = 4 * k
        acc[o] = dn(acc[o] + r0); acc[o + 1] = up(acc[o + 1] + r1); acc[o + 2] = dn(acc[o + 2] + i0); acc[o + 3] = up(acc[o + 3] + i1) } }
    for (let k = 0; k <= K; k++) { const o = 4 * k; acc[o] = dn(acc[o] + -tail); acc[o + 1] = up(acc[o + 1] + tail); acc[o + 2] = dn(acc[o + 2] + -tail); acc[o + 3] = up(acc[o + 3] + tail) } }
  // thetaF with the order-12 coefficients (same operations for k ≤ 6)
  // k0 = kFrom: part 0 skipped as well (the box jets of θ1, θ3: only their top part is read). Each coefficient
  // interval [c0, c1] has one sign (c = ±2e^{−πp}·mᵏ/k!, never 0), so for c > 0 the least of the four products is one of a0·c0,
  // a0·c1 and the largest one of a1·c0, a1·c1 (rounding is monotone; for c < 0 the other pair): the same lo, hi (a ±0 there is
  // made the same by dn/up), two products per end instead of four
  const thetaX = (j, K, tail, kFrom = 1, k0 = 0) => { // (parts k0 (0 or kFrom) and kFrom..K only; the others are left 0)
    const acc = TH[j]; acc.fill(0); if (j >= 3) { acc[0] = 1; acc[1] = 1 }
    const ck = CKX[j], ms = MS[j]
    for (let t = 0; t < TERMS; t++) { const tb = 8 * ms[t], cb = t * 26
      for (let k = k0; k <= K; k = k === 0 ? kFrom : k + 1) {
        const r = k % 4; let db, neg
        if (j === 1) { db = tb + (r % 2 === 0 ? 4 : 0); neg = r >= 2 } else { db = tb + (r % 2 === 0 ? 0 : 4); neg = r === 1 || r === 2 }
        const a0 = neg ? -TRIG[db + 1] : TRIG[db], a1 = neg ? -TRIG[db] : TRIG[db + 1], b0 = neg ? -TRIG[db + 3] : TRIG[db + 2], b1 = neg ? -TRIG[db + 2] : TRIG[db + 3]
        const c0 = ck[cb + 2 * k], c1 = ck[cb + 2 * k + 1]
        let lo, hi, lb, hb
        if (c0 > 0) { lo = Math.min(a0 * c0, a0 * c1); hi = Math.max(a1 * c0, a1 * c1); lb = Math.min(b0 * c0, b0 * c1); hb = Math.max(b1 * c0, b1 * c1) }
        else { lo = Math.min(a1 * c0, a1 * c1); hi = Math.max(a0 * c0, a0 * c1); lb = Math.min(b1 * c0, b1 * c1); hb = Math.max(b0 * c0, b0 * c1) }
        if (!(lo <= hi) || !(lb <= hb)) fail()
        const r0 = dn(lo), r1 = up(hi), i0 = dn(lb), i1 = up(hb), o = 4 * k
        acc[o] = dn(acc[o] + r0); acc[o + 1] = up(acc[o + 1] + r1); acc[o + 2] = dn(acc[o + 2] + i0); acc[o + 3] = up(acc[o + 3] + i1) } }
    for (let k = k0; k <= K; k = k === 0 ? kFrom : k + 1) { const o = 4 * k; acc[o] = dn(acc[o] + -tail); acc[o + 1] = up(acc[o + 1] + tail); acc[o + 2] = dn(acc[o + 2] + -tail); acc[o + 3] = up(acc[o + 3] + tail) } }
  // linF's part k alone
  const linK = (a, J1, b, J2, k, out) => { const o = 4 * k; fmul(J1, o, a, 0, LT, 0); fmul(J2, o, b, 0, LS, 0)
    out[o] = dn(LT[0] + LS[0]); out[o + 1] = up(LT[1] + LS[1]); out[o + 2] = dn(LT[2] + LS[2]); out[o + 3] = up(LT[3] + LS[3]) }
  // lin(a, J1, b, J2) parts 0..K into out: cadd(cmul(J1_k, a), cmul(J2_k, b))
  const linF = (a, J1, b, J2, K, out) => { for (let k = 0; k <= K; k++) { const o = 4 * k; fmul(J1, o, a, 0, LT, 0); fmul(J2, o, b, 0, LS, 0)
    out[o] = dn(LT[0] + LS[0]); out[o + 1] = up(LT[1] + LS[1]); out[o + 2] = dn(LT[2] + LS[2]); out[o + 3] = up(LT[3] + LS[3]) } }
  // logPart(J, upTo) on a flat jet J (parts 0..upTo), into out[0..3]
  const logF = (u, upTo, out) => {
    const L = LU
    { const b0 = u[0], b1 = u[1], c0 = u[2], c1 = u[3] // crec(u₀): isq, ia, irec, im, ineg as there
      isqS(b0, b1, SC, 0); isqS(c0, c1, SC, 2); const n0 = dn(SC[0] + SC[2]), n1 = up(SC[1] + SC[3])
      if (!(n0 > 0)) fail(); if (!(n0 > 0 || n1 < 0)) fail(); const r0 = dn(1 / n1), r1 = up(1 / n0)
      fimR(b0, b1, r0, r1, LI, 0); fimR(c0, c1, r0, r1, SC, 0); LI[2] = -SC[1]; LI[3] = -SC[0] }
    for (let k = 1; k <= upTo; k++) {
      let has = false
      for (let j = 1; j < k; j++) {
        fmul(L, 4 * j, u, 4 * (k - j), LT, 0)
        fimR(LT[0], LT[1], j, j, LT, 0); fimR(LT[2], LT[3], j, j, LT, 2)
        if (!has) { LS[0] = LT[0]; LS[1] = LT[1]; LS[2] = LT[2]; LS[3] = LT[3]; has = true }
        else { LS[0] = dn(LS[0] + LT[0]); LS[1] = up(LS[1] + LT[1]); LS[2] = dn(LS[2] + LT[2]); LS[3] = up(LS[3] + LT[3]) } }
      const o = 4 * k
      if (has) { const r = 1 / k, r0 = dn(r), r1 = up(r)
        fimR(LS[0], LS[1], r0, r1, LS, 0); fimR(LS[2], LS[3], r0, r1, LS, 2)
        LD[0] = dn(u[o] - LS[1]); LD[1] = up(u[o + 1] - LS[0]); LD[2] = dn(u[o + 2] - LS[3]); LD[3] = up(u[o + 3] - LS[2]) }
      else { LD[0] = u[o]; LD[1] = u[o + 1]; LD[2] = u[o + 2]; LD[3] = u[o + 3] }
      fmul(LD, 0, LI, 0, L, o) }
    const o = 4 * upTo; out[0] = L[o]; out[1] = L[o + 1]; out[2] = L[o + 2]; out[3] = L[o + 3] }
  const cabsHiF = (z, o = 0) => upl(hypot2(Math.max(Math.abs(z[o]), Math.abs(z[o + 1])), Math.max(Math.abs(z[o + 2]), Math.abs(z[o + 3]))))
  const cabsLoF = (z, o = 0) => { const d = (a, b) => a <= 0 && b >= 0 ? 0 : Math.min(Math.abs(a), Math.abs(b)); return Math.max(0, dnl(hypot2(d(z[o], z[o + 1]), d(z[o + 2], z[o + 3])))) }
  const SC = new Float64Array(16), U0 = flatC(P.u0), HHF = flatC(HH)
  const GF = ([x0, y0, x1, y1], K, ord, zeta) => {
    // (Zbox: w, u, t, Z0, the shift, Z; the trig values per m: each operation as there, on scalars)
    const wr0 = dn(dn(P.sigma > 0 ? x0 : -x1) / A), wr1 = up(up(P.sigma > 0 ? x1 : -x0) / A), wi0 = dn(dn(P.sigma > 0 ? y0 : -y1) / A), wi1 = up(up(P.sigma > 0 ? y1 : -y0) / A)
    const ur0 = dn(wr0 + U0[0]), ur1 = up(wr1 + U0[1]), ui0 = dn(wi0 + U0[2]), ui1 = up(wi1 + U0[3])
    SC[0] = dn(ur0 + KE[0]); SC[1] = up(ur1 + KE[1]); SC[2] = dn(ui0 + 0); SC[3] = up(ui1 + 0)
    fmul(HHF, 0, SC, 0, SC, 4)
    const xr0 = dn(KE[0] + SC[4]), xr1 = up(KE[1] + SC[5]), xi0 = dn(0 + SC[6]), xi1 = up(0 + SC[7])
    fimR(xr0, xr1, k2[0], k2[1], SC, 0); fimR(xi0, xi1, k2[0], k2[1], SC, 2)
    const n = Math.round((SC[2] + SC[3]) / 2 / Math.PI), r = (SC[0] + SC[1]) / 2 / Math.PI
    let m = Math.round(r); if ((m + n) % 2) m += r > m ? 1 : -1
    fimR(PI[0], PI[1], m, m, SC, 4); fimR(PI[0], PI[1], n, n, SC, 6)
    const Zr0 = dn(SC[0] - SC[5]), Zr1 = up(SC[1] - SC[4]), Zi0 = dn(SC[2] - SC[7]), Zi1 = up(SC[3] - SC[6])
    for (let mm = 1; mm <= 2 * TERMS; mm++) { fimR(Zr0, Zr1, mm, mm, SC, 0); fimR(Zi0, Zi1, mm, mm, SC, 2)
      icosS(SC[0], SC[1], SC, 4); isinS(SC[0], SC[1], SC, 6); icoshS(SC[2], SC[3], SC, 8); isinhS(SC[2], SC[3], SC, 10)
      const o = 8 * mm
      fimR(SC[4], SC[5], SC[8], SC[9], TRIG, o) // im(c, ch)
      fimR(SC[6], SC[7], SC[10], SC[11], SC, 12); TRIG[o + 2] = -SC[13]; TRIG[o + 3] = -SC[12] // ineg(im(sn, sh))
      fimR(SC[6], SC[7], SC[8], SC[9], TRIG, o + 4) // im(sn, ch)
      fimR(SC[4], SC[5], SC[10], SC[11], TRIG, o + 6) } // im(c, sh)
    // θ2, θ4, N, D and the zeta test before θ1, θ3 (which the test does not read): the same operations on the
    // same values; where the test throws, θ1 and θ3 are not computed (every throw is the same UNBOUNDED)
    const B = Math.max(Math.abs(Zi0), Math.abs(Zi1)), tail12 = tailOf(thetaCoefficients[1], B)
    thetaF(2, K, tail12)
    const tail34 = tailOf(thetaCoefficients[3], B)
    thetaF(4, K, tail34)
    const t1 = TH[1], t2 = TH[2], t3 = TH[3], t4 = TH[4]
    let Nj = t2, Dj = t4
    if (!plain) { linF(DT, t2, NBE, t4, K, NJ); linF(AL, t4, NGT, t2, K, DJ); Nj = NJ; Dj = DJ }
    if (zeta) {
      const dl = cabsLoF(Dj); let nk = Nj
      if (plain) { const z = creal(cx([Nj[0], Nj[1]], [Nj[2], Nj[3]]), C0); nk = FZ; FZ[0] = z.re[0]; FZ[1] = z.re[1]; FZ[2] = z.im[0]; FZ[3] = z.im[1] }
      if (!(dl > 0)) fail()
      const hi = upl(cabsHiF(nk) / dl), lo = dnl(cabsLoF(nk) / cabsHiF(Dj))
      if (!(hi <= zeta[1] && lo >= zeta[0])) fail() }
    thetaF(1, K, tail12); thetaF(3, K, tail34)
    logF(t1, ord, FG); logF(t3, ord, FG2)
    let g0 = dn(FG[0] + FG2[0]), g1 = up(FG[1] + FG2[1]), g2 = dn(FG[2] + FG2[2]), g3 = up(FG[3] + FG2[3])
    if (hw !== 0) { logF(Nj, ord, FG); logF(Dj, ord, FG2)
      const s0 = dn(FG[0] + FG2[0]), s1 = up(FG[1] + FG2[1]), s2 = dn(FG[2] + FG2[2]), s3 = up(FG[3] + FG2[3])
      fimR(s0, s1, hw, hw, FT8, 0); fimR(s2, s3, hw, hw, FT8, 2)
      g0 = dn(g0 + FT8[0]); g1 = up(g1 + FT8[1]); g2 = dn(g2 + FT8[2]); g3 = up(g3 + FT8[3]) }
    FG[0] = g0; FG[1] = g1; FG[2] = g2; FG[3] = g3; return FG }
  // jetsF: GF's steps up to the four θ jets and N, D (the same operations), orders ≤ 12 (thetaX, tailX); parts 0
  // and kFrom..K only; returns [θ1, θ3, N, D] (scratch). mn forces the shift mπ + nπi (as a previous call's JMN0, JMN1).
  // zHead(box): jetsF's first steps (the same operations), in a function of their own (small enough that V8 inlines
  // dn/up into it: jetsF's own calls of them returned boxed doubles): the interval x·k₂ into SC[0..3] and the shift mπ + nπi
  // the box itself would take into SMN0, SMN1; zFin(m, n): Z = x·k₂ − (mπ + nπi) into ZB[0..3]
  let SMN0 = 0, SMN1 = 0
  const zHead = box => { const x0 = box[0], y0 = box[1], x1 = box[2], y1 = box[3]
    const wr0 = dn(dn(P.sigma > 0 ? x0 : -x1) / A), wr1 = up(up(P.sigma > 0 ? x1 : -x0) / A), wi0 = dn(dn(P.sigma > 0 ? y0 : -y1) / A), wi1 = up(up(P.sigma > 0 ? y1 : -y0) / A)
    const ur0 = dn(wr0 + U0[0]), ur1 = up(wr1 + U0[1]), ui0 = dn(wi0 + U0[2]), ui1 = up(wi1 + U0[3])
    SC[0] = dn(ur0 + KE[0]); SC[1] = up(ur1 + KE[1]); SC[2] = dn(ui0 + 0); SC[3] = up(ui1 + 0)
    fmul(HHF, 0, SC, 0, SC, 4)
    const xr0 = dn(KE[0] + SC[4]), xr1 = up(KE[1] + SC[5]), xi0 = dn(0 + SC[6]), xi1 = up(0 + SC[7])
    fimR(xr0, xr1, k2[0], k2[1], SC, 0); fimR(xi0, xi1, k2[0], k2[1], SC, 2)
    const n = Math.round((SC[2] + SC[3]) / 2 / Math.PI), r = (SC[0] + SC[1]) / 2 / Math.PI
    let m = Math.round(r); if ((m + n) % 2) m += r > m ? 1 : -1
    SMN0 = m; SMN1 = n }
  const zFin = (m, n) => { fimR(PI[0], PI[1], m, m, SC, 4); fimR(PI[0], PI[1], n, n, SC, 6)
    ZB[0] = dn(SC[0] - SC[5]); ZB[1] = up(SC[1] - SC[4]); ZB[2] = dn(SC[2] - SC[7]); ZB[3] = up(SC[3] - SC[6]) }
  let JMN0 = 0, JMN1 = 0 // (the shift mπ + nπi jetsF used last; mn: force it, so that two calls expand the same function)
  const jetsF = (box, K, zeta, mn = null, kFrom = 1, k1 = 0) => { // k1: θ1, θ3's parts from k1 (0, or kFrom: part 0 unread)
    zHead(box); let m = SMN0, n = SMN1
    if (mn) { m = mn[0]; n = mn[1] } JMN0 = m; JMN1 = n
    zFin(m, n)
    // the same operations with the operands read from arrays (ZB, SC) inside the helpers: no double passed as an
    // argument (each was boxed where the call was not inlined: ~2.7 KB per jetsF call)
    for (let mm = 1; mm <= 2 * TERMS; mm++) { fimRk(ZB, 0, mm, SC, 0); fimRk(ZB, 2, mm, SC, 2)
      icosA(SC, 0, 4); isinA(SC, 0, 6); icoshA(SC, 2, 8); isinhA(SC, 2, 10)
      const o = 8 * mm
      fimRA(SC, 4, SC, 8, TRIG, o)
      fimRA(SC, 6, SC, 10, SC, 12); TRIG[o + 2] = -SC[13]; TRIG[o + 3] = -SC[12]
      fimRA(SC, 6, SC, 8, TRIG, o + 4)
      fimRA(SC, 4, SC, 10, TRIG, o + 6) }
    const Zi0 = ZB[2], Zi1 = ZB[3]
    const B = Math.max(Math.abs(Zi0), Math.abs(Zi1)), ex = Math.max(6, K), tail12 = tailX(thetaCoefficients[1], B, ex)
    thetaX(2, K, tail12, kFrom) // (θ1, θ3 after the zeta test, as in GF)
    const tail34 = tailX(thetaCoefficients[3], B, ex)
    thetaX(4, K, tail34, kFrom)
    const t2 = TH[2], t4 = TH[4]
    let Nj = t2, Dj = t4
    if (!plain) { if (kFrom === 1) { linF(DT, t2, NBE, t4, K, NJ); linF(AL, t4, NGT, t2, K, DJ) } else { linK(DT, t2, NBE, t4, 0, NJ); linK(AL, t4, NGT, t2, 0, DJ); linK(DT, t2, NBE, t4, K, NJ); linK(AL, t4, NGT, t2, K, DJ) } Nj = NJ; Dj = DJ }
    if (zeta) {
      const dl = cabsLoF(Dj); let nk = Nj
      if (plain) { const z = creal(cx([Nj[0], Nj[1]], [Nj[2], Nj[3]]), C0); nk = FZ; FZ[0] = z.re[0]; FZ[1] = z.re[1]; FZ[2] = z.im[0]; FZ[3] = z.im[1] }
      if (!(dl > 0)) fail()
      const hi = upl(cabsHiF(nk) / dl), lo = dnl(cabsLoF(nk) / cabsHiF(Dj))
      if (!(hi <= zeta[1] && lo >= zeta[0])) fail() }
    thetaX(1, K, tail12, kFrom, k1); thetaX(3, K, tail34, kFrom, k1)
    JS[0] = TH[1]; JS[1] = TH[3]; JS[2] = Nj; JS[3] = Dj; return JS }
  const JS = [null, null, null, null]
  const BIN = (n, k) => { let b = 1; for (let i = 1; i <= k; i++) b = b * (n - k + i) / i; return b }
  const TPC = [0, 1, 2, 3].map(() => new Float64Array(4 * 13)), TEB = new Float64Array(4)
  // circular (midpoint–radius) complex arithmetic for the log recurrence: a disc is (x, y, r) ∋ every value.
  // Rectangles lose up to √2 per complex product (the rotated product's hull); discs do not. Every midpoint operation's
  // rounding error is added to the radius (bounded by 2⁻⁵⁰ of the operands' magnitudes, + underflow), radii rounded up.
  const ER = 2 ** -50, TN = 8 * Number.MIN_VALUE
  const dmul = (A, ao, Bv, bo, O, oo) => { const ax = A[ao], ay = A[ao + 1], ar = A[ao + 2], bx = Bv[bo], by = Bv[bo + 1], br = Bv[bo + 2]
    const x = ax * bx - ay * by, y = ax * by + ay * bx, ma = upl(hypot2(ax, ay)), mb = upl(hypot2(bx, by))
    const e = upl(ER * (Math.abs(ax) + Math.abs(ay)) * (Math.abs(bx) + Math.abs(by))) + TN
    O[oo] = x; O[oo + 1] = y; O[oo + 2] = upl(upl(upl(ma * br) + upl(mb * ar)) + upl(upl(ar * br) + e)) }
  const dinv = (A, ao, O, oo) => { const ax = A[ao], ay = A[ao + 1], ar = A[ao + 2]
    const m2lo = dn(dn(ax * ax) + dn(ay * ay)), m2hi = up(up(ax * ax) + up(ay * ay)), r2 = up(ar * ar), Dlo = dn(m2lo - r2), Dhi = up(m2hi - dn(ar * ar))
    if (!(Dlo > 0)) fail()
    const Dm = (Dlo + Dhi) / 2, x = ax / Dm, y = -ay / Dm, ma = upl(hypot2(ax, ay))
    // the image of the disc is the disc (conj a/D, r/D), D = |a|² − r² ∈ [Dlo, Dhi]; moving the centre to conj a/Dm costs ≤ |a|·(1/Dlo − 1/Dhi)
    O[oo] = x; O[oo + 1] = y; O[oo + 2] = upl(upl(ar / Dlo) + upl(ma * upl(upl(1 / Dlo) - dn(1 / Dhi))) + upl(ER * (Math.abs(x) + Math.abs(y))) + TN) }
  const DL = new Float64Array(3 * 14), DQ = new Float64Array(3), DI = new Float64Array(3), DD = new Float64Array(3)
  // log's Taylor coefficients of a disc jet u (parts 0..upTo, 3 per part) into L (DL): L_k = (u_k − Σ_{j<k} (j/k)·L_j·u_{k−j})/u₀
  // dmul with the operands' rounded magnitudes upl(hypot2(x, y)) read from MG (index ia, ib): dlog takes each
  // centre's magnitude once (u's parts, L's parts as they are set, the inverse, each D) instead of once per product it enters
  const MG = new Float64Array(34) // [0, 16): L parts, [16, 32): u parts, 32: 1/u₀, 33: the current D
  const dmulG = (A, ao, ia, Bv, bo, ib, O, oo) => { const ax = A[ao], ay = A[ao + 1], ar = A[ao + 2], bx = Bv[bo], by = Bv[bo + 1], br = Bv[bo + 2]
    const x = ax * bx - ay * by, y = ax * by + ay * bx, ma = MG[ia], mb = MG[ib]
    const e = upl(ER * (Math.abs(ax) + Math.abs(ay)) * (Math.abs(bx) + Math.abs(by))) + TN
    O[oo] = x; O[oo + 1] = y; O[oo + 2] = upl(upl(upl(ma * br) + upl(mb * ar)) + upl(upl(ar * br) + e)) }
  const dlog = (u, upTo) => { dinv(u, 0, DI, 0); MG[32] = upl(hypot2(DI[0], DI[1]))
    for (let n = 1; n < upTo; n++) MG[16 + n] = upl(hypot2(u[3 * n], u[3 * n + 1]))
    for (let k = 1; k <= upTo; k++) { let sx = 0, sy = 0, sr = 0
      for (let j = 1; j < k; j++) { dmulG(DL, 3 * j, j, u, 3 * (k - j), 16 + k - j, DQ, 0); const f = j / k, x = DQ[0] * f, y = DQ[1] * f
        const nx = sx + x, ny = sy + y; sr = upl(sr + upl(DQ[2] * f) + upl(ER * (Math.abs(nx) + Math.abs(ny) + Math.abs(x) + Math.abs(y))) + TN); sx = nx; sy = ny }
      const o = 3 * k, dx = u[o] - sx, dy = u[o + 1] - sy
      DD[0] = dx; DD[1] = dy; DD[2] = upl(upl(u[o + 2] + sr) + upl(ER * (Math.abs(dx) + Math.abs(dy) + Math.abs(sx) + Math.abs(sy))) + TN)
      MG[33] = upl(hypot2(dx, dy)); dmulG(DD, 0, 33, DI, 0, 32, DL, o); if (k < upTo) MG[k] = upl(hypot2(DL[o], DL[o + 1])) }
    return DL }
  const rect2disc = (R4, ro, O, oo) => { const x = (R4[ro] + R4[ro + 1]) / 2, y = (R4[ro + 2] + R4[ro + 3]) / 2
    O[oo] = x; O[oo + 1] = y; O[oo + 2] = upl(hypot2(up(Math.max(R4[ro + 1] - x, x - R4[ro])), up(Math.max(R4[ro + 3] - y, y - R4[ro + 2])))) }
  const DJ4 = [0, 1, 2, 3].map(() => new Float64Array(3 * 14)), GD = new Float64Array(3)
  // g_o over the box from four disc jets (θ1, θ3, N, D): Σ logs, N and D weighted by hw
  const dsum = (Jd, o) => { let x = 0, y = 0, r = 0
    for (let q = 0; q < 4; q++) { if (q >= 2 && hw === 0) continue; const L = dlog(Jd[q], o), w = q < 2 ? 1 : hw, a = L[3 * o] * w, b = L[3 * o + 1] * w
      const nx = x + a, ny = y + b; r = upl(r + upl(L[3 * o + 2] * Math.abs(w)) + upl(ER * (Math.abs(nx) + Math.abs(ny) + Math.abs(a) + Math.abs(b))) + TN); x = nx; y = ny }
    GD[0] = x; GD[1] = y; GD[2] = r; return GD }
  // |g_o| over the box (o = 4: K; 5: K₅) by a Taylor model in disc arithmetic. Centre c of the box (plane),
  // ρ = κ·|p − c| ≥ |Z(p) − Z(c)| over the box (the map is affine and conformal, |dZ/dp| = κ). For each jet u of θ1, θ3, N, D:
  //   part_k(c + s) = Σ_{n=k}^{o+M} C(n,k)·a_n(c)·sⁿ⁻ᵏ + R_k,  |R_k| ≤ C(o+M+1,k)·sup_B|a_{o+M+1}|·ρ^{o+M+1−k}
  // (Taylor's remainder of the analytic part_k along the segment c → c + s, which lies in the image of B; a_n(c) from the
  // point jets: point intervals, so N = δ̃θ2 − βθ4 and D carry no dependency; sup_B|a_{o+M+1}| from the box jets, with the
  // same shift mπ + nπi as the point's, so both expand the same function). Each part is the disc a_k(c) ± (Σ|·|ρⁿ⁻ᵏ + R_k);
  // the log recurrence and the sum of the logs then run in disc arithmetic (dlog, dsum). Returns [lo, hi] of |g_o| on B.
  // Measured : ×1.0–1.2 (median) of the sampled sup on leaf boxes, against ×40–400 for the interval cell.
  const DTM = 1, MN = [0, 0], PB = new Float64Array(4)
  const RP = new Float64Array(16), CHA = new Float64Array(16), BINT = new Float64Array(16 * 16); for (let n = 0; n < 16; n++) for (let k = 0; k <= n; k++) BINT[n * 16 + k] = BIN(n, k) // 
  const g4DT = (box, zeta, o = 4, M = DTM) => {
    const top = o + M + 1, cxp = (box[0] + box[2]) / 2, cyp = (box[1] + box[3]) / 2
    // the box jets (and the zeta test, which throws for some cells near the domain's edge) first, with the point's shift
    // (zHead: jetsF's own first steps on the point box); then the point jets: the same values, no point jets for a cell that throws
    PB[0] = cxp; PB[1] = cyp; PB[2] = cxp; PB[3] = cyp; zHead(PB); MN[0] = SMN0; MN[1] = SMN1
    { const J = jetsF(box, top, zeta, MN, top, top); for (let q = 0; q < 4; q++) TEB[q] = cabsHiF(J[q], 4 * top) }
    { const J = jetsF(PB, o + M, null), nc = 4 * (o + M + 1); for (let q = 0; q < 4; q++) { const a = J[q], b = TPC[q]; for (let k = 0; k < nc; k++) b[k] = a[k] } } // (the point box and the copy without an array / subarray per cell)
    const rp = upl(hypot2(up(Math.max(cxp - box[0], box[2] - cxp)), up(Math.max(cyp - box[1], box[3] - cyp)))), rho = upl(rp * kappa[1])
    // the same sums with their k-independent factors taken once: ρ's rounded powers RP[s] (the running rp2 = upl(rp2·ρ)
    // after s steps, the same for every k), |a_n| (cabsHiF, per jet and n) and BIN(n, k) from a table (the same function's values)
    RP[0] = 1; for (let s = 1; s <= top; s++) RP[s] = upl(RP[s - 1] * rho)
    for (let q = 0; q < 4; q++) { const a = TPC[q], O = DJ4[q]
      for (let n = 1; n <= o + M; n++) CHA[n] = cabsHiF(a, 4 * n)
      for (let k = 0; k <= o; k++) { let r = 0
        for (let n = k + 1; n <= o + M; n++) r = up(r + upl(upl(BINT[n * 16 + k] * CHA[n]) * RP[n - k]))
        r = up(r + upl(upl(BINT[top * 16 + k] * TEB[q]) * RP[top - k]))
        rect2disc(a, 4 * k, O, 3 * k); O[3 * k + 2] = upl(O[3 * k + 2] + r) } }
    const G = dsum(DJ4, o), m = hypot2(G[0], G[1]); return [Math.max(0, dnl(dnl(m) - G[2])), upl(upl(m) + G[2])] }
  const FAST = !nonHarmonic
  return {
    harmonic: !nonHarmonic,
    // cell() through the disc Taylor model (g4DT): [lo, hi] as cell(box, 'both')
    cellDT(box, lower = false) { return this.cellX(box, lower, g4DT) },
    // K₅ through the disc Taylor model: 120·|g₅|·κ⁵/ln2
    cell5DT(box) { if (nonHarmonic) return null; const [, gh] = g4DT(box, null, 5); return up(id(exact(upl(upl(120 * gh) * upl(kappa[1] ** 5))), LN2)[1]) },
    cellX(box, lower, f) { if (nonHarmonic) return this.cell(box, lower)
      const [gl, gh] = f(box, zetaLimit)
      const lo = lower ? Math.max(0, id(exact(Math.max(0, dnl(dnl(24 * gl) * kappaLo))), LN2)[0]) : 0
      if (lower === true) return lo
      const hi = up(id(exact(upl(upl(24 * gh) * kappa5)), LN2)[1])
      return lower === 'both' ? [lo, hi] : hi },
    cell5(box) { if (nonHarmonic) return null; if (FAST) { const G = GF(box, 5, 5, null); return up(id(exact(upl(upl(120 * cabsHiF(G)) * upl(kappa[1] ** 5))), LN2)[1]) } return null },
    yOnly: false,
    cell(box, lower = false) {
      if (!FAST) return this.cellRef(box, lower)
      const G = GF(box, ORD, ORD, zetaLimit)
      const lo = lower ? Math.max(0, id(exact(Math.max(0, dnl(dnl(24 * cabsLoF(G)) * kappaLo))), LN2)[0]) : 0
      if (lower === true) return lo
      const hi = up(id(exact(upl(upl(24 * cabsHiF(G)) * kappa5)), LN2)[1])
      return lower === 'both' ? [lo, hi] : hi },
    cellRef([x0, y0, x1, y1], lower = false) {
      // z = (π/2K)·(K + (1 − i)(u + K)/2), u = σ·w/a + u0
      const w = cx([dn(dn(P.sigma > 0 ? x0 : -x1) / A), up(up(P.sigma > 0 ? x1 : -x0) / A)], [dn(dn(P.sigma > 0 ? y0 : -y1) / A), up(up(P.sigma > 0 ? y1 : -y0) / A)])
      const u = cadd(w, P.u0), t = cadd(u, cx(KE))
      const Z0 = creal(cadd(cx(KE), cmul(cx(half(ONE), half(exact(-1))), t)), k2)
      // Shifted by mπ + nπi, m + n even: each θ_j, and N and D together,
      // gain a common factor e^(linear), which no 5th derivative of a log,
      // nor ζ = N/D, sees; |Im z| ≤ π/2 then keeps the series' terms small.
      const n = Math.round((Z0.im[0] + Z0.im[1]) / 2 / Math.PI), r = (Z0.re[0] + Z0.re[1]) / 2 / Math.PI
      let m = Math.round(r)
      if ((m + n) % 2) m += r > m ? 1 : -1
      const Z = cx(is(Z0.re, im(PI, exact(m))), is(Z0.im, im(PI, exact(n))))
      // harmonic: only G's parts up to ORD are read (log5), so the jets stop there (the same values)
      const trig = new Map(), T = [1, 2, 3, 4].map(j => thetaJet(j, Z, trig, nonHarmonic ? N : ORD))
      const [t1, t2, t3, t4] = T
      const Nj = plain ? t2 : lin(dt, t2, nbe, t4), Dj = plain ? t4 : lin(P.al, t4, ngt, t2)
      if (zetaLimit) {
        const n0 = Nj.parts[0][0], d0 = Dj.parts[0][0], dl = cabsLo(d0)
        const nk = plain ? creal(n0, C0) : n0 // (plain: ζ = c0·θ2/θ4 up to a unit)
        if (!(dl > 0)) fail()
        const hi = upl(cabsHi(nk) / dl), lo = dnl(cabsLo(nk) / cabsHi(d0))
        if (!(hi <= zetaLimit[1] && lo >= zetaLimit[0])) fail()
      }
      let G = cadd(log5(t1), log5(t3))
      if (hw !== 0) G = cadd(G, creal(cadd(log5(Nj), log5(Dj)), exact(hw)))
      // lower: on a point cell, a lower bound of what any cell holding the
      // point bounds (its harmonic part, rounded down; the non-harmonic part, ≥ 0, dropped).
      // lower === 'both': [lo, hi] for the box: lo ≤ the point lower bound at every point of the box
      // (|G| over the box ≥ cabsLo), so any cell meeting the box bounds at least lo; hi the enclosure below
      const lo = lower ? Math.max(0, id(exact(Math.max(0, dnl(dnl(24 * cabsLo(G)) * kappaLo))), LN2)[0]) : 0
      if (lower === true) return lo
      let k = upl(upl(24 * cabsHi(G)) * kappa5)
      if (nonHarmonic) {
        const [nr, ni] = toReal(plain ? Nj.scale(cx(C0)) : Nj, unit), [dr, di] = toReal(Dj, unit)
        const n2 = nr.mul(nr).add(ni.mul(ni)), d2 = dr.mul(dr).add(di.mul(di)), sigma = n2.add(d2), s = d2.sub(n2).div(sigma)
        let h = ofS(s, L.terms)
        if (L.c !== -1) h = h.add(sigma.log(ilog).scale(exact(-(L.c + 1) / 2)))
        k = up(k + upl(h.fifth() * kappa5))
      }
      const hi = up(id(exact(k), LN2)[1])
      return lower === 'both' ? [lo, hi] : hi
    },
  }
}

// --------------------------------------------------------------- the bound
/**
 * The smoothness of a DistortionField: bound(box) → K | null, or null for a
 * pair it cannot bound. `definition(code)` gives a projection's definition.
 */

// --------------------------------------------------------------- the model
/** The caps' margin: at() is to be within accuracy/CAP_MARGIN of the field outside them. */
const CAP_MARGIN = 2

/**
 * The K model of a distortion field: {model, exclusion, harmonic} or null for
 * a pair it cannot bound. model.cell(box, 'both') → [lo, hi] (throws
 * UNBOUNDED where nothing is proved); harmonic models also have cellDT
 * (same contract) and cell5DT / cell5 (K₅, for the hexagonal gradient
 * stencil). exclusion: a box of the plane about the other projection's
 * singular point (source coordinates only) where K is not to be used, or null.
 *
 * `definition(code)` gives a projection's definition string; `stencil`
 * is DistortionField's {step, curvature, k4, accuracy}: it sizes the cap.
 */
export function kModel({target, source, coordinate, definition, stencil}) {
  const d = code => DEFINITIONS.get(definition(code) ?? CODES[code])
  const T = d(target), S = d(source), plane = coordinate === 'source' ? S : T, other = coordinate === 'source' ? T : S
  if (!T || !S || !plane?.plane) return null
  const model = planeModel(plane, other, coordinate, S, T)
  if (!model) return null
  // K bounds the field; the builder samples at(), whose stencil (mapped
  // through the other projection: source coordinates, the only ones with a
  // cap) is ill-conditioned near that projection's singular point: 3035's
  // antipode (−170°, −52°), 3031's north pole. Within the cap K is not used.
  const cap = other.singular ? capOf(plane.plane, other.singular, stencil) : null
  const exclusion = cap ? exclusionOf(plane.plane, cap) : null
  if (other.singular && !exclusion) return null
  return {model, exclusion, harmonic: !!model.harmonic}
}

// The cap's radius: the least δ beyond which the error model of at()'s area
// stays within 2·ln2·accuracy/CAP_MARGIN (the relative area error of a field
// error accuracy/CAP_MARGIN). The model, for a base step of h radians on the
// ground (hMax along the plane's longer ground axis there, hMin the shorter):
//   within 2·hMax/curvature the fourth-order stencil fails its bend test and
//     the second-order one, shrunk, may be off by its whole budget: unbounded;
//   beyond, its truncation k4·cond(δ)·(hMax/δ)⁴ plus the projection's
//     noise(δ, hMin).
// Both decrease with δ: bisection.
function capOf(plane, singular, {step, curvature, k4, accuracy}) {
  const D = Math.PI / 180, R = 6378137, c = Math.cos(singular.lat * D)
  const h = plane === 'mercator' ? [step / R * c, step / R * c] : plane === 'lonlat' ? [step * D * c, step * D] : null
  if (!h) return null
  const hMax = Math.max(...h), hMin = Math.min(...h), budget = 2 * Math.LN2 * accuracy / CAP_MARGIN
  const error = d => d < 2 * hMax / curvature ? Infinity : k4 * singular.condition(d) * (hMax / d) ** 4 + singular.noise(d, hMin)
  let lo = 0, hi = Math.PI / 2
  if (error(hi) > budget) return null
  for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (error(m) > budget) lo = m; else hi = m }
  return {lon: singular.lon, lat: singular.lat, radius: hi / D}
}

// A box of the plane holding the cap of `radius` degrees about (lon, lat),
// or null for a plane it is not given for.
function exclusionOf(plane, {lon, lat, radius}) {
  const D = Math.PI / 180, R = 6378137
  const p0 = Math.max(-90, lat - radius), p1 = Math.min(90, lat + radius)
  const w = Math.abs(lat) + radius >= 90 ? Infinity : Math.asin(Math.min(1, Math.sin(radius * D) / Math.cos(lat * D))) / D
  const box = [lon - w, p0, lon + w, p1]
  if (plane === 'lonlat') return box
  // (Mercator, spherical: x = Rλ, y = R·atanh(sin φ), each widened by 1 m.)
  if (plane === 'mercator') return [box[0] * D * R - 1, R * Math.atanh(Math.sin(p0 * D)) - 1, box[2] * D * R + 1, R * Math.atanh(Math.sin(p1 * D)) + 1]
  return null
}

function planeModel(plane, other, coordinate, S, T) {
  // Target coordinates: the domain is the source's; bounded only where it
  // is known (3857: |ψ| ≤ π, i.e. |s| ≤ tanh π; ground and 4326: all).
  const mercator = DEFINITIONS.get(CODES['EPSG:3857'])
  let sLimit = null, zetaLimit = null
  if (coordinate === 'target') {
    if (S === mercator) { sLimit = dnl(TANH_PI); zetaLimit = [upl(Math.exp(-Math.PI)), dnl(Math.exp(Math.PI))] }
    else if (S.plane && S.plane !== 'lonlat') return null
  }
  if (plane.kind === 'latitude' && other.kind === 'latitude') return latitudeModel(plane.plane, difference(S, T), sLimit)
  if (plane.plane === 'mercator' && other.kind === 'peirce') return mercatorPeirceModel(other)
  if (plane.kind === 'peirce' && other.kind === 'latitude') return thetaModel(plane, other, zetaLimit)
  return null
}
