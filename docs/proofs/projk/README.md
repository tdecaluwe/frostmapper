# Provable K for DistortionField: the method and its proof

> **Historical code, current mathematics.** The code described here, `geo/distortion_smoothness.js`
> (5th-derivative K for the deleted `BezierSurface`) and its test, was deleted with it (commit
> `5b41fa1`). Its successor is the K model `geo/distortion_bounds.js`, which bounds the 4th
> partials the spline needs ([distortion spline](../../distortion-spline.md)) on the same
> foundations: the closed forms of section 1, the planes' inverses of section 2 and the analytic
> expressions of section 3 (`identities.mjs` still checks those). Sections 4 to 8 are as of that
> commit.

`docs/bezier-surface.md` 3.13 and 8 refer here. The code is `geo/distortion_smoothness.js`. It is
wired in through `new DistortionField(target, source, {smoothness: true})`. The unit test is
`tests/geo/distortion_smoothness_node.mjs`. `identities.mjs` checks the two analytic identities
the Peirce planes rest on (section 3). Run it from the repository root:

    node --experimental-loader ./tests/node-real-ol-loader.mjs docs/proofs/projk/identities.mjs

**The claim.** For a box B of the field's plane, `field.smoothness(B)` returns K with
|∂⁵f/∂xᵃ∂yᵇ| ≤ K on B ∩ extent for every a + b = 5, or null. Here f is the field's *exact*
value: ½·log2 of the ratio of the two area elements at the geographic point (DistortionField's
comment). The value `at()` returns is f plus an evaluation error: the 2.5e-6 stencil's
truncation, PROJ's polynomial approximation of Peirce's elliptic integral, and the edge
extrapolation. That error is measured at about 3e-7 typical and 2e-6 at the 99th percentile,
away from singular points. It is the builder's A1 (roughness/noise) and is not bounded here
(section 7).

## 1. The field in closed form

Write ℓ_P = ½·log of projection P's area element per (λ, φ) on the sphere or ellipsoid, and
s = sin φ (geodetic). In target coordinates the field is ℓ_S − ℓ_T at the point's geographic
position; in source coordinates it is the same with the opposite sign. The sign does not change
K. Every supported projection has ℓ in one of two forms.

**Latitude-only** (the area element depends on φ alone):

    ℓ·ln2 = c·¼·log(1 − s²) + Σ_i w_i·log p_i(s)   (+ const)

