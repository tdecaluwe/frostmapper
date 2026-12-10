# Supplied boundary curves: proofs and assumptions

> **Current code.** The curves and their bend bounds are still `DistortionField.boundary()`,
> `#edgeCurves()` and `#bends()` (`geo/distortion_field.js`; sections 3, 9 and 10). The spline
> turns them into its domain polygon in `Domain.fromCurves` (`spline/domain.js`: chords within
> `allow` by the Peano sagitta of section 2). Sections 4 to 7 describe how the deleted
> `BezierSurface` builder used the curves (commit `5b41fa1`), not the spline.

`docs/bezier-surface.md` 3.14 and 5.10 refer here. The code was in `core/boundary_curves.js`,
`SurfaceBuilder.#supplyCurves()` and `#extensions()`, `EdgeCutter.#curveCut()`,
`BezierSurface.#insideCurve()` and `DistortionField.#edgeCurves()` and `#bends()`. Three scripts
check the numerical claims for the projection pairs that get a bound. Run them from the
repository root:

    node --experimental-loader ./tests/node-real-ol-loader.mjs docs/proofs/curves/koebe.mjs
    node --experimental-loader ./tests/node-real-ol-loader.mjs docs/proofs/curves/tears.mjs
    node --experimental-loader ./tests/node-real-ol-loader.mjs docs/proofs/curves/bends.mjs

`koebe.mjs` covers the conformal pairs (section 3), `tears.mjs` the tears they rely on
(section 3.1) and `bends.mjs` the other pairs (section 10).

Notation: p(t) is a supplied curve in plane coordinates. G is the affine map from the plane to the
grid, G(q) = D(q − e₀) with D = diag(N/W, N/H). The allowance a(x, y) is a quarter of a resolution
unit in every direction of the metric at the grid point (taken at an infinite value, i.e. the
finest), and at least one grid unit. A chord is the segment between two consecutive curve vertices.

## 1. No finite sample set certifies a sagitta (the fooling argument)

Let the builder evaluate p at any finite set of parameters t₁ < … < t_m and accept the chords
between them. Take any ε > 0 and a chord [t_i, t_{i+1}]. The curve q(t) = p(t) + ε·φ(t)·n, with
φ a smooth bump supported in (t_i, t_{i+1}) and φ = 1 at the midpoint, and n the chord's normal,
agrees with p at every evaluated parameter. So the builder sees the same values and accepts the
same chord. But q is at distance ≥ ε − |p − chord| from the chord at the midpoint, and ε is
arbitrary. Adaptive choices do not help: the argument applies to the parameters actually
evaluated, whatever rule chose them.

So a certificate needs something the samples cannot supply. The cheapest such input is an upper
bound on |p''| over a parameter interval: `bend(ta, tb, pa, pb)`. With it, the samples suffice
(section 2). Without it, the curve is sampled by a heuristic (midpoint deviation within the
allowance), and the curve and every leaf it crosses are counted as uncertified. This mirrors the
smoothness input K of 3.13: no evaluation-only method certifies 5th derivatives either (5.4).

## 2. The chord certificate (Peano)

**Lemma 1.** Let p ∈ C²([ta, tb]) with |p''(t)| ≤ M there, and L the linear interpolant of p at
ta, tb. Then |p(t) − L(t)| ≤ M(t − ta)(tb − t)/2 ≤ M(tb − ta)²/8.

*Proof.* Each component e = p_k − L_k vanishes at ta and tb and has e'' = p_k''. Then
e(t) = −∫ G(t, s) e''(s) ds, where the Green's function G ≥ 0 satisfies
∫ G(t, s) ds = (t − ta)(tb − t)/2. Applied to the vector function along any fixed unit direction
u (u·e vanishes at both ends, |u·e''| ≤ |p''| ≤ M), this gives |u·e(t)| ≤ M(t − ta)(tb − t)/2.
Take u = e(t)/|e(t)|. ∎

**In grid units.** G is affine, so (G∘p)'' = D p'', and |D v| ≤ max(N/W, N/H)·|v|. This is
`scale` in `supply()`. The grid sagitta bound is s = M·(tb − ta)²/8·scale. The chord is
**accepted** when s ≤ min(a(A), a(B)), with A and B its grid end points. It is also accepted when
the chord widened by s misses the build rectangle: then, by Lemma 1, the whole arc is outside the
rectangle and nothing there is queried.

