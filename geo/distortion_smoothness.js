// A provable smoothness for DistortionField (core/smoothness.js): K(box), an
// upper bound on every 5th partial ∂⁵f/∂xᵃ∂yᵇ (a + b = 5) of the field's
// exact values over a box of its plane, or null where none is proved
// (docs/bezier-surface.md §3.13, docs/proofs/projk/).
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
//     singular points), so |∂⁵f| ≤ |G⁽⁵⁾|/ln2 in closed form (Eulerian
//     polynomial A4), bounded over the box's polar sector exactly.
//   - Elsewhere by Taylor-mode interval arithmetic: degree-5 jets whose
//     coefficients are intervals that hold the exact Taylor coefficients at
//     every point of the box (outward rounding), through the ODE recurrences
//     and the theta series (with their tails bounded). Harmonic parts are
//     complex jets (|∂⁵ Re G| ≤ |G⁽⁵⁾|), the rest real jets in x and y.
// A box is covered by dyadic cells (a quarter to an eighth of its size for
// large boxes, half to all of it for small ones), each bounded once
// (cached); coarse cells also through their children. Only the exact field is bounded: what at() adds to it (the
// stencil's truncation, the Peirce series' approximation, edge
// extrapolation; measured ≤ ~5e-6 away from singular points) is evaluation
// error, the builder's A1 (docs/bezier-surface.md §4.2).