| Projection | c | Σ w·log p(s) | why |
|---|---|---|---|
| 3857 (spherical Mercator of geodetic latitudes) | −1 | — | dA = a²·sec φ dλdφ |
| 4326 (degrees) | 0 | — | dA = dλdφ |
| ground (WGS84), 3035 (LAEA, GRS80) | 1 | −log(1 − e²s²) | the ellipsoid's area element a²(1 − e²)cos φ/(1 − e²s²)² per dλdφ, and LAEA is equal-area |
| 3031 (polar stereographic, lat_ts −71°, WGS84) | 1 | −½·log(1 − e²s²) + (e/2)·log(1 − es) − (e/2)·log(1 + es) − log(1 − s) | conformal: dA = k²·(ellipsoid's), with k ∝ t/(m) and t = tan(π/4 + φ/2)·((1 − es)/(1 + es))^(e/2) for the south pole |

So the difference of two latitude projections is Σ w·log p(s), with the two c terms joined
exactly as ((c_S − c_T)/4)·[log(1 − s) + log(1 + s)] (an interval weight that straddles zero
would leave a spurious log(1 + s) term, which is singular at the opposite pole).

**Conformal on the sphere** (PEIRCE, Peirce quincuncial horizontal, lon_0 25°; and Triptychial,
the same with the pole rotated to (−45°, 45°) and scrolled). Let ζ = tan(π/4 − φ/2)·e^{iλ} (the
stereographic coordinate) and η = M(ζ) = (αζ + β)/(γζ + δ), a unimodular Möbius rotation
(αδ − βγ = 1). For PEIRCE, α = e^{−i·12.5°}, δ = e^{i·12.5°} and β = γ = 0. For Triptychial,
α = h·c, β = h·s, γ = −s/h and δ = c/h, with h = e^{i·22.5°}, c = cos 67.5° and s = sin 67.5°.
The Peirce plane point u (in units of a) satisfies

    η(u) = e^{−iπ/4}·cn(K + (1 − i)(u + K)/2, 1/√2),   K = K(1/√2) = 1.85407 46773 01371 9…   (1)

over the whole plane, by analytic continuation. PEIRCE has u = w/a. Triptychial has u = −w/a + K
(its affine flip and quarter scroll). (1) is checked against the PROJ port's inverse in
`identities.mjs` (to the port's own approximation error).

## 2. The planes' inverses

| Plane | inverse to s or η | variable |
|---|---|---|
| 3857 | s = tanh(y/a) | t = y/a (an interval: the field depends on y only) |
| 4326 | s = sin(y·π/180) | t = φ |
| 3035 (LAEA) | Q = q_p·sin β, with sin β = sin β₁(1 − ρ²/2) + υ·cos β₁·√(1 − ρ²/4) in the scaled (x, y); s solves ds/dQ = (1 − e²s²)²/(2(1 − e²)) | t = Q, a jet in (x, y) |
| 3031 | v = (x² + y²)·(t_c/(a·m_c))²; s solves ds/dv = (1 − s)²(1 − e²s²)/(2(1 − e²)·E(s)²), E² = ((1 − es)/(1 + es))^e | t = v, a jet in (x, y) |
| PEIRCE, Triptychial | (1), with cn = c₀·θ₂(z)/θ₄(z), z = πv/(2K), c₀ = θ₄(0)/θ₂(0), theta functions of nome e^{−π} | z, affine in w |

The ODEs are the derivatives of the forward maps' closed forms: Q(s) = q(s)·(…) for LAEA, with
q(s) = (1 − e²)(s/(1 − e²s²) + atanh(es)/e) and dq/ds = 2(1 − e²)/(1 − e²s²)². For 3031,
v(s) = (1 + s)/(1 − s)·E(s)². The value s₀ at the cell is enclosed by `invert()`: a float
bisection, then an interval evaluation of the closed form q(s) (or v(s)) at s_lo and s_hi that
proves q(s_lo) ≤ Q_lo and q(s_hi) ≥ Q_hi (q is increasing). If the proof fails the bracket
widens, ending at [−1, 1].

## 3. The fields as analytic expressions

**Latitude against latitude.** f·ln2 = h(t(x, y)), with h(t) = Σ w·log p(s(t)). The pair
a·log(1 − s) + b·log(1 + s) is taken in closed form where the plane has one. Separately, its two
logs have large 5th derivatives that cancel near the poles (the first version overestimated by up
to 2785×):

- 3857: = −(a + b)·log cosh(y/a) + (b − a)·y/a. The jet is ∫tanh: `integrate(s)`.
- 4326: = (a + b)·log cos φ + (b − a)·atanh(sin φ). The jets are ∫(s/c) and ∫(1/c).

**A Mercator plane against a Peirce projection** (Triptychial source, 3857>PEIRCE@source). Here
ζ = e^{iz/a} with z = x + iy, so ζ is holomorphic in z. With α − γη = 1/(γζ + δ) and
δη − β = ζ/(γζ + δ), and P(ζ) = (αζ + β)⁴ + (γζ + δ)⁴ = c·Π_k(ζ − r_k), the roots are
r_k = M⁻¹(e^{iπ(2k+1)/4}), Peirce's four singular points. Then

    f·ln2 = ±[log|ζ| − ½·log|P(ζ)|] + const = ∓Re G + linear,   G(z) = ½·Σ_k log(e^{iz/a} − r_k).

With q_k = e^{iz/a}/r_k, z ↦ log(e^{iz/a} − r_k) is log(−r_k) + log(1 − q_k), and
(d/dz) = (i/a)·q·(d/dq). Then (q·d/dq)⁵ log(1 − q) = −Σ n⁴qⁿ = −q·A₄(q)/(1 − q)⁵, with the
Eulerian polynomial A₄(q) = 1 + 11q + 11q² + q³ (for |q| < 1, then everywhere q ≠ 1 by
continuation). So

    |G⁽⁵⁾(z)| = ½·a⁻⁵·Σ_k |q_k·A₄(q_k)| / |1 − q_k|⁵.

For holomorphic G, ∂ₓ = d/dz and ∂_y = i·d/dz, so ∂ᵃ_x∂ᵇ_y Re G = Re(iᵇG⁽⁵⁾) and every 5th
partial is ≤ |G⁽⁵⁾|. On a box, |q_k| ranges over [ρ₀, ρ₁] = e^{−[y₁, y₀]/a}/[|r|₁, |r|₀] and
arg q_k = x/a − arg r_k over an interval. |q·A₄(q)| ≤ ρ₁(1 + 11ρ₁ + 11ρ₁² + ρ₁³). The least
|1 − ρe^{iθ}| over the polar sector is found exactly (`nearest()`): it is |sin θ| at the arg
endpoint nearest 0 when cos θ is within [ρ₀, ρ₁], else the nearer corner. A sector through
q = 1 (a singular point) gives null. The r_k are enclosed in interval arithmetic. Their args are
taken from the rectangle's corners, which are 1e-15 wide and off the branch cut.

**A Peirce plane against a latitude projection L** (Triptychial target, PEIRCE>3857,
PEIRCE>ground). From the area elements: the sphere's (λ, φ) → ζ has area |ζ|²·sec φ. Then
|dη/dζ| = 1/|γζ + δ|², and the plane's w → η has |dη/dw| = |η'(u)|/a. That gives
ℓ_P·ln2 = ½log|ζ| + ½log(1 + |ζ|²) + 2log|α − γη| − log|η'| + const. Write ζ = N/D with

    N = δ̃θ₂ − βθ₄,  D = αθ₄ − γ̃θ₂,  δ̃ = δ·e^{−iπ/4}·c₀,  γ̃ = γ·e^{−iπ/4}·c₀,

so α − γη = D/θ₄. Since 1 + η⁴ = 1 − cn⁴ = 2·sn²·dn² for k² = ½, η' ∝ sn·dn, sn ∝ θ₁/θ₄ and
dn ∝ θ₃/θ₄ (checked in `identities.mjs`), log|η'| = log|θ₁θ₃| − 2log|θ₄| + const. With
1 − s² = 4|ζ|²/(1 + |ζ|²)² and s = (1 − |ζ|²)/(1 + |ζ|²), collecting terms gives

    f·ln2 = ±[(c − 1)/2·Re log(ND) + Re log(θ₁θ₃) − (c + 1)/2·log Σ + R(s)] + const,
    Σ = |N|² + |D|²,  s = (|D|² − |N|²)/Σ,                                            (2)

where R(s) is L's Σ w·log p(s). The first two terms are harmonic. The rest is real-analytic
wherever N, D ≠ 0 and the logs' arguments stay away from 0.

**Lattice reduction.** θ_j(z + π) = ±θ_j(z), and θ_j(z + πτ) = ±q⁻¹e^{−2iz}θ_j(z) (τ = i). The
signs are: θ₂ (−1)^m and θ₄ (−1)^n under z + mπ + nπτ. So for m + n even, N and D gain the same
factor e^{linear}·const, and so do θ₁ and θ₃. That changes no ζ = N/D, no s, log Σ only by a
real-linear function, and no 5th derivative of a log. Each cell shifts z by such (m, n) so that
|Im z| ≤ π/2. Without this the series' terms grow like cosh(m·Im z), and the trip:target K was up
to 1.3e6× the survey's.

## 4. Taylor-mode interval arithmetic (the bound itself)

**Intervals.** [lo, hi] with outward rounding after every operation. Correctly rounded
operations (+ − × ÷ √) widen by one ulp. `Math.exp/log/sin/cos/tanh/sinh/cosh/atan2/hypot` widen
by 4 ulps (assumption L below). sin and cos over an interval include ±1 where the interval
contains an extremum, found with a margin that can only add one too many.

**Jets.** A jet holds the Taylor coefficients of degree 0 to 5 of a function at a point p,
grouped by homogeneous degree (in one variable, or in x and y). Each coefficient is an
*interval that contains the true coefficient at every p in the cell*. The input jets are the
variables: for x, the constant term is the cell's x-interval and the degree-1 term is exact (1).
Every operation (+, ×, ÷, log, exp, √, tanh, sin/cos, a polynomial, the ODE solve) computes the
result's coefficients by its standard recurrence: for example, (log u)_k = (u_k − (1/k)Σ_{j<k}
j·L_j·u_{k−j})/u₀. That recurrence is an identity among the exact coefficients at each p, and
interval evaluation is inclusion-monotone. So by induction every computed interval contains the
exact coefficient at every p of the cell (Moore's fundamental theorem of interval arithmetic,
applied coefficient-wise). Division and log fail (null) when the divisor's or argument's
constant interval contains 0. The two-variable recurrences hold because each is the univariate
one along every direction, so it holds for the homogeneous parts as polynomials in the
direction.

- **ODE.** s′ = G(s)·v′ along any direction: s_k = (1/k)·Σ_j j·v_j·g_{k−j}, with g = G(s)'s
  jet, which depends on s_0…s_{k−1} only.
- **Composition.** For the implicit planes f = h(t(x, y)): h's univariate jet is taken at the
  interval T₀ ⊇ t(cell), then substituted, Σ_k h_k·[dᵏ]₅ with d = t − t₀. Only the degree-5
  part is kept (d², d³ in full, [d⁴]₅ = [d²·d²]₅, [d⁵]₅ = [d²·d³]₅).
- **Theta series.** θ_j(Z + t) = Σ_n c_n·trig(m_n(Z + t)). The k-th coefficient is
  c_n·m_nᵏ·trig⁽ᵏ⁾(m_n Z)/k!, a rotation of (sin, cos). The first 7 terms are taken in interval
  arithmetic, with Z the cell's complex rectangle. The tail n ≥ 7 adds ±Σ 2e^{−πp_n + m_n·B}·m_n⁵
  to every coefficient (|c_n| = 2e^{−πp_n}, |trig(mz)| ≤ cosh(m·|Im z|) ≤ e^{mB}, m^k/k! ≤ m⁵),
  summed until it stops changing and then doubled. It fails if the sum does not converge.
  K(1/√2) is the enclosure [1.8540746773013717, 1.8540746773013721]. c₀ and the other constants
  are evaluated in interval arithmetic.
- **The harmonic part** of (2): complex jets in z of Re log(θ₁θ₃) and (c − 1)/2·Re log(ND).
  Every 5th partial is ≤ 120·|G₅|·κ⁵, with G₅ the degree-5 coefficient and κ = |dz/dw| =
  (π/2K)/(√2·a).
- **The non-harmonic part:** N and D's complex jets are rotated to the plane's direction
  (t = x + iy). Their real and imaginary parts are real jets in (x, y). Σ, s, R(s) and log Σ are
  computed as real jets.

**From a jet to K.** ∂ᵃ_x∂ᵇ_y f(p) = a!·b!·c_ab(p), so K = max over a + b = 5 of
a!b!·|C_ab|, divided by ln2 and by the scale⁵ of the variables (a⁵ for t = y/a, (180/π)⁵ for
degrees, κ⁻⁵ for z).

**The domain.** A cell fails (null) when a log's argument or a divisor may vanish: a singular
point (Peirce's four, the poles of 3857 or 4326, the 3031 north pole, the LAEA antipode), or a
series tail that does not converge. In target coordinates whose source is 3857, the field exists
only for |ψ| ≤ π (|s| ≤ tanh π, |ζ| within [e^{−π}, e^{π}]). A cell outside that is null too.

**Where `at()` is ill-conditioned.** In source coordinates, `at()` maps its stencil through the
target. Near the target's singular point the field itself is smooth (3035>3857@source is a
function of latitude alone), but the stencil is not. Measured, by angular distance r from the
point, after the constant offset (the largest of 100 directions; before → after the
fourth-order refinement of `docs/proofs/stencil/` 3):

| r | 0.25° | 1° | 2° | 2.92° | 4° | 6° | 8° |
|---|---|---|---|---|---|---|---|
| 3035's antipode (−170°, −52°), in 3857, before | 0.52 | 1.5e-3 | 9.1e-5 | 2.0e-5 | 5.7e-6 | 1.1e-6 | 3.5e-7 |
| after | 3.8e-4 | 5.2e-6 | 7.1e-7 | 2.4e-7 | 1.1e-7 | 2.8e-8 | 1.3e-8 |

| r | 0.05° | 0.1° | 0.125° | 0.25° | 0.5° | 1° | 2° |
|---|---|---|---|---|---|---|---|
| 3031's north pole, in 4326, before | 2.3e-4 | 5.8e-5 | 3.7e-5 | 9.3e-6 | 2.3e-6 | 5.8e-7 | 1.5e-7 |
| after | 2.3e-4 | 1.9e-8 | 7.8e-9 | 5.1e-10 | 4.1e-11 | 2.4e-11 | 1.0e-11 |

That is not noise the builder can see: it is smooth on the scale of a leaf, so A1's σ does not
catch it, and K (of the exact field) does not bound it. So `bound()` is null on any box that
meets a cap about the point (a lat/lon box holding the cap, in the plane's coordinates, wrapped
where periodic). The cap's radius is derived from the stencil's error model
(`docs/proofs/stencil/` 4): the least δ beyond which the model of `at()`'s error (fourth-order
truncation K4·cond·(h/δ)⁴ plus the projection's rounding, and unbounded within the stencil's
bend limit) stays within STENCIL_ACCURACY/CAP_MARGIN = 5e-7. At the default step that is 2.92°
about the antipode (8° before the refinement, hand-set) and 0.125° about the north pole (1°
before). `field.smoothnessCap` reports it. Outside, `at()` is within 1e-6 of the field. The
north pole lies outside 3857's extent, where the cap vanishes, so 3031>3857@source is
unchanged.