**Consequence (the band).** Every point of an accepted arc is within s of its chord, and every
point of the chord is within s of the arc: the chord's point at the same t is L(t), within s of
p(t). The polyline and the curve are therefore within Hausdorff distance `band` = max s ≤
allowance of each other. `stats.curves.band` reports that maximum in grid units.

**The march.** The march starts with a step of 1/64 of the range. After an accepted chord, the
step grows by min(2, 0.9·√(allow/s)). A refused chord shrinks the step to between 1/8 and 1/2 of
itself, by the same ratio. A chord never spans one of the curve's `breaks` (its corners): it ends
there, so `bend` is only asked about an interval on which the curve is C². Lemma 1 is quadratic in the step, so 0.9·√(allow/s) aims at 81 % of
the allowance, and vertices end up near the largest certified spacing. These step choices do
not affect soundness: every vertex is a curve evaluation (there is no bisection or projection),
and every accepted chord carries its own bound.

**A null point voids the certificate.** A finite bound on [ta, tb] implies the curve is defined
there. If `at(t)` returns null where the bound says it cannot, the inputs contradict each other.
The march then gives up on the curve, which falls back to the heuristic and counts as
uncertified. The march also gives up if the step falls below 1e−12 of the range.

## 3. A sound bend bound for DistortionField (target mode): Koebe

In target mode the domain is the forward image of the source extent. Its boundary is the image of
the extent's edges. For a wrapped source (the 3857 world), these are the two y edges, each a
closed curve: `#edgeCurves()`. Each edge is e(t) = z₀ + t·L·(±1), a straight line in the source
plane with |e'| = L (the extent width). So p = f∘e and p'' = f''(e)·L², where f = forward.

**f is analytic and univalent on a disk.** Two facts are needed:

- The source is the spherical Mercator (radius a = 6378137). It is a conformal map of the sphere
  minus the poles onto the strip, periodic in x with period 2πa.
- Peirce's quincuncial is conformal on the sphere except at four points on the equator. It maps
  each hemisphere univalently onto its sheet.

So f = target ∘ merc⁻¹ is analytic and univalent on any disk in the Mercator plane that (a) has
radius ≤ πa, so it never contains two points a period apart, and (b) does not meet the y-band
whose latitudes the target tears (cuts its sheets apart). A wrapped target (Triptychial) is a
cylinder: f maps into the plane modulo its period, and on a disk (simply connected) it lifts to
an analytic map into the plane, univalent because f is. The bound below uses the lift; the code
compares the images of a chord's ends across the seam (`#koebe()`), and section 3.1 shows that
the seam is not a tear.

- For PEIRCE the tears are three quarters of the equator (y = 0).
- For FROST:TRIPTYCHIAL (Peirce with its pole at 180° E, 45° S, scrolled by a quarter of the
  width, then turned by 180°) the tears are two opposite quarters of its oblique equator. They
  reach 45° N and 45° S, at two of its four singular points (section 3.1).

For an edge at y_e > 0 the radius is therefore R = min(πa, y_e − Y(φ_max)), with
Y(φ) = a·asinh(tan φ) and φ_max = 0 (PEIRCE) or 45° (TRIPTYCHIAL). For y_e < 0 it is
R = min(πa, Y(φ_min) − y_e), with φ_min = 0 or −45°. The disk may reach beyond the extent's edge,
toward the pole. The analytic map is defined there. OpenLayers clamps Mercator latitude beyond the
edge, so `koebe.mjs` checks conformality at points inside the extent, but the curves are evaluated
on the edge only.

**A correction.** Until this revision the bound took φ_min = −60° for Triptychial: a "scroll
cut", a half meridian through its pole reaching 60° S, measured by a 0.05° scan. That scan
compared images in the plane without unwrapping the period. The scroll's seam (x = ±2K) moves
points by a whole period, which looked like a tear; in the wrapped plane the map is continuous
and analytic across it (section 3.1, step 3). The old bound was sound but loose: the south
edge's disk was 1.82a instead of 2.26a in radius.

