# Supplied boundary curves: proofs and assumptions

`docs/bezier-surface.md` 3.14 and 5.10 refer here. The code is in `core/boundary_curves.js`,
`SurfaceBuilder.#supplyCurves()` and `#extensions()`, `EdgeCutter.#curveCut()`,
`BezierSurface.#insideCurve()` and `DistortionField.#edgeCurves()`. `koebe.mjs` checks the
numerical claims for the two projection pairs that get a bound. Run it from the repository root:

    node --experimental-loader ./tests/node-real-ol-loader.mjs docs/proofs/curves/koebe.mjs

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
itself, by the same ratio. Lemma 1 is quadratic in the step, so 0.9·√(allow/s) aims at 81 % of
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
whose latitudes the target cuts (the tears).

- For PEIRCE the tear is the equator (y = 0).
- For FROST:TRIPTYCHIAL (Peirce rotated to a pole at 45° E, 45° S, scrolled by half a square)
  the tears are the oblique equator, which lies within 45° of the geographic equator, and the
  scroll cut. The scroll cut is a half meridian through the oblique pole, at 60° S at its lowest
  and below 45° N.

For an edge at y_e > 0 the radius is therefore R = min(πa, y_e − Y(φ_max)), with
Y(φ) = a·asinh(tan φ) and φ_max = 0 (PEIRCE) or 45° (TRIPTYCHIAL). For y_e < 0 it is
R = min(πa, Y(φ_min) − y_e), with φ_min = 0 or −60°. The disk may reach beyond the extent's edge,
toward the pole. The analytic map is defined there. OpenLayers clamps Mercator latitude beyond the
edge, so `koebe.mjs` checks conformality at points inside the extent, but the curves are evaluated
on the edge only.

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
2. The tears found by a 0.05° scan of neighbouring lon/lat points lie within the assumed latitude
   ranges (PEIRCE: 0.00 to 0.05; TRIPTYCHIAL: −60.00 to 45.00).
3. Over 4,096 chords per curve, at the builder's steps and smaller, the curve's largest distance
   from the chord (2,047 interior points) never exceeds M·h²/8. Measured ratios: at most 0.785
   (PEIRCE) and 0.592 (TRIPTYCHIAL).

**Pairs without a bound.** A non-wrapped source gets the perimeter as one curve, with `breaks`
at its corners and no bend. Any other target, or a source that is not the exact spherical
Mercator definition, also gets no bend. These curves are used but uncertified (`#tears()`
returns null). Of the 70 measured cases, only trip:target and PEIRCE>3857 have curves at all.
Both are certified.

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
| DistortionField bend for PEIRCE and TRIPTYCHIAL from 3857 | **Theorem** given conformality and univalence off the stated tears; the tear latitudes are **measured** (0.05° scan) and analytic for PEIRCE (section 3) |
| Curve = the domain's boundary; `inside` correct | **Input** (field's duty); probes check three points per piece |
| Side constant along a piece | **Input**; for DistortionField it follows from det J > 0 (**checked**) |
| No other boundary within 4 allowances of a probe | **Assumption** (probes only) |
| Allowance from the metric at the chord's end points | **Assumption** when the metric varies along a chord (exact for the plain metric) |
| at()'s side test exact for the polyline | **Theorem** (section 5); Float32 clip rounding < 2⁻²⁴ of the leaf side |
| Coverage of the kept region by pieces ∪ slabs | **Theorem** (section 6) |
| Slab and leaf values within τ | Same as HEAD's clipped leaves: clippedBound's estimate, **assumptions** K5 and A3 (4.2 items 2 and 4); curve leaves are not certified under the smoothness K (3.13) and fall back to that path |
| Curve-cut gradients | 4.2 item 6 (gradient budget); quartic-exact stencils where they fit, else first order and counted |
| Curves without a bound | **Heuristic**, reported (`uncertified`, `curveLeavesUncertified`) |