## 5. Cells: covering a box

`bound(box)` covers box ∩ extent (x wrapped where periodic) with dyadic cells and returns their
largest K, or null if any cell is null. Each cell is bounded once and cached. It is padded by
1e-9 of its side, which covers the float rounding of the box-to-index map. Let 2^−c be the box's
size (its larger side, as a fraction of the extent; y only for the 3857 and 4326 planes, which
depend on y alone). The cells are at level c + 2 while c < 6 (cells box/4 to box/8), else at
level c. A cell coarser than level 5 (2-D) or 8 (1-D) is also bounded through its children:
K(cell) = min(own, max over children). Both are valid bounds, and interval jets over a wide cell
overestimate. Without it, the depth-4 remainder boxes on 3035>3857 read K·L⁵ of 4e4 against
0.2 with it, and the build took 6.2× HEAD's evaluations (2.7× with it).

## 6. Coverage

| Plane (coordinate) | against | model | cases in the 70 |
|---|---|---|---|
| 3857 | latitude-only (ground, 3035, 3031, 4326) | 1-D jets in y | 3857>ground, 3035>3857@source, 3031>3857@source |
| 4326 | latitude-only | 1-D jets in φ | 3031>4326@source |
| 3035, 3031 | latitude-only (target: source 3857 or ground) | ODE jets composed | 3035>3857, 3857>3035@source, 3031>ground |
| 3857 | PEIRCE, Triptychial | closed form (Eulerian) | trip:source, 3857>PEIRCE@source |
| PEIRCE, Triptychial | latitude-only (target: source 3857 or ground) | theta jets | trip:target, PEIRCE>3857, PEIRCE>ground |