### 3.1 The tears, derived from the code

`src/map/projections/peirce-horizontal.js` (`horizontalForward`), `peirce.js` and `ob-tran.js`.
K = 1.854… is the half side of each square; X, Y the horizontal Peirce's output, ψ = λ − λ₀.

1. **The equator's images.** On the equator (sin φ = 0, cos φ = 1) the code's cos A = sin(ψ + 45°)
   and cos B = sin(ψ − 45°), and sin A = |cos B|, sin B = |cos A|. The product cos A·cos B =
   −cos(2ψ)/2.
   - If cos 2ψ ≤ 0 (45° ≤ |ψ| ≤ 135°), the product is ≥ 0, so complementM = 0 and m = ±π/2.
     The polynomial maps ±π/2 to ±K, so X = −2K (ψ < 0) or X = 0 (ψ > 0): the square's left
     and right sides.
   - Otherwise complementN = 0 and n = ±π/2, so Y = −K (|ψ| < 45°) or +K (|ψ| > 135°): its
     bottom and top.
   The four corners, ψ = ±45°, ±135°, are the singular points.
2. **The south sheet is the north one reflected.** φ enters (m, n) only through sin²φ and |sin φ|;
   for φ < 0 the code returns X = K − x instead of x − K. So forward(λ, −φ) = (−X, Y): the south
   square [0, 2K] × [−K, K] is the reflection of the north one [−2K, 0] × [−K, K] in X = 0.
3. **Which sides are glued.** A conformal map that takes an arc of the equator to a straight
   side continues across the arc by reflection (Schwarz): the point mirrored in the equator goes
   to the point mirrored in the side.
   - Side X = 0 (45° ≤ ψ ≤ 135°): the reflection in X = 0 is the south sheet itself (step 2).
     Continuous.
   - Side X = −2K (−135° ≤ ψ ≤ −45°): the reflection in X = −2K is the south sheet shifted by
     −4K. So the map is continuous there modulo 4K: in a plane wrapped with period 4K, but not in
     PEIRCE's unwrapped rectangle.
   - Sides Y = ±K (|ψ| ≤ 45°, |ψ| ≥ 135°): the reflection in Y = ±K is not the south sheet in
     any translate. These quarters are torn.
   So PEIRCE (not wrapped) tears three quarters of the equator, all at φ = 0. Triptychial is
   wrapped with period 4K. Its scroll (x → wrap(x − K)) and its turn ((x, y) → (−x, −y)) are
   isometries of that cylinder, so they tear nothing: its tears are the two quarters on Y = ±K.
