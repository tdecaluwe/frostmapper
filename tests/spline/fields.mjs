// Test fields for tests/spline/*_node.mjs, each with a rigorous bound on its 4th partials (K4) in any frame:
// K4({phi, a0, a1, b0, b1}) → [K40, K31, K22, K13, K04] over the rectangle {α·n + β·t : α ∈ [a0, a1], β ∈ [b0, b1]},
// n = (cos φ, sin φ), t = (−sin φ, cos φ); null where none is known.
const corners = ({phi, a0, a1, b0, b1}) => { const c = Math.cos(phi), s = Math.sin(phi); return [[a0, b0], [a1, b0], [a0, b1], [a1, b1]].map(([a, b]) => [a * c - b * s, a * s + b * c]) }

// sup |tanh⁽⁴⁾(u)| over [u0, u1]: tanh⁽⁴⁾ = sech²u·(16t − 24t³), t = tanh u; endpoints and the critical points
const CRIT4 = [(120 - Math.sqrt(6720)) / 240, (120 + Math.sqrt(6720)) / 240].map(s => Math.atanh(Math.sqrt(s)))
const tanh4abs = u => { const c = Math.cosh(u), t = Math.tanh(u); return (c === Infinity ? 0 : 1 / (c * c)) * (Math.abs(16 * t - 24 * t ** 3) + 1e-12) }
const tanh4sup = (u0, u1) => {
  const lo = Math.min(u0, u1), hi = Math.max(u0, u1), pad = 1e-12 * (1 + Math.max(Math.abs(lo), Math.abs(hi))), l = lo - pad, h = hi + pad
  const a = l <= 0 && h >= 0 ? 0 : Math.min(Math.abs(l), Math.abs(h)), b = Math.max(Math.abs(l), Math.abs(h))
  let m = Math.max(tanh4abs(a), tanh4abs(b))
  for (const c of CRIT4) if (c >= a && c <= b) m = Math.max(m, tanh4abs(c))
  return Math.max(m * (1 + 1e-12), Number.MIN_VALUE)
}

/** steep: the front 50·tanh(200(x − .5)) on the unit square. ∂n^a∂t^b f = cos^a Δ·sin^b Δ·A·k⁴·tanh⁽⁴⁾(u). */
export const steep = (() => {
  const A = 50, k = 200, d = .5
  return {
    extent: [0, 0, 1, 1],
    at: ([x]) => A * Math.tanh(k * (x - d)),
    K4: r => { const us = corners(r).map(([x]) => k * (x - d)), K = A * k ** 4 * tanh4sup(Math.min(...us), Math.max(...us))
      const c = Math.abs(Math.cos(r.phi)), s = Math.abs(Math.sin(r.phi)); return [0, 1, 2, 3, 4].map(b => K * c ** (4 - b) * s ** b * (1 + 1e-12)) },
  }
})()

// smooth = sin(3x)cos(2y) + xy = ½[sin(3x + 2y) + sin(3x − 2y)] + xy: every 4th partial in every frame ≤ 13² = 169
const smooth = ([x, y]) => Math.sin(3 * x) * Math.cos(2 * y) + x * y
const K169 = [169, 169, 169, 169, 169].map(k => k * (1 + 1e-12))
const hash = (x, y) => { const s = Math.sin(x * 12.9898e3 + y * 78.233e3) * 43758.5453; return 2 * (s - Math.floor(s)) - 1 } // [−1, 1], deterministic

/** noise: smooth plus deterministic noise of amplitude .1·.003 (K bounds the smooth part; the noise is the builder's to find). */
export const noise = {extent: [0, 0, 1, 1], smooth, at: p => smooth(p) + .1 * .003 * hash(...p), K4: () => K169}

/** jump: smooth + 1 above the curve y = .5 + .1·sin 6x; no K on rectangles that may meet the curve. */
export const jump = (() => {
  const g = x => .5 + .1 * Math.sin(6 * x)
  const meets = (x0, y0, x1, y1) => { const gm = g((x0 + x1) / 2), h = .3 * (x1 - x0) * (1 + 1e-9); return y0 <= gm + h && y1 >= gm - h }
  const at = p => smooth(p) + (p[1] > g(p[0]) ? 1 : 0)
  return {extent: [0, 0, 1, 1], at, g,
    K4: r => { const C = corners(r), xs = C.map(p => p[0]), ys = C.map(p => p[1]); return meets(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)) ? null : K169 }}
})()

/** The hash of the golden rows: over the leaves' corners in leaf order (spline.tv). */
export const unitHash = tv => { let h = 0; for (let i = 0; i < tv.length; i += 2) h = (h * 31 + Math.round(tv[i] * 1e9) * 7 + Math.round(tv[i + 1] * 1e9)) % 1000000007; return h }
export const tripHash = tv => { let h = 0; for (let i = 0; i < tv.length; i += 2) h = (Math.imul(h, 31) + Math.round(tv[i] * 1e3) + Math.round(tv[i + 1] * 7e3)) | 0; return h }

// The same smooth function on the disc |p − (.5, .5)| ≤ .4 (null outside), with its domain given three ways
const C = [.5, .5], R = .4
const inDisc = ([x, y]) => (x - C[0]) ** 2 + (y - C[1]) ** 2 <= R * R
const discAt = p => inDisc(p) ? smooth(p) : null
/** disc, curves: the circle c(t) = C + R(cos t, sin t), t ∈ [0, 2π], |c''| = R exactly; its side is probed. */
export const discCurves = {extent: [0, 0, 1, 1], at: discAt, K4: () => K169, inDisc,
  domain: {curves: [{t0: 0, t1: 2 * Math.PI, closed: true, at: t => [C[0] + R * Math.cos(t), C[1] + R * Math.sin(t)], bend: () => R}]}}
/** disc, polygons: the inscribed 256-gon as the domain's polygon (interior), band 0 (the field itself is null past it). */
export const discPolygon = (() => {
  const n = 256, pts = Array.from({length: n}, (_, i) => [C[0] + R * Math.cos(2 * Math.PI * i / n), C[1] + R * Math.sin(2 * Math.PI * i / n)])
  const inPoly = ([x, y]) => { let w = false; for (let i = 0, j = n - 1; i < n; j = i++) { const a = pts[i], b = pts[j]; if ((a[1] > y) !== (b[1] > y) && x < a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1])) w = !w } return w }
  return {extent: [0, 0, 1, 1], at: p => inPoly(p) ? smooth(p) : null, K4: () => K169, inPoly, domain: {polygons: [{pts, interior: true}]}}
})()
/** disc, inside: values everywhere (smooth extends past the circle), the domain as a predicate. */
export const discInside = {extent: [0, 0, 1, 1], at: smooth, K4: () => K169, inDisc, domain: {inside: inDisc}}