**Null (documented, never wrong):**

- Any projection whose PROJ definition is not one of these exact strings.
- Two Peirce-type projections against each other, and pairs with any other projection.
- Target coordinates whose source is a planar projection other than 3857 (its domain's edge in
  the plane is not modelled), e.g. 3031>3035.
- Cells at singular points, as above.

The 12 projection cases of the suite are all covered.

## 7. Assumptions and what is not bounded

- **L (library accuracy).** `Math`'s elementary functions are within 4 ulps of the true value.
  V8's are within 1 (its fdlibm port); ECMAScript itself does not promise it.
- **A1 (evaluation error).** `at()` = f + n, with n the stencil's truncation (refined to fourth
  order where its second-order bound exceeds 1e-8, `docs/proofs/stencil/` 3), the PROJ port's
  polynomial approximation of the elliptic integral in Peirce (about 1e-6), and the edge
  extrapolation. K does not bound n's derivatives. Near the target's singular point in source
  coordinates, n is smooth and large (up to 4e-4 at 0.25° from the antipode, 0.52 before the
  refinement), and K is null there (4). The
  builder treats n as noise (A1, A3), as it does without K. Measured against the closed forms:
  p50 ≤ 3.5e-7, p99 ≤ 2e-6, after a constant offset (`tests/geo/distortion_smoothness_node.mjs`
  asserts p95 < 2e-5).