4. **Where Triptychial's quarters are.** Its ob_tran inverse gives the geographic latitude of a
   rotated point (λ', φ'): sin φ = sin φ_p·sin φ' + cos φ_p·cos φ'·cos(λ' − λ_p), with
   φ_p = −45° and λ_p = 45°. On the oblique equator (φ' = 0), sin φ = cos 45°·cos(λ' − 45°).
   - The quarter |λ'| ≤ 45° has λ' − 45° in [−90°, 0], so φ runs from 0 to 45° N.
   - The quarter |λ'| ≥ 135° has λ' − 45° in [90°, 180°] (mod 360°), so φ runs from 0 to
     45° S.
   The extremes are at λ' = 45° and λ' = −135°: singular points (corners). In geographic
   coordinates the four singular points are (180°, 45° N), (0°, 45° S), (90° E, 0) and
   (90° W, 0).

So the tears lie between 45° S and 45° N, and both bounds are attained. `tears.mjs` checks each
step numerically (1: 3,600 longitudes; 2: 100,000 points; 3: continuity across the glued sides at
1e−6°, with the torn sides 0.39 K apart at least; 4: the latitude formula and the singular
points), and the 0.05° scan with the seam unwrapped finds tears from −45.00° to 45.00°
(PEIRCE: −0.00° to 0.05°).

**The code is not the analytic map.** Peirce's code takes F(φ | ½) from PROJ's polynomial. Its
value at π/2 is K(1 + 2.1e−8): each square is 0.25 m larger than the extent, and the map's
Cauchy–Riemann residual is 8e−7 (PEIRCE) to 1.9e−6 (Triptychial) near the edges. The bend bound
is a theorem about the analytic map. That the code follows it to well within an allowance (a
quarter resolution unit, at least one grid unit: 0.7 m on these planes) is an **assumption**,
measured by `koebe.mjs` (check 3).

**Koebe's bounds.** For g univalent on |z − z₀| < R and ρ = |z − z₀|/R < 1:

1. Growth: |g(z) − g(z₀)| ≥ |g'(z₀)|·R·ρ/(1 + ρ)², so
   |g'(z₀)| ≤ |g(z₁) − g(z₀)|·(1 + ρ₁)²/|z₁ − z₀|.
2. Distortion: |g'(z)| ≤ |g'(z₀)|·(1 + ρ)/(1 − ρ)³.
3. |g''(z)/g'(z)| ≤ (4 + 2ρ)/(R(1 − ρ²)). This follows from the sharp
   |(1 − |w|²)·h''/h'(w) − 2w̄| ≤ 4 for normalized univalent h on the unit disk, rescaled.

For a chord [ta, tb], take z₀ = e(ta) and z₁ = e(tb), with |z₁ − z₀| = L(tb − ta) and
ρ = L(tb − ta)/R. Every z on the source segment has |z − z₀| ≤ ρR. The bounds in 2 and 3
increase with ρ, so for all t in [ta, tb]:

    |p''(t)| ≤ L² · f₀ · (1 + ρ)/(1 − ρ)³ · (4 + 2ρ)/(R(1 − ρ²)),  f₀ = |pb − pa|(1 + ρ)²/(L(tb − ta)),

provided ρ < 1. Otherwise the bound is +∞ and the chord is refused, so the step shrinks. This
uses only the chord's end points pa and pb, which the march evaluates anyway, so the bound adds
no evaluations.

**What `koebe.mjs` checks** (numerically; the proof above is analytic):

1. The Cauchy–Riemann residual of f near both edges is below 1e−4 (measured: 8e−7 for PEIRCE,
   1.9e−6 for TRIPTYCHIAL), and the Jacobian determinant is positive there (orientation
   preserving).
2. The tears found by a 0.05° scan of neighbouring lon/lat points, compared across the wrapped
   plane's seam, lie within the latitudes of section 3.1 (PEIRCE: −0.00 to 0.05; TRIPTYCHIAL:
   −45.00 to 45.00).
3. Over 4,096 chords per curve, at the builder's steps and smaller, the curve's largest distance
   from the chord (2,047 interior points) never exceeds M·h²/8. Measured ratios: at most 0.785
   (PEIRCE) and 0.592 (TRIPTYCHIAL).

**Other pairs.** A non-wrapped source gets its perimeter as one curve, with `breaks` at its
corners. Section 10 lists which pairs have a boundary inside the target extent, gives bounds for
three of them, and says why the rest have none. A curve without a bound is used but uncertified
(`#bends()` returns null). Of the 70 measured cases, only trip:target and PEIRCE>3857 have curves
at all. Both are certified.

## 4. The side of the domain, and its constancy

The domain lies on one side of each curve piece along its whole length. For a supplied curve this
is part of the input: the curve **is** the boundary of {at ≠ null}, and `inside` says which side
(+1: left of increasing t). For DistortionField, forward is a local diffeomorphism with positive
Jacobian determinant on the edges (check 1 of `koebe.mjs`). The extent lies on one fixed side of
each edge, so its image lies on one fixed side of each image curve.

**The probes are a check, not a proof.** At 1/2, 1/4 and 3/4 of a piece's vertices, two points
at distance d = 4·a (four allowances) on either side of a chord's midpoint are evaluated. A
certified chord is within a of the curve, so both points are at least 3a from the curve and lie
on opposite sides of it. This assumes no other boundary is within 4a. The first conclusive pair
(one side defined, the other not) decides:

- It confirms a given `inside` or is ignored.
- It drops a piece whose given `inside` it contradicts (`rejected`).
- It finds the side when `inside` is not given. A piece with no conclusive pair and no given
  side is dropped.

