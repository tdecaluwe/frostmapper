// Checks for the tears of PEIRCE and Triptychial (docs/proofs/curves/README.md §3.1).
// Run from the repository root:
//   node --experimental-loader ./tests/node-real-ol-loader.mjs docs/proofs/curves/tears.mjs
// 1. The horizontal Peirce's equator arcs (§3.1, step 1): with ψ = λ − λ₀,
//    the northern image of (ψ, 0) is on X = −2K for ψ ∈ [−135°, −45°], on
//    X = 0 for ψ ∈ [45°, 135°], on Y = −K for |ψ| ≤ 45° and on Y = +K for
//    |ψ| ≥ 135°.
// 2. The south sheet is the north one reflected (step 2): forward(λ, −φ) =
//    (−X, Y) for forward(λ, φ) = (X, Y): Y bit for bit, X to rounding.
// 3. Across the arcs on X = 0 and X = ±2K the map is continuous in the plane
//    wrapped by 4K (step 3); across Y = ±K it is not (the tears).
// 4. Triptychial's oblique equator: geographic latitude sin φ = cos 45°·
//    cos(λ' − 45°) at rotated longitude λ' (step 4); its torn quarters
//    (|λ'| ≤ 45°, |λ'| ≥ 135°) reach 45° N and 45° S, at two of the four
//    singular points, and the singular points are where step 1's arcs meet.
// 5. A scan of the projections' own transforms at 0.05°, with images
//    compared across the wrapped target's seam: the tears lie within the
//    latitudes the bend bound uses (PEIRCE 0, Triptychial −45° to 45°).
import {getTransform} from 'ol/proj.js'
import {get} from '../../../src/map/projections/worker-index.js'
import {horizontalForward, HORIZONTAL_HALF_HEIGHT as K} from '../../../src/map/projections/peirce-horizontal.js'
const r = Math.PI / 180
let failures = 0
const check = (ok, text) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${text}`); if (!ok) failures++ }

// 1. Equator arcs (φ = +1e-13: the northern sheet).
{
  let bad = 0
  for (let k = -1800; k < 1800; k++) {
    const psi = (k + .5) / 10, [X, Y] = horizontalForward(psi * r, 1e-13), a = Math.abs(psi)
    const want = psi >= -135 && psi <= -45 ? Math.abs(X + 2 * K) : psi >= 45 && psi <= 135 ? Math.abs(X) : a <= 45 ? Math.abs(Y + K) : Math.abs(Y - K)
    if (!(want < 1e-7 * K)) bad++
  }
  check(!bad, `1. equator arcs on the square's sides as derived (3,600 longitudes, ${bad} off by more than 1e-7 K)`)
}
// 2. Reflection.
{
  let bad = 0, seed = 7
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 }
  for (let i = 0; i < 100000; i++) {
    const lon = (rnd() * 2 - 1) * Math.PI, lat = rnd() * Math.PI / 2
    const [X, Y] = horizontalForward(lon, lat), [Xs, Ys] = horizontalForward(lon, -lat)
    if (Math.abs(Xs + X) > 4 * Number.EPSILON * K || Ys !== Y) bad++
  }
  check(!bad, `2. forward(λ, −φ) = (−X, Y) to rounding (100,000 points, ${bad} off)`)
}
// 3. Continuity across the arcs, modulo 4K.
{
  const d = 1e-6, wrap = x => x - 4 * K * Math.round(x / (4 * K))
  let worstGlued = 0, leastTorn = Infinity
  for (let k = -1800; k < 1800; k++) {
    const psi = (k + .5) / 10
    if (Math.abs(Math.abs(Math.abs(psi) - 90) - 45) < .5) continue // the singular points
    const [X1, Y1] = horizontalForward(psi * r, d * r), [X2, Y2] = horizontalForward(psi * r, -d * r)
    const gap = Math.hypot(wrap(X1 - X2), Y1 - Y2)
    if (Math.abs(psi) > 45 && Math.abs(psi) < 135) worstGlued = Math.max(worstGlued, gap); else leastTorn = Math.min(leastTorn, gap)
  }
  check(worstGlued < 1e-4 && leastTorn > .05, `3. across X = 0, ±2K: images ${worstGlued.toExponential(1)} apart (mod 4K) at 1e-6°; across Y = ±K at least ${leastTorn.toFixed(3)} (torn)`)
}
// 4. Triptychial's oblique equator and its singular points.
{
  const T = get('FROST:TRIPTYCHIAL'), inv = getTransform(T, 'EPSG:4326'), a = 6378137
  // The ob_tran inverse at rotated latitude 0: invert through its own steps
  // (scroll −K, then the affine −1): the rotated (λ', 0) is at horizontal
  // forward (X, Y), so at Triptychial plane −(wrap(X − K), Y).
  let worst = 0, hi = -90, lo = 90, hiAt = null, loAt = null
  for (let k = -1800; k < 1800; k++) {
    const lam = (k + .5) / 10, [X, Y] = horizontalForward(lam * r, 0)
    let x = X - K
    x -= 4 * K * Math.round(x / (4 * K))
    const g = inv([-x * a, -Y * a]), want = Math.asin(Math.SQRT1_2 * Math.cos((lam - 45) * r)) / r
    worst = Math.max(worst, Math.abs(g[1] - want))
    if (Math.abs(lam) <= 45 || Math.abs(lam) >= 135) {
      if (g[1] > hi) hi = g[1], hiAt = g
      if (g[1] < lo) lo = g[1], loAt = g
    }
  }
  check(worst < 1e-5, `4. sin φ = cos 45°·cos(λ' − 45°) on the oblique equator (largest difference ${worst.toExponential(1)}°)`)
  check(hi <= 45 && hi > 44.9 && lo >= -45 && lo < -44.9, `4. torn quarters between ${lo.toFixed(3)}° (at ${loAt.map(v => v.toFixed(1))}) and ${hi.toFixed(3)}° (at ${hiAt.map(v => v.toFixed(1))})`)
  const corners = [[1, 1], [-1, -1], [1, -1], [-1, 1]].map(([u, v]) => inv([u * K * a, v * K * a]).map(c => +c.toFixed(6)))
  check(JSON.stringify(corners) === JSON.stringify([[180, 45], [0, -45], [90, 0], [-90, 0]]), `4. singular points (±K, ±K): ${JSON.stringify(corners)}`)
}
// 5. Scan with the wrapped seam unwrapped.
for (const [code, lo, hi] of [['EPSG:PEIRCE', 0, 0], ['FROST:TRIPTYCHIAL', -45, 45]]) {
  const T = get(code), g = getTransform('EPSG:4326', T), e = T.getExtent(), W = e[2] - e[0], period = T.canWrapX() ? W : 0, d = .05
  let a = 90, b = -90
  for (let lat = -89.5; lat <= 89.5; lat += d) for (let lon = -180; lon < 180 - 1.5 * d; lon += d) {
    const p = g([lon, lat])
    for (const q of [g([lon + d, lat]), g([lon, lat + d])]) {
      let dx = q[0] - p[0]
      if (period) dx -= period * Math.round(dx / period)
      if (Math.hypot(dx, q[1] - p[1]) > .02 * W) a = Math.min(a, lat), b = Math.max(b, lat + d)
    }
  }
  check(a >= lo - d && b <= hi + d, `5. ${code}: tears at latitudes ${a.toFixed(2)}..${b.toFixed(2)} (bound: ${lo}..${hi}, one 0.05° cell of slack)`)
}
if (failures) process.exit(1)