- The constants are those of the definitions: WGS84 and GRS80 flattenings, lat_ts −71°,
  LAEA's centre (52°, 10°) and false origin, Peirce's lon_0 25°, and Triptychial's ob_tran pole.

## 8. Validation (measured)

- **Soundness spot-check** (the unit test, and a 60-box run per case): on random boxes of
  10^[−2.7, −0.3] of the extent, every 5th difference quotient |Δᵃ_xΔᵇ_y f|/h⁵ (h = side/6 to
  side/16, 6 points, all a + b = 5) of an independent float formula of f is ≤ K. The largest
  ratio per case: 0.85 to 0.93 on the 1-D planes (3857, 4326), where K is near sharp; 0.23 to
  0.72 on the implicit planes (3035, 3031); 0.58 for the Mercator–Peirce closed form; 0.16 to
  0.31 on the theta planes. A sampled ratio is a lower estimate of K's true tightness, since
  the samples miss the box's worst point.
- **`at()` where K is known.** The unit test samples 600 boxes about each of the two
  ill-conditioned points (4): K is null within the cap and `at()` within 1e-6 of the field
  wherever K is non-null; the test reads the caps from `field.smoothnessCap`. In the K-mode
  build of 3035>3857@source, 1 of 1,099 samples is off by more than 1e-6 (2.7e-6, 0.8° from the
  antipode, inside the cap); none lies in a box with a non-null K. Before the fourth-order
  refinement (`docs/proofs/stencil/`), 39 of 1,190 were (up to 1.7e-3), and before the caps one
  of them lay in 69 such boxes. 3031>4326@source has none either way.