A probe cannot prove that the curve is the boundary everywhere. That claim is the field's duty,
like continuity at the extent's edge (4.2 item 7).

## 5. Which side at a query: `#insideCurve()`

The query point g lies in leaf Q, and the leaf holds the parts of the polyline clipped to Q (the
precomputed clip, Float32 relative to the leaf corner). Let q be the nearest point of those parts
to g.

- The segment g–q lies in Q, because Q is convex. It meets no polyline part, or a nearer point
  would exist. So g and q's neighbourhood on the g side lie in the same region of Q minus the
  polyline.
- That region's side is read at q:
  - At q in a segment's interior, or at a cut end (where the segment leaves Q), it is the
    segment's own left/right.
  - At a polyline vertex, it is the wedge rule: inside iff left of both segments where the turn
    is convex (counter-clockwise), and left of either where it is reflex.
- A leaf with no part has no `curve` flag and is not tested.

This is exact for the polyline. The polyline is within `band` of the curve (section 2). So the
surface's domain differs from the true one only within `band` of the curve, plus Float32
rounding of the leaf-relative clip (below 2⁻²⁴ of the leaf side).

## 6. Coverage: every point at() keeps has a polynomial (the extension slabs)

A curve leaf keeps its mesh fan. The EdgeCutter cuts fan triangles where the polyline crosses
their sides, so a fan triangle T's pieces cover T only up to the chord between its two cuts. The
curve can bulge beyond that chord, within `band`, or more where it turns inside T.

**Claim.** The set K_T = {g ∈ T : `#insideCurve`(g)} is a union of polygons. Each vertex is one
of: a polyline vertex in T, a crossing of the polyline with T's sides, or a corner of T with
`#insideCurve` true. *Proof:* K_T is T intersected with the polyline's region, and both are
polygonal. ∎

Let s(g) be the signed distance beyond the chord, away from T's inside corner, and d the largest
s over the candidate vertices above. A linear function's maximum over a polygon is attained at a
vertex. So K_T ∩ {s > 0} ⊂ T ∩ {0 < s ≤ d}, the **slab**. `#extensions()` computes d from exactly
those candidates. The insideAt() rule for corners is the same as at()'s. The slab is covered by
the chord piece's polynomial, extrapolated (`ext` triangles). `clippedBound()` includes each slab
triangle in the chord piece's error estimate. A triangle with no pieces that the polyline enters
deeper than half a resolution unit fails the leaf (`curveCoverageFails`); one entered less deeply
leaves its part undefined, within the band.

## 7. Gradients at curve cuts (the h → 0 model)

A cut on a curve crossing stores the value and gradient at the crossing. HEAD's mesh cuts take
the gradient by the sampler's stencils at the leaf's step. On a curve cut, the stencil must fit on
the defined side, so `#curveCut()` tries quartic-exact one-sided stencils (`sampler.partial`) at
s = size/8, halving down to h. It stores the equivalent step 2s/Σ|w|, the step that the gradient
budget (4.2 item 6) charges. Where no stencil fits, it falls back to a forward difference,
counted as `curveCutsForward`. That is first order, as HEAD's boundary cuts are, and its budget
term is the same assumption. Measured: 0 forward cuts on trip:target and PEIRCE>3857.

## 8. Assumptions and inputs, listed