// ---------------------------------------------------------------- intervals
// [lo, hi], widened outward after every operation: by one ulp for the
// correctly rounded ones (+ − × ÷ √), by 4 ulps for Math's elementary
// functions (V8's are within 1).
const EPS = 2 ** -52, LIB = 4 * EPS, TINY = Number.MIN_VALUE
const UNBOUNDED = new Error('unbounded')
const fail = () => { throw UNBOUNDED }
const dn = x => x - (Math.abs(x) * EPS + TINY), up = x => x + (Math.abs(x) * EPS + TINY)
const dnl = x => x - (Math.abs(x) * LIB + TINY), upl = x => x + (Math.abs(x) * LIB + TINY)
const exact = x => [x, x]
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
const cabsHi = z => upl(Math.hypot(mag(z.re), mag(z.im)))
const cabsLo = z => {
  const d = v => v[0] <= 0 && v[1] >= 0 ? 0 : Math.min(Math.abs(v[0]), Math.abs(v[1]))
  return Math.max(0, dnl(Math.hypot(d(z.re), d(z.im))))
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
const N = 5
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

class Jet {
  constructor(F, dim, parts) { this.F = F; this.dim = dim; this.parts = parts }
  static constant(F, dim, c) {
    const parts = [[c]]
    for (let k = 1; k <= N; k++) parts.push(zeros(F, k, dim))
    return new Jet(F, dim, parts)
  }
  // The variable of `axis` (0: x, 1: y) over the interval v.
  static variable(dim, v, axis) {
    const j = Jet.constant(R, dim, v)
    j.parts[1] = dim === 1 ? [ONE] : axis === 0 ? [ONE, ZERO] : [ZERO, ONE]
    return j
  }
  map(f) { return new Jet(this.F, this.dim, this.parts.map(f)) }
  add(b) { return new Jet(this.F, this.dim, this.parts.map((p, k) => padd(this.F, p, b.parts[k]))) }
  sub(b) { return new Jet(this.F, this.dim, this.parts.map((p, k) => psub(this.F, p, b.parts[k]))) }
  scale(c) { return this.map(p => pscale(this.F, p, c)) }
  addConstant(c) { const parts = this.parts.slice(); parts[0] = [this.F.add(parts[0][0], c)]; return new Jet(this.F, this.dim, parts) }
  mul(b) {
    const F = this.F, parts = []
    if (F === R && this.dim === 1) {
      const u = this.parts, v = b.parts
      for (let k = 0; k <= N; k++) {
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
      for (let k = 0; k <= N; k++) {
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
    for (let k = 0; k <= N; k++) {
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
    for (let k = 1; k <= N; k++) {
      let s = this.parts[k]
      for (let j = 1; j <= k; j++) s = psub(F, s, pmul(F, b.parts[j], r[k - j]))
      r.push(pscale(F, s, inv))
    }
    return new Jet(F, this.dim, r)
  }
  // log u, with value(u0) the constant term (unused by the others).
  log(value = null) {
    const F = this.F, u = this.parts, inv = F.rec(u[0][0]), L = [[value === null ? F.zero : value(u[0][0])]]
    for (let k = 1; k <= N; k++) {
      let s = zeros(F, k, this.dim)
      for (let j = 1; j < k; j++) s = padd(F, s, pint(F, pmul(F, L[j], u[k - j]), j))
      L.push(pscale(F, psub(F, u[k], pdivInt(F, s, k)), inv))
    }
    return new Jet(F, this.dim, L)
  }
  exp() { // real only
    const F = this.F, u = this.parts, E = [[iexp(u[0][0])]]
    for (let k = 1; k <= N; k++) {
      let s = zeros(F, k, this.dim)
      for (let j = 1; j <= k; j++) s = padd(F, s, pint(F, pmul(F, u[j], E[k - j]), j))
      E.push(pdivInt(F, s, k))
    }
    return new Jet(F, this.dim, E)
  }
  sqrt() { // real only
    const F = this.F, u = this.parts, r0 = isqrt(u[0][0]), inv = irec(iscale(r0, 2)), r = [[r0]]
    for (let k = 1; k <= N; k++) {
      let s = u[k]
      for (let j = 1; j < k; j++) s = psub(F, s, pmul(F, r[j], r[k - j]))
      r.push(pscale(F, s, inv))
    }
    return new Jet(F, this.dim, r)
  }
  tanh() { // real only: t' = (1 − t²)·u'
    const F = this.F, u = this.parts, t = [[itanh(u[0][0])]], w = [[is(ONE, isq(t[0][0]))]]
    for (let k = 1; k <= N; k++) {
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
    for (let k = 1; k <= N; k++) {
      let s = zeros(F, k, this.dim), c = zeros(F, k, this.dim)
      for (let j = 1; j <= k; j++) {
        s = padd(F, s, pint(F, pmul(F, u[j], Co[k - j]), j))
        c = psub(F, c, pint(F, pmul(F, u[j], S[k - j]), j))
      }
      S.push(pdivInt(F, s, k)); Co.push(pdivInt(F, c, k))
    }
    return [new Jet(F, this.dim, S), new Jet(F, this.dim, Co)]
  }
  // The largest a!·b!·|c_ab| over degree n (5, or 4): a bound on every nth
  // partial.
  fifth(n = N) {
    const P = this.parts[n], fact = [1, 1, 2, 6, 24, 120]
    let k = 0
    for (let b = 0; b < P.length; b++) {
      const a = this.dim === 1 ? n : n - b, f = fact[a] * fact[this.dim === 1 ? 0 : b]
      k = Math.max(k, upl(mag(P[b]) * f))
    }
    return k
  }
}
// The jet of s solving ds = G(s)·dv (G a jet function) with s0 its value
// enclosure: s_k = (1/k)·Σ_j j·v_j·g_(k−j).
const solve = (v, s0, G) => {
  const F = R, s = Jet.constant(F, v.dim, s0)
  for (let k = 1; k <= N; k++) {
    const g = G(s).parts
    let t = zeros(F, k, v.dim)
    for (let j = 1; j <= k; j++) t = padd(F, t, pint(F, pmul(F, v.parts[j], g[k - j]), j))
    s.parts[k] = pdivInt(F, t, k)
  }
  return s
}
// A polynomial (coefficient intervals, ascending) of a jet.
const poly = (u, coefficients) => {
  let r = Jet.constant(u.F, u.dim, coefficients[coefficients.length - 1])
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
  return f ?? Jet.constant(R, s.dim, ZERO)
}

// The planes of latitude projections. Each gives t, the plane's simple
// variable over a box (y/a for 3857, φ for 4326: an interval; the ODE's
// argument for 3031 and 3035: a jet in x/a, y/a), and h(u, terms): the jet
// of f in t at the interval point u (a univariate jet), s with it. The pair
// a·log(1 − s) + b·log(1 + s) is taken in closed form where it has one
// (3857: −(a + b)·log cosh(y/a) + linear; 4326: (a + b)·log cos φ −
// (a − b)·atanh(sin φ)): its parts' large 5th derivatives cancel.
const integrate = j => { const parts = [[ZERO]]; for (let k = 1; k <= N; k++) parts.push(pdivInt(R, j.parts[k - 1], k)); return new Jet(R, j.dim, parts) }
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
        const x = Jet.variable(2, [dn(dn(x0 - 4321000) / A), up(up(x1 - 4321000) / A)], 0).scale(kx)
        const y = Jet.variable(2, [dn(dn(y0 - 3210000) / A), up(up(y1 - 3210000) / A)], 1).scale(ky)
        const r2 = x.mul(x).add(y.mul(y))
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
        const x = Jet.variable(2, [dn(dn(x0) / A), up(up(x1) / A)], 0), y = Jet.variable(2, [dn(dn(y0) / A), up(up(y1) / A)], 1)
        return x.mul(x).add(y.mul(y)).scale(k)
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
// A univariate jet f (in t, over T0) of a jet t (holding T0): Σ f_k·(t − t0)ᵏ.
// Only its degree-5 part is kept (all fifth() reads): Σ_k f_k·[dᵏ]₅, d = t −
// t0, with d², d³ in full and [d⁴]₅ = [d²·d²]₅, [d⁵]₅ = [d²·d³]₅.
const compose = (f, t) => {
  const d = new Jet(R, t.dim, t.parts.map((p, k) => k ? p : [ZERO])), d2 = d.mul(d), d3 = d2.mul(d)
  const powers = [d.parts[N], d2.parts[N], d3.parts[N], d2.mulPart(d2, N), d2.mulPart(d3, N)]
  let top = zeros(R, N, t.dim)
  for (let k = 1; k <= N; k++) top = padd(R, top, pscale(R, powers[k - 1], f.parts[k][0]))
  const parts = [[f.parts[0][0]]]
  for (let k = 1; k < N; k++) parts.push(zeros(R, k, t.dim))
  parts.push(top)
  return new Jet(R, t.dim, parts)
}

// The degree-`upTo` part of log J for a one-variable complex jet J,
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
const logPart = (J, upTo) => {
  const P = J.parts
  if (J.F !== C || J.dim !== 1) return J.log(null, upTo).parts[upTo][0]
  for (let k = 0; k <= upTo; k++) if (P[k][0] === CZERO) return J.log(null, upTo).parts[upTo][0]
  const u = []
  for (let k = 0; k <= upTo; k++) u.push(flat(P[k][0]))
  const iv = flat(crec(P[0][0])), L = [null]
  for (let k = 1; k <= upTo; k++) {
    let s = null
    for (let j = 1; j < k; j++) {
      const t = fcreal(fcmul(L[j], u[k - j]), j, j)
      s = s === null ? t : fcadd(s, t)
    }
    let d = u[k]
    if (s !== null) { const r = 1 / k; d = fcsub(u[k], fcreal(s, dn(r), up(r))) }
    L.push(fcmul(d, iv))
  }
  const z = L[upTo]
  return cx([z[0], z[1]], [z[2], z[3]])
}

// ------------------------------------------------------- theta functions
// θ1..θ4 of nome q = e^{−π} (Jacobi's lemniscatic case, k = 1/√2):
// θ1 = 2Σ(−1)ⁿq^((n+½)²) sin((2n+1)z), θ2 = 2Σq^((n+½)²) cos((2n+1)z),
// θ3,4 = 1 + 2Σ(±1)ⁿq^(n²) cos(2nz); the jet of each at Z + t (Z a complex
// rectangle), the series' tail bounded by Σ|c_n|·m⁵·cosh(m·|Im z|).
const TERMS = 7, FACT = [1, 1, 2, 6, 24, 120]
const thetaCoefficients = (() => {
  const out = {}
  for (const j of [1, 2, 3, 4]) {
    out[j] = []
    for (let n = j <= 2 ? 0 : 1; n < TERMS + 40; n++) {
      const p = j <= 2 ? (n + .5) ** 2 : n * n, sign = (j === 1 || j === 4) && n % 2 ? -1 : 1
      const m = j <= 2 ? 2 * n + 1 : 2 * n, c = iscale(iexp(ineg(im(PI, exact(p)))), 2 * sign)
      // (the k-th Taylor coefficient's factor c·mᵏ/k!)
      out[j].push({m, c, p, ck: [0, 1, 2, 3, 4, 5].map(k => im(c, id(exact(m ** k), exact(FACT[k]))))})
    }
  }
  return out
})()
const thetaJet = (j, Z, trig = new Map()) => {
  // The same interval operations, in the same order, as the Interval/Complex form, on plain
  // numbers: no object per term. acc holds, per k, re lo, hi, im lo, hi.
  const acc = new Float64Array(4 * (N + 1))
  if (j >= 3) acc[0] = 1, acc[1] = 1
  const terms = thetaCoefficients[j]
  for (let t = 0; t < TERMS; t++) {
    const {m, ck} = terms[t]
    // (cos, sin of mZ: shared by θ1 and θ2, and by θ3 and θ4)
    let cs = trig.get(m)
    if (!cs) { const W = creal(Z, exact(m)); trig.set(m, cs = [ccos(W), csin(W)]) }
    const cw = cs[0], sw = cs[1]
    // the k-th derivative of sin or cos at W: a rotation of (sin, cos)
    for (let k = 0; k <= N; k++) {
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
  // Tail: n ≥ TERMS, each coefficient's term ≤ |c|·m⁵·cosh(m·B).
  const B = mag(Z.im)
  let tail = 0
  for (let t = TERMS; t < terms.length; t++) {
    const {m, p} = terms[t], b = upl(2 * Math.exp(-Math.PI * p * (1 - 1e-15) + m * B) * m ** 5)
    tail = up(tail + b)
    if (b < tail * 1e-20 && t > TERMS + 2) { tail = up(tail * 2); break }
    if (t === terms.length - 1) fail()
  }
  if (!Number.isFinite(tail)) fail()
  const parts = []
  for (let k = 0; k <= N; k++) { const o = 4 * k; parts.push([cx([dn(acc[o] + -tail), up(acc[o + 1] + tail)], [dn(acc[o + 2] + -tail), up(acc[o + 3] + tail)])]) }
  return new Jet(C, 1, parts)
}
const theta0 = j => thetaJet(j, cx(ZERO)).parts[0][0].re
const C0 = id(theta0(4), theta0(2)) // cn = c0·θ2/θ4
const EMIPI4 = cx(isqrt(half(ONE)), ineg(isqrt(half(ONE)))) // e^{−iπ/4}

// ------------------------------------------------------------------ models
// Each model bounds K over a cell [x0, y0, x1, y1] (plane coordinates),
// throwing UNBOUNDED where it cannot.
function latitudeModel(plane, terms, sLimit, order) {
  const p = latitudePlanes[plane], parts = split(terms), divisor = im(LN2, exact(dn(dn(dn(p.scale ** order)))))
  return {
    yOnly: p.yOnly,
    cell(box) {
      const t = p.t(box), t0 = p.yOnly ? t : t.parts[0][0]
      const {s, f} = p.h(Jet.variable(1, t0, 0), parts)
      const s0 = s.parts[0][0]
      if (sLimit && !(s0[0] >= -sLimit && s0[1] <= sLimit)) fail()
      // (compose() keeps degree 5 only: order 4 on the 1-D planes alone.)
      if (order !== N && !p.yOnly) fail()
      return id(exact((p.yOnly ? f : compose(f, t)).fifth(order)), divisor)[1]
    },
  }
}

// A Mercator plane against a Peirce projection: f·ln2 = Re G + linear, G =
// ½·Σ_k log(e^{iz/a} − r_k) (r_k = M⁻¹(e^{iπ(2k+1)/4}), the singular
// points), so ∂⁵f is within |G⁽⁵⁾|/ln2 = ½·a⁻⁵·Σ_k |q_k·A4(q_k)|/|1 − q_k|⁵
// /ln2, q_k = e^{iz/a}/r_k, A4(q) = 1 + 11q + 11q² + q³ (Eulerian); ∂⁴f
// (order 4) likewise with a⁻⁴, A3(q) = 1 + 4q + q² and |1 − q_k|⁴.
function mercatorPeirceModel(P, order) {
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
  const K0 = up(id(half(ONE), im(LN2, exact(A ** order)))[1])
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
  return {
    yOnly: false,
    cell([x0, y0, x1, y1]) {
      const X = [dn(dn(x0) / A), up(up(x1) / A)], Y = [dn(dn(y0) / A), up(up(y1) / A)], e = iexp(ineg(Y))
      let sum = 0
      for (const {r, arg} of roots) {
        const rho = [dn(e[0] / r[1]), up(e[1] / r[0])], t = is(X, arg)
        const m = rho[1], a4 = order === N ? upl(m * (1 + 11 * m + 11 * m * m + m * m * m)) : upl(m * (1 + 4 * m + m * m))
        const d = nearest(rho[0], rho[1], t[0], t[1])
        if (!(d > 0)) fail()
        sum = up(sum + upl(a4 / dnl(d ** order)))
      }
      return upl(K0 * sum)
    },
  }
}

// A Peirce plane against a latitude projection L (c, R): with N = δ̃θ2 − βθ4
// and D = αθ4 − γ̃θ2 (ζ = N/D, δ̃ = δ·e^{−iπ/4}·c0, γ̃ likewise),
//   f·ln2 = ±[(c − 1)/2·Re log(ND) + Re log(θ1θ3) − (c + 1)/2·log Σ + R(s)]
// + const, Σ = |N|² + |D|², s = (|D|² − |N|²)/Σ. The harmonic part through
// complex jets (|∂⁵ Re G| ≤ |G⁽⁵⁾|), the rest through real jets; order 4
// likewise from the jets' degree-4 parts. cell(box, true) on a point box:
// a lower bound of what cell() gives on any box holding the point (its
// harmonic part's least magnitude there, rounded down; the rest, ≥ 0,
// dropped).
function thetaModel(P, L, zetaLimit, order) {
  const k2 = id(PI, iscale(KE, 2)) // π/(2K)
  const kappa = im(k2, id(isqrt(half(ONE)), exact(A))) // |dz/dw|
  const unit = P.sigma > 0 ? EMIPI4 : cneg(EMIPI4) // dz/dw / |dz/dw|
  const kappa5 = upl(kappa[1] ** order)
  const dt = cmul(P.de, creal(EMIPI4, C0)), gt = cmul(P.ga, creal(EMIPI4, C0))
  const plain = czero(P.be) && czero(P.ga)
  const hw = (L.c - 1) / 2, nonHarmonic = !(L.c === -1 && L.terms.length === 0)
  const lin = (a, J1, b, J2) => J1.scale(a).add(J2.scale(b))
  // The order's coefficient of log J (J a complex jet).
  const log5 = J => logPart(J, order)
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
  return {
    yOnly: false,
    lower: true,
    cell([x0, y0, x1, y1], lower = false) {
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
      const trig = new Map(), T = [1, 2, 3, 4].map(j => thetaJet(j, Z, trig))
      const [t1, t2, t3, t4] = T
      const Nj = plain ? t2 : lin(dt, t2, cneg(P.be), t4), Dj = plain ? t4 : lin(P.al, t4, cneg(gt), t2)
      if (zetaLimit) {
        const n0 = Nj.parts[0][0], d0 = Dj.parts[0][0], dl = cabsLo(d0)
        const nk = plain ? creal(n0, C0) : n0 // (plain: ζ = c0·θ2/θ4 up to a unit)
        if (!(dl > 0)) fail()
        const hi = upl(cabsHi(nk) / dl), lo = dnl(cabsLo(nk) / cabsHi(d0))
        if (!(hi <= zetaLimit[1] && lo >= zetaLimit[0])) fail()
      }
      let G = cadd(log5(t1), log5(t3))
      if (hw !== 0) G = cadd(G, creal(cadd(log5(Nj), log5(Dj)), exact(hw)))
      if (lower) return Math.max(0, id(exact(Math.max(0, dnl(dnl(FACT[order] * cabsLo(G)) * kappa5))), LN2)[0])
      let k = upl(upl(FACT[order] * cabsHi(G)) * kappa5)
      if (nonHarmonic) {
        const [nr, ni] = toReal(plain ? Nj.scale(cx(C0)) : Nj, unit), [dr, di] = toReal(Dj, unit)
        const n2 = nr.mul(nr).add(ni.mul(ni)), d2 = dr.mul(dr).add(di.mul(di)), sigma = n2.add(d2), s = d2.sub(n2).div(sigma)
        let h = ofS(s, L.terms)
        if (L.c !== -1) h = h.add(sigma.log(ilog).scale(exact(-(L.c + 1) / 2)))
        k = up(k + upl(h.fifth(order) * kappa5))
      }
      return up(id(exact(k), LN2)[1])
    },
  }
}

// --------------------------------------------------------------- the bound
/**
 * The smoothness of a DistortionField: bound(box) → K | null, or null for a
 * pair it cannot bound. `definition(code)` gives a projection's definition.
 */
export class DistortionSmoothness {
  // A box of size 2^−c of the extent (its larger side, in fractions) is
  // covered by the cells of level c + LEVELS while c < COARSE (cells box/4
  // to box/8: the builder's remainder boxes at its first depths, where
  // overestimation costs evaluations), of level c (box/1 to box/2) below.
  static LEVELS = 2
  static COARSE = 6
  static MAX_LEVEL = 26
  /** Cells coarser than this level are bounded through their children too. */
  static REFINE_1D = 8
  static REFINE_2D = 5

  /** The caps' margin: at() is to be within ACCURACY/CAP_MARGIN of the field outside them by the error model (free: docs/proofs/stencil/ 5). */
  static CAP_MARGIN = 2

  /**
   * `stencil`: DistortionField's, {step (plane units), curvature (its bend
   * tolerance), k4 (the fourth-order bound), accuracy (what at() is to
   * meet)}; it sizes the caps about singular points. `order` 4: bounds on
   * the 4th partials instead (for the builder's order-4 acceptance; none
   * for the latitude planes not 1-D).
   */
  static of({target, source, coordinate, definition, extent, periodicX, stencil, order = 5}) {
    if (coordinate !== 'target' && coordinate !== 'source') throw new RangeError(`Unknown coordinate ${JSON.stringify(coordinate)}: expected 'target' or 'source'`)
    const d = code => DEFINITIONS.get(definition(code) ?? CODES[code])
    const T = d(target), S = d(source), plane = coordinate === 'source' ? S : T, other = coordinate === 'source' ? T : S
    if (!T || !S || !plane?.plane) return null
    const model = DistortionSmoothness.#model(plane, other, coordinate, S, T, order)
    if (!model) return null
    // K bounds the field; the builder samples at(), whose stencil (mapped
    // through the other projection: source coordinates, the only ones with
    // a cap) is ill-conditioned near that projection's singular point:
    // 3035's antipode (−170°, −52°), 3031's north pole. Within the cap
    // (#cap) K is null.
    const cap = other.singular ? DistortionSmoothness.#cap(plane.plane, other.singular, stencil) : null
    const exclusion = cap ? DistortionSmoothness.#exclusion(plane.plane, cap) : null
    if (other.singular && !exclusion) return null
    const bound = new DistortionSmoothness(model, extent, periodicX, exclusion)
    /** The cap about the singular point, {lon, lat, radius} in degrees, or null. */
    bound.cap = cap
    return bound
  }

  // The cap's radius (docs/proofs/stencil/ 4): the least δ beyond which the
  // error model of at()'s area stays within 2·ln2·accuracy/CAP_MARGIN (the
  // relative area error of a field error accuracy/CAP_MARGIN). The model,
  // for a base step of h radians on the ground (hMax along the plane's
  // longer ground axis there, hMin the shorter):
  //   within 2·hMax/curvature the fourth-order stencil fails its bend test
  //     (c = h/δ at 2h) and the second-order one, shrunk, may be off by its
  //     whole budget: unbounded;
  //   beyond, its truncation k4·cond(δ)·(hMax/δ)⁴ plus the projection's
  //     noise(δ, hMin).
  // Both decrease with δ: bisection.
  static #cap(plane, singular, {step, curvature, k4, accuracy}) {
    const D = Math.PI / 180, R = 6378137, c = Math.cos(singular.lat * D)
    // The step's ground length in radians, along x and y of the plane.
    const h = plane === 'mercator' ? [step / R * c, step / R * c] : plane === 'lonlat' ? [step * D * c, step * D] : null
    if (!h) return null
    const hMax = Math.max(...h), hMin = Math.min(...h), budget = 2 * Math.LN2 * accuracy / DistortionSmoothness.CAP_MARGIN
    const error = d => d < 2 * hMax / curvature ? Infinity : k4 * singular.condition(d) * (hMax / d) ** 4 + singular.noise(d, hMin)
    let lo = 0, hi = Math.PI / 2
    if (error(hi) > budget) return null
    for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (error(m) > budget) lo = m; else hi = m }
    return {lon: singular.lon, lat: singular.lat, radius: hi / D}
  }

  // A box of the plane holding the cap of `radius` degrees about (lon, lat),
  // or null for a plane it is not given for.
  static #exclusion(plane, {lon, lat, radius}) {
    const D = Math.PI / 180, R = 6378137
    const p0 = Math.max(-90, lat - radius), p1 = Math.min(90, lat + radius)
    const w = Math.abs(lat) + radius >= 90 ? Infinity : Math.asin(Math.min(1, Math.sin(radius * D) / Math.cos(lat * D))) / D
    const box = [lon - w, p0, lon + w, p1]
    if (plane === 'lonlat') return box
    // (Mercator, spherical: x = Rλ, y = R·atanh(sin φ), each widened by 1 m.)
    if (plane === 'mercator') return [box[0] * D * R - 1, R * Math.atanh(Math.sin(p0 * D)) - 1, box[2] * D * R + 1, R * Math.atanh(Math.sin(p1 * D)) + 1]
    return null
  }

  static #model(plane, other, coordinate, S, T, order) {
    // Target coordinates: the domain is the source's; bounded only where it
    // is known (3857: |ψ| ≤ π, i.e. |s| ≤ tanh π; ground and 4326: all).
    const mercator = DEFINITIONS.get(CODES['EPSG:3857'])
    let sLimit = null, zetaLimit = null
    if (coordinate === 'target') {
      if (S === mercator) { sLimit = dnl(TANH_PI); zetaLimit = [upl(Math.exp(-Math.PI)), dnl(Math.exp(Math.PI))] }
      else if (S.plane && S.plane !== 'lonlat') return null
    }
    if (plane.kind === 'latitude' && other.kind === 'latitude') return latitudeModel(plane.plane, difference(S, T), sLimit, order)
    if (plane.plane === 'mercator' && other.kind === 'peirce') return mercatorPeirceModel(other, order)
    if (plane.kind === 'peirce' && other.kind === 'latitude') return thetaModel(plane, other, zetaLimit, order)
    return null
  }

  constructor(model, extent, periodicX, exclusion = null) {
    this.model = model
    this.exclusion = exclusion
    this.extent = extent
    this.periodicX = !!periodicX
    this.levels = []
    // (refined()'s cells and points.)
    this.cells4 = new Map()
    this.least = new Map()
    this.refine = model.yOnly ? DistortionSmoothness.REFINE_1D : DistortionSmoothness.REFINE_2D
    this.stats = {queries: 0, cells: 0, unbounded: 0, ms: 0, refinedMs: 0}
  }

  #cell(level, i, j) {
    let map = this.levels[level]
    if (!map) map = this.levels[level] = new Map()
    const n = 2 ** level, key = i * n + j
    let k = map.get(key)
    if (k !== undefined) return k
    const e = this.extent, w = (e[2] - e[0]) / n, h = (e[3] - e[1]) / n, pad = 1e-9
    const box = [e[0] + (i - pad) * w, e[1] + (j - pad) * h, e[0] + (i + 1 + pad) * w, e[1] + (j + 1 + pad) * h]
    try { k = this.model.cell(box); if (!(k >= 0 && k < Infinity)) k = null } catch (error) { if (error !== UNBOUNDED) throw error; k = null }
    this.stats.cells++
    if (k === null) this.stats.unbounded++
    // A coarse cell: also bounded as the largest of its children's (each a
    // bound over a part of it, the children covering it), the less of the
    // two kept: interval jets over a wide cell overestimate.
    if (level < this.refine) {
      let K = 0
      const children = this.model.yOnly ? [[0, 2 * j], [0, 2 * j + 1]] : [[2 * i, 2 * j], [2 * i + 1, 2 * j], [2 * i, 2 * j + 1], [2 * i + 1, 2 * j + 1]]
      for (const [ci, cj] of children) {
        const c = this.#cell(level + 1, ci, cj)
        if (c === null) { K = null; break }
        if (c > K) K = c
      }
      if (K !== null && !(k !== null && k <= K)) k = K
    }
    map.set(key, k)
    return k
  }

  #excluded([x0, y0, x1, y1]) {
    const [a, b, c, d] = this.exclusion
    if (y1 < b || y0 > d) return false
    if (!Number.isFinite(a) || !Number.isFinite(c)) return true
    if (!this.periodicX) return x1 >= a && x0 <= c
    const W = this.extent[2] - this.extent[0]
    if (x1 - x0 >= W) return true
    const k = Math.ceil((x0 - c) / W) // the first copy of [a, c] not left of x0
    return a + k * W <= x1
  }

  /** K over box = [x0, y0, x1, y1] (plane coordinates) within the extent (x
   *  wrapped where periodic; core/smoothness.js clamps its boxes to it too),
   *  or null. */
  bound([x0, y0, x1, y1]) {
    const t = performance.now()
    this.stats.queries++
    try {
      const e = this.extent, ew = e[2] - e[0], eh = e[3] - e[1]
      if (!(x0 <= x1 && y0 <= y1)) return null
      if (this.exclusion && this.#excluded([x0, y0, x1, y1])) return null
      const size = this.model.yOnly ? (y1 - y0) / eh : Math.max((x1 - x0) / ew, (y1 - y0) / eh)
      const coarse = Math.floor(-Math.log2(size)), level = size > 0 ? Math.max(0, Math.min(DistortionSmoothness.MAX_LEVEL, coarse + (coarse < DistortionSmoothness.COARSE ? DistortionSmoothness.LEVELS : 0))) : DistortionSmoothness.MAX_LEVEL
      const n = 2 ** level
      const range = (a, b, o, l, wrap) => {
        let i0 = Math.floor((a - o) / l * n), i1 = Math.ceil((b - o) / l * n) - 1
        if (i1 < i0) i1 = i0
        if (!wrap) { i0 = Math.max(0, Math.min(n - 1, i0)); i1 = Math.max(0, Math.min(n - 1, i1)) }
        else if (i1 - i0 >= n) { i0 = 0; i1 = n - 1 }
        return [i0, i1]
      }
      const [j0, j1] = range(y0, y1, e[1], eh, false)
      const [i0, i1] = this.model.yOnly ? [0, 0] : range(x0, x1, e[0], ew, this.periodicX)
      let K = 0
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        const k = this.#cell(level, ((i % n) + n) % n, j)
        if (k === null) return null
        if (k > K) K = k
      }
      return K
    } finally {
      this.stats.ms += performance.now() - t
    }
  }

  /**
   * K over box (bound()'s), refined until it is within `need` or cannot be:
   * core/smoothness.js's order-4 input (box, need, cell), box a leaf grown
   * by one side each way and cell its sides (coordinates; box is then a
   * whole number of cells per axis, else bound(box) alone). The steps, each
   * only where the last is above need: bound(box); the model's least value
   * (cell(point, true)) at the box's centre and corners, above need: no
   * cover of the box can be within it, so none is tried; the box's cells,
   * then each split 2 × 2, then 4 × 4, each step stopping at its first cell
   * above need. A cell's value is the less of its own (the model's, kept
   * across queries) and its parent's (both bound it); one whose parent is
   * within need is not computed. A cell above need after a step: its
   * centre's least value above need stops the refinement too. null where
   * K is not known, or the box meets the exclusion.
   */
  refined(box, need, cell = null) {
    const t = performance.now()
    try {
      let v = this.bound(box)
      if (v !== null && v <= need) return v
      if (this.exclusion && this.#excluded(box)) return null
      const lower = this.model.lower === true
      if (lower && [[(box[0] + box[2]) / 2, (box[1] + box[3]) / 2], [box[0], box[1]], [box[2], box[1]], [box[0], box[3]], [box[2], box[3]]].some(([x, y]) => this.#least(x, y) > need)) return v
      if (!cell) return v
      const e = this.extent, W = box[2] - box[0], H = box[3] - box[1], nx = Math.round(W / cell[0]), ny = Math.round(H / cell[1])
      if (!(nx >= 1 && ny >= 1 && Math.abs(nx * cell[0] - W) <= 1e-9 * W && Math.abs(ny * cell[1] - H) <= 1e-9 * H)) return v
      // (Cells by their size, as a count per extent side, and index: the
      // leaf's sides are the extent's over powers of 2.)
      const kx = Math.round((e[2] - e[0]) / cell[0]), ky = Math.round((e[3] - e[1]) / cell[1])
      const ix0 = Math.round((box[0] - e[0]) / cell[0]), iy0 = Math.round((box[1] - e[1]) / cell[1])
      const own = (n, i, j) => {
        const key = kx * n + ',' + ky * n + ',' + (ix0 * n + i) + ',' + (iy0 * n + j)
        let c = this.cells4.get(key)
        if (c === undefined) {
          const dx = W / (nx * n), dy = H / (ny * n), px = dx * 1e-9, py = dy * 1e-9
          c = this.#model4([box[0] + i * dx - px, box[1] + j * dy - py, box[0] + (i + 1) * dx + px, box[1] + (j + 1) * dy + py])
          this.cells4.set(key, c)
        }
        return c
      }
      const steps = [1, 2, 4], values = new Map()
      const value = (s, i, j) => {
        const key = s * 1e6 + i * 1e3 + j
        let c = values.get(key)
        if (c !== undefined) return c
        const r = s > 0 ? steps[s] / steps[s - 1] : 0, p = s > 0 ? value(s - 1, Math.floor(i / r), Math.floor(j / r)) : v
        if (p !== null && p <= need) c = p
        else {
          const k = own(steps[s], i, j)
          c = k === null ? p : p === null ? k : Math.min(k, p)
        }
        values.set(key, c)
        return c
      }
      for (let s = 0; s < steps.length; s++) {
        const X = nx * steps[s], Y = ny * steps[s]
        let K = 0, above = null
        for (let i = 0; i < X && above === null; i++) for (let j = 0; j < Y; j++) {
          const c = value(s, i, j)
          if (c === null || c > need) { above = [i, j, c]; break }
          if (c > K) K = c
        }
        if (above === null) return v === null || K < v ? K : v
        if (lower && above[2] !== null && this.#least(box[0] + (above[0] + .5) * W / X, box[1] + (above[1] + .5) * H / Y) > need) break
      }
      return v
    } finally {
      this.stats.refinedMs += performance.now() - t
    }
  }

  // The model on one cell (null where unbounded), counted.
  #model4(box) {
    this.stats.cells++
    try { const k = this.model.cell(box); return k >= 0 && k < Infinity ? k : null } catch (error) { if (error !== UNBOUNDED) throw error; this.stats.unbounded++; return null }
  }

  // The model's least value at a point (cell(point, true)), kept by point.
  #least(x, y) {
    const e = this.extent, key = Math.round((x - e[0]) / (e[2] - e[0]) * 2 ** 40) + ',' + Math.round((y - e[1]) / (e[3] - e[1]) * 2 ** 40)
    let k = this.least.get(key)
    if (k === undefined) {
      try { k = this.model.cell([x, y, x, y], true); if (!(k >= 0)) k = 0 } catch (error) { if (error !== UNBOUNDED) throw error; k = 0 }
      this.least.set(key, k)
    }
    return k
  }

  /** K over box per partial, [K50, K41, K32, K23, K14, K05] (core/
   *  smoothness.js), where the field varies in y only (the 1-D planes:
   *  f = h(t(y)), so every partial with an x is 0); else bound(box). */
  partials(box) {
    const K = this.bound(box)
    return K !== null && this.model.yOnly ? [0, 0, 0, 0, 0, K] : K
  }
}