- **The refinement** (`docs/proofs/stencil/`, against 9bdd2a7, whose provable-K evaluations are
  the "k-clip" column of the builds table below). In provable-K mode, over, lost, max and the certified area are unchanged in all
  12 cases. Evaluations go from 1,786,272 to 1,786,181: 3035>3857@source drops from 1,190 to
  1,099, and the rest are equal. Seven digests change, with identical stats.
- **Against the survey** (`smooth/proj_k.mjs`: 5th differences on 64 × 64 tiles × 4 safety), tile
  by tile, K/survey:

  | Case | geomean | p50 | p90 | tiles K only (survey null) |
  |---|---|---|---|---|
  | trip:source | 0.46 | 0.44 | 0.83 | 259 |
  | trip:target | 4.22 | 3.44 | 37.2 | 364 |
  | 3035>3857 | 0.08 | 0.06 | 0.64 | 252 |
  | 3031>ground | 0.02 | 0.02 | 0.04 | 375 |
  | 3857>3035@source | 0.03 | 0.02 | 0.46 | 252 |
  | 3031>3857@source | 0.07 | 0.20 | 0.32 | 128 |
  | 3857>ground | 0.28 | 0.27 | 0.33 | 128 |
  | 3035>3857@source | 0.24 | 0.27 | 0.33 | 966 |
  | PEIRCE>ground | 2.37 | 2.24 | 11.9 | 372 |
  | PEIRCE>3857 | 2.40 | 2.47 | 8.76 | 442 |
  | 3857>PEIRCE@source | 2.35 | 2.41 | 8.87 | 439 |
  | 3031>4326@source | 0.29 | 0.28 | 0.33 | 128 |

  Below 1, the survey's factor of 4 and its coarse spacings make it the larger. Above 1 (the
  theta planes), the theta jets' wrapping costs a factor of about 2 to 4. The largest ratios
  (up to 6e3, and 1.4e6 on trip:target) are on tiles next to a singular point. There the survey
  reads its floor (its spacings straddle the point) and K is the true, steep value. K is finite
  on 128 to 966 tiles per case where the survey is null. On 6 tiles of trip:target and none
  elsewhere, the survey has a value and K is null (cells touching a singular point).