| Item | Status |
|---|---|
| Fooling: a sagitta needs an input | **Theorem** (section 1) |
| Chord bound M·h²/8 | **Theorem** (Lemma 1) |
| Grid map affine, scale = max(N/W, N/H) | **Theorem** (section 2) |
| DistortionField bend for PEIRCE and TRIPTYCHIAL from 3857 | **Theorem** for the analytic maps, given Koebe's theorems; the tears are **derived** from the code for both (section 3.1) and checked (`tears.mjs`) |
| The code follows the analytic Peirce map | **Assumption**: PROJ's polynomial for F(φ, k² = ½) is off by 2.1e−8 K at π/2 (0.25 m); Cauchy–Riemann residual ≤ 1.9e−6; `koebe.mjs` check 3 measures the bound against the code's curves (section 3.1) |
| DistortionField bend for 3857 → south polar stereographic, 3031 → 3857 and 3035 → 3857 | **Theorem** for the formulas proj4 implements (section 10); proj4's iterative inverse latitude (3031, tolerance 1e−10 rad: under 1 mm) is an **assumption**; `bends.mjs` checks the formulas against the code and the bounds against the curves |
| Pairs with a boundary but no bound | Listed with the reason (section 10.5): uncertified |
| Curve = the domain's boundary; `inside` correct | **Input** (field's duty); probes check three points per piece |
| Side constant along a piece | **Input**; for DistortionField it follows from det J > 0 (**checked** for the conformal pairs; the other bounded pairs are local diffeomorphisms on their edges, which stay off the poles) |
| No other boundary within 4 allowances of a probe | **Assumption** (probes only) |
| Allowance from the metric at the chord's end points | **Assumption** when the metric varies along a chord (exact for the plain metric) |
| at()'s side test exact for the polyline | **Theorem** (section 5); Float32 clip rounding < 2⁻²⁴ of the leaf side |
| Coverage of the kept region by pieces ∪ slabs | **Theorem** (section 6) |
| Slab and leaf values within τ | Same as HEAD's clipped leaves: clippedBound's estimate, **assumptions** K5 and A3 (4.2 items 2 and 4); curve leaves are not certified under the smoothness K (3.13) and fall back to that path |
| Curve-cut gradients | 4.2 item 6 (gradient budget); quartic-exact stencils where they fit, else first order and counted |
| Curves without a bound | **Heuristic**, reported (`uncertified`, `curveLeavesUncertified`) |

## 9. PEIRCE's inverse at its singular points (the corner slivers)

`DistortionField` in target mode locates a point by the inverse, then checks the round trip
(within one stencil step, 2.5e−6 of the extent: 118 m on PEIRCE). Near Peirce's singular points
the inverse failed that check, so the field read null on slivers there. Sometimes the round trip
landed on the other sheet (4.7e7 m off).

**The cause.** `horizontalInverse` took the latitude as acos(cos φ), with cos φ the length of
(cos φ·sin λ, cos φ·cos λ). Near the equator cos φ = 1 − φ²/2 rounds to 1 below φ ≈ 1.5e−8 rad
(0.1 m on the sphere), and resolves φ only to about that much above it. At a singular point the
map behaves like a square root (an angle of 180° on the sphere opens to 90°), so a point r from
the singular point in the plane is about r²/(cK) from it on the sphere. Within a few kilometres
of the corner the latitude was then off by most of its value: round trips of 120 to 550 m
(measured). A latitude rounded to exactly 0 also lost its hemisphere: through Mercator, whose y
rounds to −7e−10 m at φ = 0, the forward map put it on the south sheet. The `onEdge` exception
only covers points within 1.2 m of the extent's edge.

**The fix: the latitude from sin φ.** With A ± B = sum, diff as in the forward map,
cos(sum) = −cos²m and cos(diff) = cos²n. Since cos φ·sin λ = (cos A + cos B)/√2 and
cos φ·cos λ = (cos A − cos B)/√2,

    cos²φ = cos²A + cos²B = 1 + cos(sum)·cos(diff) = 1 − cos²m·cos²n,

so |sin φ| = |cos m|·|cos n|, a product of two well-conditioned factors. The longitude, in half
angles (cos(sum/2) = sin m/√2, sin(diff/2) = sin n/√2), is

    λ = atan2(sin m·√(1 − sin²n/2), −sin n·√(1 − sin²m/2)),

free of the cancellation in cos A − cos B.

- Over 10⁶ random points the new inverse agrees with the old one to 8.6e−9 (chord on the unit
  sphere), where the old one was precise.
- The worst round trip falls from 5.5e−7 K to 6.9e−14 K.
- Within 1e−8 K (0.1 m) of a singular point the round trip is within half that distance: the
  limit set by φ's own rounding there.

**Result.** No point near PEIRCE's six singular points or Triptychial's four reads null any more,
down to grid spacings of 1 m (`tests/geo/distortion_field_node.mjs`). At the parent commit,
52,326 of 160,000 points of a 24 m grid within 2.4 km of Triptychial's corners did. The locate
tolerance is unchanged. The cost and the effect on the surfaces are in `docs/bezier-surface.md`
7.12.

## 10. Bend bounds for the other pairs

### 10.1 Which pairs have a boundary inside the target extent

The projections are those the app defines (3857, 4326, 3031, 3035, PEIRCE, Triptychial). In target
mode the supplied curves are the images of the source extent's edges. Sampling them (8,192 points
per curve) shows which lie inside the target extent:

| Pair (target > source) | Curve inside the target | Bound |
|---|---|---|
| PEIRCE > 3857, Triptychial > 3857 | both edges (around the poles) | Koebe (section 3) |
| 3031 > 3857 | the south edge: a circle around the pole | 10.2 |
| 3857 > 3031 | the square around the south pole (31.7° S to 47.0° S) | 10.3 |
| 3857 > 3035 | the Europe rectangle (27.2° N to 72.7° N) | 10.4 |
| Triptychial > 3031, PEIRCE > 3031, Triptychial > 3035, PEIRCE > 3035 | the square or the rectangle | none (10.5) |
| 3035 > 3857, 3031 > 3035, 3035 > 3031 | none inside | not needed |
| any > 4326 | none: each edge maps to a pole, a point | not needed |
| any > PEIRCE or Triptychial | none: their perimeter is a fold of the sphere, not the domain's edge, and the probes drop it | not needed |

The app builds contour atlases only from 3857 sources. So 3031 > 3857 is the one pair in use
beyond the two conformal ones.

### 10.2 Spherical Mercator to the south polar stereographic (3031 > 3857)

proj4's polar stereographic (lat_0 = −90°, x_0 = y_0 = 0) has x = ρ(φ)·sin(λ − λ₀),
y = ρ(φ)·cos(λ − λ₀), with ρ depending on φ only. An edge of the 3857 extent has constant
latitude, and λ = x/a runs linearly as t runs over [0, 1], at λ' = L/a. So p(t) = ρ_e·u(λ(t)),
u a unit vector, and

    |p''| = ρ_e·(L/a)²   exactly,

with ρ_e = |p(t)| for any t. The bound is max(|pa|, |pb|)·(L/a)²·(1 + 1e−9). `bends.mjs`: radii
are constant to 5e−16 along four parallels, and the bound is attained (second differences and
chord deviations reach 1.000 of it, from below).

### 10.3 South polar stereographic to spherical Mercator (3857 > 3031)

The source edge is a segment q(s) = q₀ + s·u (|u| = 1) in the 3031 plane, at distance c from the
pole (the origin), so ρ² = c² + (q·u)². The map to the target is:

- **X = a·λ**, λ = λ₀ + the polar angle of q. Its second derivative is −2c(q·u)/ρ⁴, so
  |X''| ≤ a·2|c||q·u|/ρ⁴ ≤ a/ρ².
- **Y = a·atanh(sin φ)**: the spherical Mercator applied to the geodetic latitude, as the
  transform does. proj4's ρ is C·exp(ψ_e(φ)) (tsfnz), with ψ_e = atanh(sin φ) − e·atanh(e sin φ)
  the ellipsoid's isometric latitude. So Y = a·(ln ρ + h(ρ)) + const, with
  h = e·atanh(e sin φ(ρ)).
  - (ln ρ)'' = (c² − (q·u)²)/ρ⁴, at most 1/ρ² in size.
  - dφ/dρ = (1 − e² sin²φ) cos φ/((1 − e²)ρ), so h'(ρ) = e² cos²φ/((1 − e²)ρ) and
    |h''(ρ)| ≤ e²/(1 − e²)·(2/(1 − e²) + 1)/ρ².
  - With |ρ'| ≤ 1 and ρ'' = c²/ρ³ ≤ 1/ρ: |(h∘ρ)''| ≤ |h''| + |h'|/ρ ≤ ε/ρ², where
    ε = e²/(1 − e²)·(2/(1 − e²) + 2) = 0.0271 (WGS84).
  - So |Y''| ≤ a(1 + ε)/ρ².