- **Cost.** Per cell, after warm-up, on a machine shared with other runs: the Mercator–Peirce
  closed form 12 µs; the 1-D planes 26 to 50 µs; 3031 30 to 40 µs; 3035 65 to 95 µs; the theta
  planes 40 to 120 µs. Within a build the cost is several times that (a cold JIT, GC with the
  builder's heap).
- **Builds** (the 70-case digest suite, τ = .003, 20,000 seeded points; HEAD = 426cb5d (the
  fold fix) without the flag; K mode = with `{smoothness: true}`; the survey K run at this commit
  for comparison; the stress cases take their formula K in K mode). K's cost is its own timer
  (`field.smoothnessStats`), inside the build's time. Times are from 2 builds at a time on a
  shared 4-core machine.

  | Case | HEAD | survey K | provable K | ratio | certified area | K cells | K ms / build ms | provable K, k-clip | certified leaves, k-clip |
  |---|---|---|---|---|---|---|---|---|---|
  | trip:source | 54,963 | 54,945 | 54,844 | 1.00 | 0 | 5,054 | 104 / 2,700 | 55,215 | 14 / 2,905 |
  | trip:target | 48,015 | 47,990 | 47,922 | 1.00 | 0 | 5,739 | 792 / 3,825 | 47,922 | 77 / 2,191 |
  | 3035>3857 | 2,337 | 2,337 | 6,222 | 2.66 | 1.00 | 3,856 | 501 / 1,244 | 6,222 | 688 / 688 |
  | 3031>ground | 2,313 | 2,313 | 681 | 0.29 | 1.00 | 1,360 | 335 / 525 | 681 | 64 / 64 |
  | 3857>3035@source | 2,337 | 2,337 | 6,222 | 2.66 | 1.00 | 3,856 | 540 / 1,416 | 6,222 | 688 / 688 |
  | 3031>3857@source | 1,480 | 1,480 | 1,480 | 1.00 | 0.44 | 508 | 70 / 357 | 1,480 | 112 / 256 |
  | 3857>ground | 3,488 | 5,216 | 2,208 | 0.63 | 1.00 | 508 | 63 / 468 | 2,208 | 256 / 256 |
  | 3035>3857@source | 1,363 | 1,366 | 1,190 | 0.87 | 0.09 | 508 | 53 / 400 | 1,190 | 23 / 259 |
  | PEIRCE>ground | 32,481 | 32,491 | 32,496 | 1.00 | 0 | 3,693 | 878 / 2,593 | 32,496 | 0 / 1,672 |
  | PEIRCE>3857 | 55,449 | 54,570 | 54,494 | 0.98 | 0 | 5,668 | 710 / 3,653 | 54,494 | 141 / 2,407 |
  | 3857>PEIRCE@source | 52,309 | 52,355 | 57,975 | 1.11 | 0.003 | 6,271 | 696 / 3,498 | 58,012 | 594 / 3,394 |
  | 3031>4326@source | 1,519,945 | 1,520,186 | 1,519,965 | 1.00 | 0 | 482 | 563 / 34,871 | 1,520,130 | 0 / 98,443 |

  The last two columns are after the clipped-leaf certificate and the retaken SARD_DELTA (branch
  k-clip; bezier-surface 3.13 and 7.13). Certified leaves = `stats.certified` over all accepted
  leaves. The certified area is unchanged in every case. Evaluations change in 3 cases:
  trip:source (1.007×), and 3857>PEIRCE@source and 3031>4326@source (within 0.1 %). The total is
  1,786,272, geomean 1.0195× against HEAD (1.0189× before). Over stays 0 and lost is unchanged.
  Few clipped leaves are certified: trip:source certifies 15 clipped decisions (55 exact cuts).
  In trip:target and PEIRCE>3857 the curve leaves stay unknown (199 and 340), because the
  provable K is null past the 3857 edge (|ψ| > π). The other cases have no clipped leaves.

  Over (points > τ): 0 in every projection case, in every mode. Over the 70 cases there are no
  new overs. The 58 stress cases are identical at 49ee9a7 and 426cb5d, so their K-mode run is
  the 49ee9a7 one: HEAD's 4 cases with overs (tiny ×3, spike .001) become 1 (spike .001,
  2 → 2), as in 7.10. The 12 projection cases go from 1.776M to 1.786M evaluations (geomean
  1.019×). The survey K run gives 1.033× and 1.778M. Lost points (the field defined, the
  surface null) and the recovered contours' errors are unchanged in every case. The only
  exception is 3857>PEIRCE@source, whose worst path is .00530 against .00529.
  - Before the fold fix (against 49ee9a7), 3857>PEIRCE@source went from 347,757 to 130,535
    (0.38×). Most of that gain was the stencils reading across PEIRCE's fold, which 426cb5d
    fixes for every build. On the fixed field, K costs it 1.11×: its leaves near the folded
    corners take the provable stencil choice.
  - The certified area is the fraction of accepted leaf area whose last decision ran in
    certified mode (K known on its support, no chord).
- **K per partial on the 1-D planes** (bezier-surface 3.13, 7.15). On the 3857 and 4326 planes
  the field varies in y alone, so `field.smoothness` returns `[0, 0, 0, 0, 0, K]`
  (`DistortionSmoothness.partials()`), and the builder splits in y only, certified at run time.
  The unit test checks every partial on random boxes; the x partials' difference quotients stay
  within rounding of 0. Against 565d257: 3857>ground goes 2,208 → 1,396 evaluations and
  3031>3857@source 1,480 → 760, with every leaf certified and 0 over. 3035>3857@source (1,099)
  and 3031>4326@source (1,520,130) are unchanged, because K is null on nearly all of their
  leaves. The other 2-D models' jets hold every c_ab too, but those fields vary in both axes,
  so six numbers would buy little there. The Mercator–Peirce form is harmonic, with every
  partial the same.