Hence |p''(s)| ≤ a·√(1 + (1 + ε)²)/ρ². With s = L·t, |p''(t)| ≤ L²·a·√(1 + (1 + ε)²)/ρ_min², where
ρ_min is the least distance from the pole to the chord's segment (computed exactly). The bound is
taken × (1 + 1e−9). `bends.mjs` checks that ψ_e(φ) − ln ρ is constant along proj4's inverse (to
4.5e−13). The curve reaches 0.70 of the bound (second differences and chord deviations).

### 10.4 LAEA Europe to spherical Mercator (3857 > 3035)

proj4's ellipsoidal oblique inverse works in units of a. It takes q = ((x − x₀)/dd, (y − y₀)·dd),
ρ = |q| and sin(C/2) = ρ/(2R) (R = rq). Then the authalic latitude is
β = asin(cos C·sin β₁ + q_y·sin C·cos β₁/ρ), λ − λ₀ is the atan2 of the rest, and
φ = β + A₀ sin 2β + A₁ sin 4β + A₂ sin 6β. In 3-D this is the unit vector

    P(q) = (1 − w/2R²)·c + √(1 − w/4R²)/R·Tq,   w = |q|²,

with c the centre (λ₀, β₁) and T the tangent plane's (east, north) basis there. |P| = 1 exactly,
λ − λ₀ = atan2(P₂, P₁) and β = asin(P₃) (`bends.mjs` matches proj4 to 6e−14°). On an edge
q(t) = q₀ + t·v, with |v| = V = L·|(u_x/dd, u_y·dd)|/a. Let r ≥ |q| on the chord (the larger end:
|q| is convex along a line) and g = √(1 − r²/4R²). From w' = 2q·v, w'' = 2V² and the derivatives
of √(1 − w/4R²):

    |P'| ≤ V·(r/R² + r²/(4R³g) + 1/R) = P1,   |P''| ≤ V²·(1/R² + r³/(16R⁵g³) + 3r/(4R³g)) = P2.

Then, with ch = cos β:

- **X = a·atan2(P₂, P₁):** |X''| ≤ a(P2/ch + 2P1²/ch²).
- **Y = a·T(P₃)**, T(z) = atanh(sin φ(asin z)). T' = sec φ·φ'·sec β and
  T'' = sec²β·sec φ·(tan φ·φ'² + φ'' + φ'·tan β). So |Y''| ≤ a(T1·P2 + T2·P1²), with T1, T2 these
  expressions bounded at |β| ≤ B, |φ| ≤ B + ΣA, |φ'| ≤ 1 + 2A₀ + 4A₁ + 6A₂ and
  |φ''| ≤ 4A₀ + 16A₁ + 36A₂.
- **B:** |P₃| on the chord is at most (|P₃(a)| + |P₃(b)| + P1·(tb − ta))/2 (Lipschitz from the
  nearer end).

The bound is √(X''² + Y''²)·(1 + 1e−9). It is infinite when r ≥ 2R or B + ΣA ≥ 90°. It is not
tight: the curve reaches 0.114 of it (`bends.mjs`).

### 10.5 Pairs left without a bound

- **Triptychial > 3031.** The 3031 square crosses Triptychial's torn quarter (between 0° and
  45° S) twice, and the curve jumps there. It is not one continuous curve, so no bound on |p''|
  exists for it as supplied. Splitting it at the tears would need their crossings found exactly.
- **Triptychial > 3035.** The curve is continuous, but the Europe rectangle lies partly within
  45° of the equator, so the band criterion of section 3 gives no disk. The torn quarter near it
  is over the Pacific, so a disk exists, but its radius needs the distance to that arc, not to
  the band. The map is also not conformal (LAEA is equal-area), so Koebe applies only to its
  Peirce factor, through the chain rule below.
- **PEIRCE > 3031, PEIRCE > 3035.** The curves stay clear of PEIRCE's tears. A bound would follow
  from the chain rule: p = g∘h with g = Peirce∘merc⁻¹ (Koebe, section 3) and h = merc∘source⁻¹
  (10.3, 10.4), so |p''| ≤ |g''|·|h'|² + |g'|·|h''|, with the Koebe disk about h(e(ta)) holding h
  of the whole chord. That needs h evaluated inside the bound, and bounds on |h'| too. PEIRCE is
  not a view of the app, so this is left undone.

These curves are used uncertified, as before.
