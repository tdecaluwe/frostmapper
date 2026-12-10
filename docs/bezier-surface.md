# Bézier surface

> **Historical.** This note describes `BezierSurface` and its builder (`core/bezier_surface.js`,
> `core/surface_builder.js` and the other `core/` files it cites), deleted when the certified
> triangular spline replaced them; the code is in commit `5b41fa1`, and file paths and section
> references below are as of that commit. The current design is in
> [`spline/README.md`](../spline/README.md) and [distortion spline](distortion-spline.md).
> It is kept for its mathematics (the guarantee and optimality arguments of sections 4 and 5, and
> the measured tables), which the spline README does not repeat.
> `docs/proofs/` `aniso/`, `aniso_k/`, `gap/`, `iso/`, `k_clip/` and `smooth/` are this note's
> scripts and belong to the same history; `curves/`, `stencil/` and `projk/` are still cited by
> `geo/`.

`BezierSurface.fromField(field, {tolerance, resolution, metric, smoothness})` (`core/bezier_surface.js`, built
by `core/surface_builder.js` with `field_sampler.js`, `edge_cutter.js` and `kd_mesh.js`) replaces a
scalar field by a surface of cubic Bézier triangles. This note states what the builder guarantees,
how close it gets to the fewest evaluations, and where each argument stops.

The worst-case constants that the margins rest on, and how they were certified, are in
[bezier-surface-constants.md](bezier-surface-constants.md) (cited below as *constants §n*; code
comments cite it as docs/bezier-surface-constants.md, with the same §n).

Tags used throughout:

| Tag | Meaning |
|---|---|
| **[T]** | Proved here or in a cited proof, under the stated assumptions. |
| **[C]** | Certified numerically: an exact LP or branch-and-bound sup over a stated finite class. |
| **[A]** | Argued: a leading-order or heuristic argument, not a proof. |
| **[M]** | Measured, on the named fields and parameters only. |
| **[D]** | A design choice. |

**State of the code.** Everything described here is in the repository as of f27fd2d:

| Commit | What it added |
|---|---|
| 13479d4 | The local roughness charge on every acceptance, the noise-limited verdict, the σ step rule (3.9 to 3.11). |
| d3d6679 | The noise verdict confirmed at a derived probe step (3.10). |
| 8056154 | The LP-certified margins and the plain-parent gauge (3.2, 3.3, 3.5). |
| e9105a0 | Clipped leaves accepted on their own certified bound, with sliver samples (3.6). |
| bf508ff | The clipped-leaf bound made fast (8): plain loops, a whole-leaf estimate, pruning; same results. |
| c16871b | Rule E at SPLIT_LOOK_MARGIN on inner-split fans; the clipped leaf's noise term (1 + N)·B and its noise-limited verdict (3.5, 3.6). |
| b55be19 | Splits in one axis, opt-in per field (`anisotropic`): kd leaves w × h, the axis choice, the one-axis child's measured acceptance, format v3 (2, 3.12, 5.3, 5.7, 7.9). |
| f27fd2d | The smoothness option: certified mode with a given K, its start depth, fit acceptance, no rule E (1, 3.13, 4.2, 5.9, 7.10). |

**Sources.** These are the development notes, not files in the repository:
`exp/rough/proof.md` (Lemma R, Λ, k, the step rule), `exp/ruleE/proof.md` (Lemmas 1 to 3),
`lp/constants.md` (now [bezier-surface-constants.md](bezier-surface-constants.md)),
`exp/corners/scans.txt` (corner-rule ablations), `exp/aniso2/` (anisotropic prototypes),
`mem2/progress.md` (memory), and `port2/final_*.txt` and `port2/mem_final.jsonl` (the final tables,
section 7). The anisotropic LP is in the repository: `docs/proofs/aniso/`.

---

## 1. Interface

    BezierSurface.fromField(field, {tolerance = .003, resolution = 1, metric = null, smoothness = null})

Two accuracy parameters, plus the metric that gives the second one its units. Every other limit
in the builder follows from these two, the field's measured noise and the grid's precision.

- **`field`.** A black box: an `AbstractField`, or an object with `at(p) → number | null`, `extent`
  and `periodicX`. The builder may only evaluate it at points. A null, a throw or a non-finite
  value means the field is undefined there. Nothing else is known: no derivative, no smoothness
  bound, no noise level.
- **Domain hook (optional).** A field that clips itself to a known region (a view's extent, say)
  can say so: `domainParts(p) → [g_k] | null`, smooth constraints with g_k ≤ 0 inside (null where
  unknown, i.e. where the field itself fails), and `unclipped(p)`, the field without that clip, so
  that `at(p)` = `unclipped(p)` where every g_k ≤ 0 and null elsewhere. The builder then samples
  `unclipped`, does not cut that boundary, and clips by g at the query (section 3.7). Real
  failures are still cut. `DistortionField` provides the hook in source coordinates: the
  constraints are the image's overshoot past each side of the padded target extent (y only for a
  wrapped view), in fractions of its larger side. Without the hook the build is unchanged.
- **Anisotropic hint (optional).** `field.anisotropic === true` declares that the field's fifth
  derivatives along its fronts are small against those across them (the class A_θ of 5.7 c),
  which no sample can check. Its failing leaves may then be split in one axis (3.12); without it
  they are split in both, and the K5 guarantee of 4.2 holds on square cells. DistortionField does
  not set it.
- **Smoothness (optional).** `smoothness`: a number K, or a function `box → K | null` with
  box = [x0, y0, x1, y1] in the field's coordinates; default `field.smoothness`, and the option
  overrides it. K says how sharply the field can bend: every 5th partial derivative
  ∂⁵f/∂xᵃ∂yᵇ (a + b = 5) is at most K in size on the box, in value units per coordinate unit⁵.
  A finite K on a box also says the field is defined and continuous there; null means unknown (a
  hole, a jump, a singular point, or simply not worked out).
  - **What it buys.** Where K is known, the builder assumes nothing else about the smooth part:
    every leaf it accepts there is proved within τ, given K (3.13, 5.9). A narrow feature
    between the start grid's samples is no longer missed (the `tiny` field: 0 over against 4 to
    7). Where K is null, or a jump or boundary crosses a leaf, that leaf is decided as without
    the option.
  - **Smaller K is faster, but only a true K is safe.** A small K lets larger leaves and a
    coarser start grid pass. A K the field does not actually satisfy voids the proof, silently:
    no sample can check it (5.4). A K that is too large is safe and costs evaluations. K
    describes the field; it is not a speed setting.
  - **The tolerance stays the accuracy knob.** τ means the same with or without K.
  - **Per partial (optional).** K may also be given as six numbers, one per partial:
    `[K50, K41, K32, K23, K14, K05]`, where K_ab bounds |∂⁵f/∂xᵃ∂yᵇ| (so K50 is ∂⁵f/∂x⁵, K05
    is ∂⁵f/∂y⁵). The function form may return six numbers, a number or null, box by box. A
    number means all six are equal and builds exactly as before. Six numbers say which way the
    field bends: a front that varies across x and not along y has K05 = 0 (sin 80x: [80⁵, 0, 0,
    0, 0, 0]). Where they are given, the builder may split a leaf in one axis (long, narrow
    leaves along the front), with or without the anisotropic hint, and still proves every leaf
    within τ (3.13). Each K_ab must be true: a zero that is not voids the proof as any false K
    does.
  - **A bound on the 4th partials too (optional).** `smoothness = {5: K5, 4: K4}`, K5 either
    form above and K4 a number or a function `(box, need, cell) → K4 | null`: every 4th partial
    is at most K4 on the box. A leaf is then first tried on the order-4 bound C·K4·L⁴ over itself
    grown by one side, which reaches far less than K5's support (3.16); need is the K4 that would
    pass, so the function may stop refining there. The single form still means K5 alone.
    DistortionField's `{smoothness: true}` gives both.
  - **Cost.** A proof costs more evaluations than the default's tests on most refined fields
    (1.23× geomean, 1.33× in total over 70 cases; 7.10); smooth fields that a coarser start grid
    covers are cheaper (0.2 to 0.3×). With a single K, leaves are split in both axes always,
    even on a field with the anisotropic hint: K bounds the 5th derivative along a leaf's long
    side as it does along its short one, so a stretched leaf's remainder follows its long side,
    and splitting in one axis buys nothing a proof can use (3.13; measured, it costs 1 to 7 %
    more). Per partial, a field that varies in one axis is proved with far fewer evaluations
    than with a single K, and fewer than without K (7.15). Without the option the build is
    unchanged, bit for bit.
  - **DistortionField proves its own K, on request.** `new DistortionField(target, source,
    {smoothness: true})` exposes `field.smoothness[5](box)` (and `[4]`, the 4th partials', 3.16): a bound derived from the projections'
    formulas by interval Taylor arithmetic, not estimated from samples (per partial on the 1-D
    planes 3857 and 4326, where the field varies in y only), null at singular points,
    where `at()` is ill-conditioned, and for pairs it cannot bound (3.13, `docs/proofs/projk/`). The flag is kept in its data
    (`serialize()`), so a revived field has it too. Without the flag the field has no
    `smoothness` and its data and every build are unchanged, bit for bit.
- **Boundary curves (optional).** A field that knows where it stops being defined can say so:
  `field.boundary() → [curve]`. Each curve is part of the edge of the region where `at()` is
  not null, given as `{at(t) → [x, y] | null, t0, t1, closed, inside, bend, breaks}`:
  - `at(t)` is a point on the edge in the field's coordinates, for t from t0 to t1. `closed`
    says the curve ends where it starts.
  - `inside` says which side the field is defined on: +1 left of increasing t, −1 right. If it
    is absent, the builder finds the side by probing.
  - `bend(ta, tb, pa, pb)` is an upper bound on how sharply the curve turns between ta and tb:
    on |p''|, in coordinate units per t². `pa` and `pb` are the points at ta and tb.
  - `breaks` lists parameters where the curve has a corner. Without `bend` they are starting
    parameters; with `bend`, every chord ends at the next break, so `bend` need only hold
    between breaks.
  - **What it buys.** The builder no longer hunts for the boundary by bisecting mesh edges and
    splitting the leaves it crosses. It samples the curve once into a polyline and clips the
    leaves the polyline crosses at query time (3.14). On Triptychial target this takes 47,623
    evaluations instead of 464,626, with the boundary followed to 1.4 m instead of about a
    kilometre (7.11).
  - **With `bend`, the polyline is certified.** Every chord is within its proved bound of the
    curve, and that bound is within a quarter resolution unit (3.14). Without `bend`, the
    polyline is a good guess, not a proof: no number of samples can certify how far a curve
    strays between them (5.10). Such curves, and the leaves they cross, are counted as
    uncertified (`stats.curves.uncertified`, `stats.curveLeavesUncertified`).
  - **Only a true curve is safe.** The curve must really be the edge of the field's domain. A
    wrong bend bound voids the certificate without any sign, as a wrong K does. The builder
    checks the side at three points per curve and drops a curve the field contradicts
    (`stats.curves.rejected`), but it cannot check the whole curve.
  - `DistortionField` supplies the curves in target coordinates: the images of the source
    extent's edges. They carry a `bend` where one is proved (`docs/proofs/curves/` §3, §10).
    In target > source notation: PEIRCE>3857 and Triptychial>3857 (Koebe), 3031>3857 and
    3857>3031 (from the polar stereographic formulas), and 3857>3035 (from the LAEA
    formulas). Elsewhere they are uncertified.
  - Without the method, the build is unchanged, bit for bit.
- **`tolerance` τ.** The largest value error, in the max norm.
- **`resolution`.** The smallest detail refined, in units of the metric. It also sets how closely
  the domain's boundary and jumps are followed. Both must be > 0 (else `Invalid surface accuracy`).
- **`metric`** (`core/resolution_metric.js`): `metric(point, value) → [a, b, c]`, the symmetric
  tensor M = [[a, b], [b, c]]. A step v is √(vᵀMv) units long. M = 0 means no detail is needed
  there at that value; null or non-finite means unknown (refined as if infinitely fine).
  - Optional `levels [lo, hi]`: a contour ladder. A leaf whose values (± τ) miss the ladder needs
    no detail; values above hi are measured at hi.
  - Default `ResolutionMetric.plain(extent)`: constant, the extent `PLAIN_PIXELS` = 4096 units long
    on each axis.
  - A map passes its view's metric (`ContourVisibility.metric(field)`). `ResolutionMetric.pointMap`
    gives JᵀJ of a point map by finite differences; the builder divides by `resolution²`, so it
    works in resolution units.
- **Leaf measures** (`Ruler`). M is taken at the leaf's centre and four corners, for the leaf's
  top value.
  - **Size**: √det(M)·side, the largest over those points: the square root of the area of the
    leaf's image, so a sliver is small however long it is. A leaf is refinable while its size
    is ≥ 1.
  - Boundary and jump bisection to a bracket under 1/4 unit along the edge; straying and bulge
    allowance 1/2 unit. Each is floored at one grid unit.
- **Output.** A surface that is continuous except across jump chords. `at()` is null outside the
  domain (to boundary precision; exactly, where the domain hook knows it), on unresolved leaves
  and on noise-limited leaves (section 4.3). With the hook, the surface keeps the field as
  `domain`; its data carries `crossed`, a bit per leaf the known boundary may cross, and
  `deserialize(data, {domain})` takes the field again (like `visibility`). Without it, crossed
  leaves are not clipped.
- **Cost.** The number of field evaluations (`stats.evaluations`, by kind in `stats.byKind`).
  Memory and time come second.

## 2. Representation

- **Mesh** (`core/kd_mesh.js`). A conforming kd tree on an integer grid 0…N, N = 2^(FLOOR_DEPTH+3)
  = 2^26. Each leaf is fanned from its centre through its corners and the corners of finer
  neighbours (`gridEdgePoints`), across the periodic seam too, so there are no hanging nodes and no
  2:1 balancing. The encoding is `children[node] = first << 2 | split` (X = 1, Y = 2, XY = 3): a
  split in one axis makes 2 children (W, E or S, N), in both 4 (SW, SE, NW, NE). A failing leaf
  is split in both axes; on a field with the anisotropic hint, in x, in y or in both (3.12), so
  its cells are power-of-two rectangles w × h of any aspect
  (section 5.7 says what that buys, and what it costs the guarantee).
- **Patches.** Each fan triangle is a cubic Bézier triangle (10 controls).
  - Vertices carry Hermite data [f, ∂x, ∂y]. The six edge controls follow from it, so an edge
    depends only on its two endpoints, and the surface is C⁰ wherever both sides use the same
    vertex data.
  - The centre control b111 is set so the patch passes through f at `INTERIOR` = barycentric
    (½, ¼, ¼) from the leaf's centre (`BezierTriangle.through`), a grid point two levels down.
  - **[T]** Cubic precision: if f is a cubic and the vertex data is exact, the edges are exact, and
    the only cubic patch with those edges that matches f at a point with l₀l₁l₂ ≠ 0 is f itself.
    The local error is therefore O(h⁴·|D⁴f|), and the quartic part of f is the leading term every
    certificate below works with.
- **Gradients** (`core/field_sampler.js`).
  - 4th-order central stencils (`STENCILS` c0 to c2), per axis: at spacing w/2 along x and h/2
    along y for a w × h cell, each axis re-estimated when a cell narrower in it uses the vertex. Their nodes are mostly data points of neighbouring cells. They are exact on quartics.
  - Near the domain's or extent's end: 4th-order one-sided stencils. A stencil may shrink up to 3
    halvings.
  - Forward differences only at cut points, and at a vertex whose stencil crosses a jump. Their
    step is chosen from the local noise (3.11).
  - A vertex with no usable sample is *blind* and is never accepted.
- **Boundaries and jumps** (`core/edge_cutter.js`). Triangles are clipped at cut points. Each cut
  point is found by bisection, with its data from forward differences, and cached per edge, so
  both triangles agree and the surface stays continuous across the cut. A jump splits a triangle
  into two sides, each built from its own side's data.
- **Format v5** (`BezierSurface`, `VERSION = 5`, the only version read). It stores what was
  certified, in Float64 (3.15): extent, periodicX, tolerance, resolution, depth, `children` (the kd
  encoding; a split may halve one axis only) and, in walk order:
  - `kinds` (u8): per fan triangle, 255 for whole, otherwise its piece count;
  - `refs` (u16): per clipped piece, its corners (0 to 2 the triangle's own, 3+i off-grid point i);
  - `points` (f64): per off-grid point its position relative to the leaf (in its width and height)
    and f, ∂x, ∂y;
  - `vertices` (f64): per grid vertex, stored once, f, ∂x, ∂y;
  - `centres` (f64): b111 per piece, NaN on an unresolved leaf;
  - `crossed` (u8, optional): one bit per leaf, set where the domain's boundary may cross it;
  - `curveLeaves` (u8) and `curves` (f64), optional, written only when supplied curves clip some
    leaf (3.14): one bit per leaf, set where the curves clip it; the curves' polylines in grid
    coordinates, with NaN pairs between them.

  The fans are implied by the tree, not stored. `stats` is diagnostic only. A vertex's data is
  stored once and read by every leaf that uses it, so C⁰ is exact. Data of an earlier version (v2
  to v4: Float32 throughout) is not read: `fromData()` gives null and the caller rebuilds; the
  constructor throws, naming the version.

## 3. The algorithm

Refinement starts from a 2^START_DEPTH = 16 × 16 grid and runs top-down passes. `decide()` returns
split (in x, in y or in both: 3.12), keep or unresolved. A leaf w × h is described below as a
square of side size; every quantity is taken per axis, and on a child of a one-axis split the
acceptance is the measured one of 3.12. A leaf whose fan changed after it was decided, or whose vertex data a
neighbour's split re-estimated, is decided again. Passes repeat until one splits nothing.

### 3.1 The split decision, with no check evaluations

- **Surplus.** The largest error of the parent's patches at the leaf's own data points (vertices
  and interior points, sampled for the leaf anyway). Points near a jump chord are excluded.
- **Gauge.** The larger of the surplus on the parent's real fan and on the parent's *plain* fan
  (centre and four corners, whatever its neighbours; its interior points are the children's
  inner-side midpoints, which the residual samples anyway). A finer neighbour's vertex on the
  parent's side leaves the real surplus blind to some quartics; the plain fan's is not (3.2). The
  rate and the stored errors keep the real surplus.
- **Local rate.** `seen = clamp(surplus / parent.local[quadrant], 1/16, 1)`, using the parent's
  error on this quadrant only. `rate = max(seen, parent.seen)`: the slower of two generations.
  The first generation below the start grid uses rate 1.
- **Predicted error.** `PRED_MARGIN · gauge · rate`, PRED_MARGIN = 1.8. The leaf fails when this
  exceeds τ.
- It also fails when any of the following holds:
  - **residual** > τ: the leaf's own patches against f at the parent's interior points in the
    leaf, at its side midpoints inside the parent, and at edge midpoints on start-grid lines,
    times EDGE_PEAK = 32/27. This is where a bad vertex gradient shows.
  - **spokes**: SPOKE_MARGIN · (f at the quarter centres − patch) > τ, SPOKE_MARGIN = 1.25, checked
    only when 16·predicted > τ.
  - **blind** or not **`checked()`**: no vertex is blind, some data point is comparable, the leaf
    misses no bisection sample already on its edges' lines, and a spoke to an over-budget
    finer-neighbour vertex meets τ at its midpoint.
  - **untrusted rate**: rate > TRUST_RATE = 1/8 and 16·predicted > τ. Below the resolution the
    leaf is unresolved; above it, it fails unless rule E accepts it (3.5).
  - **roughness**: the acceptance's charge c·B does not fit (3.9).
  - **clipped**: a leaf cut by the boundary fails unless its own bound K passes (3.6).
- **Boundary.** A leaf is split while its cut points stray from the parent's chords by more than
  2 units (chords converge by 1/4 per halving). Once that predicts it done, it is split while the
  domain reaches past one of its chord midpoints by 1/2 unit (`bulges`).
- **`rough()`.** A failing leaf where at least 3/4 of its vertices' stencil gaps exceed both τ
  and 1/8 of the value spread, confirmed by third differences at the centre (step STEP_RATIO·size,
  threshold τ/2), is unresolved, not split (`stats.rough`).
- **Terminal.** A leaf that fails while below the resolution or at FLOOR_DEPTH = 23 is unresolved:
  `at()` returns null there, and it is counted in `stats.unresolved` and `unresolvedArea`.

### 3.2 Certified prediction margins (constants §2, §3.1, §3.2)

The quantities a leaf's checks sample are all linear functionals of the field, and to leading
order of its quartic part q (5 coefficients; cubics are exact). Over every quartic that passes a
leaf's checks, the true error has an exact sup, computed by LP and Bernstein branch and bound over
171 neighbour configurations (constants §0). **[C]**

- Before the fix, an accepted leaf could be off by **1.563 τ** in the plain fan and up to
  **35.19 τ** with finer neighbours on the parent's sides (constants §2). The worst quartic is
  dominated by xy(x² − y²), which the 8 child vertices do not see.
- PRED_MARGIN = 1.8 with SPOKE_MARGIN = 1.25, on the plain-parent gauge: the sup is **0.9999 τ**
  over the 45 configurations with unsplit parent sides (0.982 plain), and 0.233 τ when
  16·predicted ≤ τ (spokes unread). The gauge maps every parent configuration onto one of
  those 45 (constants §3.1).
- The trade-off in the plain fan: spokes ×1, ×1.25, ×1.5 or ×2 need PRED_MARGIN 6.70, 1.75, 1.63 or
  1.52 (constants §3.2).

### 3.3 The look-ahead veto (constants §3.3, §3.4)

A leaf predicted to fail and otherwise clean (checked, not straying, no chords, no global noise
limit, surplus ≤ half its value spread) is measured at its children's data points: the 8 child
vertices, and the 16 child interior points when needed. The points are free, because the children
would sample them anyway. With m the largest error there, the leaf is **kept** if
m ≤ LOOK_RATE·surplus (LOOK_RATE = 1/8: the leaf has converged from its parent as cubic patches
do) and the margin test passes:

| Case | Points read | Test | Certified sup |
|---|---|---|---|
| vertices only (m_v ≥ LOOK_DROP·surplus, VERTEX_MARGIN·m_v ≤ limit) | 8 | 1.25·m ≤ limit and 2.75·m ≤ limit | **0.9996 τ** (45 configurations) |
| otherwise | 24 | LOOK_MARGIN·m ≤ limit, LOOK_MARGIN = 1.25 | ρ = 1.178, so 0.942 τ (plain fans and outer-side splits) |
| a side shared with the sibling carries a finer vertex | 24 | SPLIT_LOOK_MARGIN·m ≤ limit (5.3) and residual ≤ τ | LP needs 5.27, so ≤ τ |

LOOK_DROP = 1/32. Before the fix the vertex-only keep was off by up to 2.106 τ in the plain fan
(constants §2). The 8 vertices alone are blind to xy(x² − y²), so ρ over 8 points is ∞; that is
why the interior is read unless the vertex error is far inside the limit. The veto needs a
trusted rate: two generations within TRUST_RATE, or this leaf's own generation converging so;
otherwise it falls to rule E (3.5).

### 3.4 Stencils and the gradient budget

c0 has nodes ±s, ±2s; c1 ±s/2, ±s; c2 ±s/4, ±s. Each is the Richardson combination of two 2nd-order
differences; their **gap** |inner − outer| is about s²f''' on a smooth field, and of the size of
the field's variation on noise or a jump. A gradient error δ moves an edge control by δ·size/3;
the budget is δ·size ≤ τ/8 (`GRADIENT_SHARE`). Over budget, with the nodes stepping (3/4 of the
unexplained change in one interval), a forward difference that confirms the step replaces the
stencil.

### 3.5 Corner rules and rule E

Five mechanisms guard leaves near singular corners. The dense Triptychial corner scan
(`exp/corners/scans.txt`; base: 553 over, max 8.4e-2) ablates each **[M]**:

| Mechanism (ablation tag) | What it does | Without it |
|---|---|---|
| untrusted rate (`rate`) | rate > 1/8: not extrapolated | 406 over |
| patch / blind data (`patch`) | `checked()`: blind vertices, uncomparable data, interior points | 5 over, max 8.4e-2 |
| gradient over budget (`grad`) | spoke check to a finer neighbour's over-budget vertex | 1 over, max 7.8e-3 |
| side/edge midpoints (`sm`) | residual at side midpoints and start-grid lines | 20 over |
| look-ahead veto (`veto`) | 3.3 | 46 over |

With all of them and rule E (`bs_sm1_pxm_mm2`): 0 over, 564,806 evaluations.

**Rule E** (measured acceptance of an untrusted leaf). `untrustedWithin()`: the leaf's error at its
children's points, m, with M·m + (M + 1)·B ≤ limit, M = UNTRUSTED_MARGIN = 2. `measured()` reads
the 16 interior points unless 2M·m_v ≤ limit and m_v ≥ LOOK_DROP·gauge (constants §3.5): the 8
vertices alone are blind to xy(x² − y²), which made the quartic part unbounded before. A leaf
predicted to fail (`untrustedAccepted()`) on a fan with an inner side split takes M =
SPLIT_LOOK_MARGIN = 5.3 instead, as the veto does: at M = 2 its quartic part reached 1.987 τ there,
at 5.3 it is ≤ 0.9943 τ over all 171 configurations, and 0.589 τ on every other fan at M = 2
(constants §3.6) **[C]**. The quartic part of every rule E acceptance is thus within τ; the path
still rests on an assumption for the r^α class it exists for (section 5.6).

### 3.6 Clipped leaves: their own certified bound (constants §8.1, §8.3)

A leaf cut by the boundary has no uniform constant: for a cut x + y = d the joint LP is 1.75 τ at
d = .05, 8.16 τ at d = 1.3 and ∞ from d ≥ 1.6, because a small piece is seen by no check
(constants §2) **[C]**. So a clipped leaf with no jump chord is accepted on its own bound
(`clippedBound()`), computed from what it has measured:

- Every check it made is a linear functional of the quartic remainder q: the surplus points, the
  residual and spoke samples, and the boundary bisection samples on its pieces' cut edges (free).
  Scaled by each group's measured maximum, the rows A satisfy |Aq| ≤ 1.
- The targets are the degree-4 Bernstein coefficients c of the error on each piece split into 16
  subtriangles, which bound its sup. For any λ with c = λA, |c·q| ≤ ‖λ‖₁; the code takes the
  least-squares λ. K is the largest over the coefficients **[T]** (in the quartic model).
- **Acceptance.** `within(K, 1 + N, tol)`: K ≤ τ and K + (1 + N)·B ≤ τ. Noise moves each row's
  measurement by B at most, which moves |c·q| by B·Σ|λ_i|/b_i (b_i the row's bound); N is the largest
  such sum over the coefficients, computed with K (constants §8.4) **[T]**. No fixed coefficient
  covers it: a row bounded near the floor makes N large. The certified error of an accepted clipped
  piece is therefore τ, like every other path.
- **Noise-limited.** If K is finite and fails, and (1 + N)·B ≥ τ alone, the leaf is reported
  noise-limited (UNRESOLVED | NOISY, `stats.clipNoisy`), not split: splitting shrinks neither B nor,
  necessarily, N, and a large N would otherwise drive a runaway split.
- **Slivers** (fix3). If A has rank < 5 (some quartic direction unseen), the leaf first evaluates
  the fewest interior points that complete the rank: a greedy unisolvent set from the children's
  lattice (step size/4), then the grandchildren's (size/8), then each piece's interior degree-4
  domain points, at most SLIVER_SAMPLES = 8, a direction counting only above RANK_GAIN = 1e-3. The
  lattice points are cached for a split. If the weighted normal matrix fails the pivot test, K is
  computed on unit rows, another exact representation. Still blind: K = ∞, so it splits, or is
  unresolved below the resolution.
- **Checks [C, M].** The exact LP sup never exceeds K (plain 0.98 against 1.27; d = .2: 1.88
  against 2.86; d = 1.3: 4.93 against 6.30). On Triptychial target, 506,910 random quartics scaled
  to touch |Aq| ≤ 1 gave max |error|/K = 0.9996.
- Jump leaves are excluded (no polynomial model across the jump). Cut-edge gradients are modelled
  in the h → 0 limit.

### 3.7 Edge cutting

- **Boundary.** Bisection from the defined end to 1/4 unit along the edge, starting from the
  tightest bracket that earlier edges on the same grid line give, or near the parent's chord,
  searching outward by doubling.
- **Jump.** An edge whose endpoint values differ by more than τ, by more than the mean of the
  gradients' predicted changes, and by more than 4 times their difference. It is bisected while
  the unexplained change stays above τ, in one half only, and does not shrink: at most 30 % over
  two halvings. A front shrinks by 1/2 per halving and a log point by (n − 2)/n, so neither
  passes.
- **Side gradients** at a jump: differences taken away from the jump and checked against the
  side's vertex gradient (`sideGradient`, `steady`).
- **Known domain** (the hook of section 1). From depth START_DEPTH, the constraints are read at a
  leaf's 9 points (corners, side midpoints, centre; cached per grid point, counted in
  `stats.domainEvaluations`). A constraint's curvature over the leaf is the largest miss of a
  midpoint from the mean of its ends, along the 8 lines through the 9 points.
  - **Outside**: one constraint is above twice its curvature at all 9 points, so it is positive
    on the whole leaf to second order. The leaf gets no surface and no field evaluations.
  - **Inside**: every constraint is below minus twice its curvature at all its known points. Its
    children are inside too, and are not tested.
  - **Crossed**: anything else. The leaf is built on the unclipped field like an interior one, and
    `at()` tests the constraints there (`crossed`; `stats.crossedLeaves`, `outsideLeaves`).
  A leaf with a point where the constraints are unknown is never outside: that is a real failure,
  which the cutter handles. The cost of following a clip boundary (stray and bulge splits, cut
  bisections, clipped-leaf bounds, the unresolved leaves at the grid floor) goes away. On 3031>3857
  and 3035>3857 in source coordinates it was 99.8 % of the evaluations (section 7.3).

### 3.8 Global noise term

`#measureNoise` takes third differences at 16 points with step NOISE_STEP = 2⁻³⁰ of the extent:
σ̂ = max |Δ³| / √20, `ratio = clamp(8σ̂/(3τ), 2⁻¹⁰, 1/4)`, and `limit = τ − σ̂·(1 + 1/(3·ratio))`.
`stats.noiseLimited` is set when 2σ̂ > τ or the ratio is capped. Points where f is undefined count
as zero noise.

### 3.9 The roughness rule (`exp/rough/proof.md` §1 to §4)

Write f = f̄ + n with |n| ≤ a = NOISE_SPREAD·σ, NOISE_SPREAD = 2 (A1). The patch is linear in its
samples, so

**Lemma R [T].** |e − ē| ≤ (1 + Λ)·a =: B everywhere on the leaf, where Λ is the patch's Lebesgue
constant over all its samples (values, stencil nodes, interior point).

A margin M that holds for f̄ then bounds the whole error by M·(m + B) + B. Each acceptance charges
c·B on top of its own test:

| Path | Test | c |
|---|---|---|
| prediction | predicted + (1 + rate)·B ≤ τ | 1 + rate ≤ 2 |
| look-ahead veto | margin·m + (margin + 1)·B ≤ limit | 2.25 (6.3 on an inner-split fan) |
| rule E | 2·m + 3·B ≤ limit (5.3·m + 6.3·B predicted to fail on an inner-split fan) | 3 (6.3) |
| clipped leaf | K + (1 + N)·B ≤ τ | 1 + N, the leaf's own (3.6) |

The code charges max(c·B, τ − limit), never the sum.

**Λ (A3).** Λ ≤ LEBESGUE_BASE + LEBESGUE_SLOPE·g = 1.75 + 0.42·g, g the largest gradient gain of
the leaf's vertices in half leaf sizes. The bound was computed for the fan triangle on a 61-point
barycentric grid in six configurations:

| stencil | own size | corners at s/4 | half side |
|---|---|---|---|
| c0 | 2.27 | 2.68 | 2.38 |
| c1 | 2.80 | 4.00 | 3.31 |
| c2 | 3.33 | 5.33 | 4.33 |

It is extrapolated for one-sided stencils (Σ|w| = 21.3) and for forward differences (g = 1/ratio
= 1024 at the smallest step).

**σ.** Free first: the RMS of stencil gaps that did not fall by half over two re-estimates, and σ
recorded by neighbouring noise-limited leaves. A test that passes with the free σ passes; one that
fails with σ = 0 fails; only those in between are probed: third differences at the parent's
centre, step STEP_RATIO·2·size, 3 evaluations (both axes only when the first leaves σ within a
factor 4 of mattering), shared by the four siblings.

### 3.10 Noise-limited verdict and the derived probe step

On pure noise (f̄ = 0, m = B), a path with margin M passes iff (2M + 1)·B ≤ τ, so the limit is
k = pureNoise(M) = 2M + 1 for the path that would accept the leaf: 5 (rule E, M = 2), or 11.6 on a
fan with an inner side split (M = 5.3, 7.8). Below, k = 5 is the general case. Splitting
does not shrink σ, and every leaf has Λ ≥ LEBESGUE_MIN = 1.75 + 1.5·0.42 = 2.38 (central stencils
at the leaf's own spacing). So when

    (1 + Λ_min)·2σ·k ≥ τ,   that is  σ ≥ σ* = τ/33.8   (8.9e-5 at τ = .003),

no leaf at any depth can be accepted. Such a leaf is unresolved (null), not split, and counted in
`stats.noisy` and `noisyArea`; its σ is recorded at its vertices. A neighbour resting on a recorded
vertex, no larger than the recording leaf, is unresolved too (the ring, `stats.noisyRing`); a
larger one is split. A leaf that fails k·B < τ only because of its own larger Λ (a cut point, a
finer neighbour's vertex) is split, since its children may not share that Λ. A leaf failing with
a slow rate or unchecked data is also probed at its worst misfit, at steps d and d/2, and taken as
noise only if the third differences did not fall by half.

**The confirming probe (d3d6679).** A probe's third difference at step d is f'''·d³ (smooth,
falling 8× per halving) plus noise (σ·√20 at any step). On an oscillation a few levels finer than
the leaf, the smooth part alone can reach σ*: before this commit, osc at τ = .01 had 534
noise-limited leaves and 1,546 lost points. So a verdict is confirmed by a second probe
(`noiseConfirmed()`):

- If all of the first probe's σ were smooth, f'''·d³ ≤ σ·√20. At step h the smooth part is (h/d)³
  of that. Setting it to SMOOTH_SHARE·σ*, SMOOTH_SHARE = 1/8, gives

      h = d·(σ*/(8σ))^(1/3),   d = STEP_RATIO·2·size,

  never below the input-precision floor NOISE_STEP·N (2⁻³⁰ of the extent). Since σ ≥ σ*,
  h ≤ d/2. An f''' up to 8 times the first probe's (one level's fall) still stays below σ*.
- The second draw takes four third differences (both axes, both ways): a projection's round-off
  leaves many of them exactly 0 at fine steps.
- It is noise if that draw is ≥ σ*/4: twice the smooth part's bound, since f''' may differ by 2
  between the two steps' spans. The threshold is far below σ, so genuine noise is rarely turned
  down (0 to 0.3 % on the projections, commit d3d6679). A ratio test of single draws turned noise
  down 20 to 30 % of the time, and each turned-down leaf splits into four facing the same test.
- **[M]** osc at τ = .01: 0 noise-limited, 0 lost (7.1). noisy4 at τ = .001: still noise-limited
  (uniform noise of half-width 1e-4 has σ = 1e-4/√3 = 5.8e-5, above σ* = 3.0e-5 at τ = .001 and
  below σ* = 8.9e-5 at .003).

### 3.11 The step rule for forward differences (`exp/rough/proof.md` §9)

- A forward difference at step h adds about LEBESGUE_SLOPE·(size/h)·a to B. Its share stays within
  half the acceptable budget (k·B ≤ τ/2): h ≥ h_σ = 2·k·LEBESGUE_SLOPE·a·size/τ, with
  a = NOISE_SPREAD·max(σ_local, σ_global) (`noiseStep()`).
- Truncation |f''|·h/2 plus amplification 2a/h is smallest at h* = 2√(a/|f''|), f'' read for free
  from how far the cut's value lies off the edge start's tangent plane.
- Cut points use clamp(min(h_σ, h*), ratio·size, size/4) (`cutStep()`); vertex forward differences
  use clamp(h_σ, …). On clean fields h_σ ≤ ratio·size, so nothing changes.

### 3.12 Splits in one axis (`docs/proofs/aniso/`)

On a field with the anisotropic hint (section 1), a failing leaf may be split in x or in y alone.
Its children are rectangles; nothing bounds their aspect. Without the hint, every split is in
both axes and the tree is the quadtree of e408526, bit for bit.

- **Affine invariance [T].** Under (x, y) → (x/w, y/h) the homogeneous quartics (modulo cubics) are
  invariant and the Hermite patches covariant: gradients are edge-directional, interior points
  barycentric, stencils per axis and exact on quartics. So every constant of a w × h leaf is that
  of its *normalized configuration*, whatever its aspect: the parent's rectangle in leaf units
  ([0,2]² after an XY split, [0,2] × [0,1] after an X split; a Y split is the mirror) and, per
  side, its finer vertices (none, the midpoint, the quarters). The one-axis family has 54
  configurations up to the mirror v → 1 − v (`model_rect.py`). The XY family reproduces the
  constants of 3.2 to 3.5 (pred 0.9999, V1 0.9996, rule E 1.987 / 0.9943).
- **Which axes [D, A].** `axes()` runs on a failing leaf that has no chords, no straying cuts, is
  neither rough nor blind, and whose parent has no chords. It reads the leaf's errors at its 24
  lattice points (those of the veto: its children's centres, side points and the centres'
  neighbours) and fits by least squares a quartic q = Σ c_k u^(4−k) v^k in the leaf's own units.
  With s_k the sup of monomial k's error on a plain fan (MONO_SUP, `mono_sup.py`), its error is
  E = Σ s_k|c_k|; a split in x takes c_k to c_k/2^(4−k), in y to c_k/2^k.
  - If the fit's misfit is above half the largest error (a feature, a singular point), or any
    point is undefined: both axes.
  - **Trusted rate** (the quartic regime): `cheapest()`, the least predicted cost of the subtree
    over the separable model. After i splits in x and j in y the error is
    E(i, j) = Σ s_k|c_k|·2^(−(4−k)i − kj); a node is accepted when its certified margin times E is
    ≤ τ (PRED_MARGIN for a quad child, ONE_AXIS_MARGIN for a one-axis one) and costs COST_QUAD or
    COST_ONE evaluations (fit over whole builds: `costs.md`); depth ≤ AXIS_DEPTH per axis; ties go
    to both axes. A one-axis pick is kept only if the pure term also exceeds the others by
    AXIS_RATIO = 4 (= √CONVERGENCE, the balance of the two pure terms): near a singular point the
    cross terms mislead the model.
  - **Untrusted rate** (the fit's scaling not to be extrapolated): one axis where the field itself
    is 1-D at this scale up to a linear term in the other axis (its mixed difference across the
    quarters, and 16 × its curvature along the other axis at the quarters' step, both
    ≤ τ/PRED_MARGIN: a split in the other axis would save no child) and the one-axis children
    would still fail; else along a chain: one axis where its pure term exceeds the others by
    CONVERGENCE, or by AXIS_RATIO where the parent was split in that axis alone. Otherwise both.
  - The choice only steers cost: every path below accepts within τ whatever the axes.
  - The fit's rows and normal matrix depend on the fan's shape in leaf units only and are cached
    per shape (4,096 at most).
- **Acceptance of a one-axis child [C].** Its prediction certifies nothing over the family: case B
  reaches 2.016 τ on a plain fan, 13.5 τ with a split inner side and 32.7 τ with quartered sides;
  case A is unbounded (`out_x.jsonl`). So it is accepted on measurement only, and the veto and
  rule E do not apply. Always: residual ≤ τ (with the plain parent's interior points in it, and
  every side segment midpoint on a side shared with a sibling) and 1.25 × spokes ≤ τ. Then:
  - **The cheap set** (18 points; most already sampled): the parent's 24-point lattice inside the
    child (11, read by the parent's `axes()`; its spokes and its outer side's midpoint among
    them), its other side midpoints (3), and 4 points at u = 1/8 and 7/8, v = 1/4 and 3/4 (u
    across the split). The lattice and spokes alone have rank 4 of 5: they miss the odd mode
    u³v − uv³; the 4 points restore it. With every side segment midpoint × EDGE_PEAK ≤ τ, the
    LP's least margin per configuration is 1.52 to 3.35 on 46 of the 54 (CHEAP_MARGINS,
    `cheap_margin.json`, rounded up).
  - **Else** (the 8 with quartered sides across the split, 4.25 to 11.22, or a configuration not
    tabled): its children's 24 lattice points, at ONE_AXIS_MARGIN 2.8 (the LP needs 2.784, worst
    configuration [2, 0, 2, 0]) or, on a fan whose inner side carries a finer vertex, at
    SPLIT_LOOK_MARGIN 5.3 with every side segment midpoint read (5.27; 14.6 without them)
    (`m_x_R_SP_RA.jsonl`).
  - Noise: the charge is within(M·m, M + 1), as on the other measured paths; the noise-limited
    verdict uses pureNoise(M) of the path that would accept the leaf (4.0 to 7.7 on the cheap
    set, 6.6 or 11.6 on the 24 points).
  - A one-axis child with a jump chord has no certificate and fails; a clipped one is accepted
    on its own bound (3.6), which does not depend on the fan's shape.
- **Cost.** An accepted one-axis leaf takes about 7.5 new evaluations, a quad leaf 7.5 to 12; per
  child of a split, COST_ONE 13.45 against COST_QUAD 11.56 (1.16×; the 24 points alone made it
  1.84×).
- **Domain hook.** The outside/inside test reads the 9 points of the w × h leaf; INSIDE is
  inherited by one-axis children like quad ones; the `crossed` bits are per leaf in walk order,
  so they cover kd leaves. A crossed leaf with no chords may be split in one axis: its surface is
  built on the unclipped field, so its certificate is unchanged.
- **Tests.** `SurfaceBuilder.ANISOTROPIC` (null: follow the field) forces it on or off; off
  reproduces e408526 bit for bit (85 cases: digests and evaluations).
- **Under the smoothness given**, one-axis splits follow K, not the hint: on where K is per
  partial (with or without the hint), off where it is a single K. The run-time Sard bound
  certifies a one-axis child of any aspect, but with a single K its remainder follows its long
  side, so stretching cannot beat squares; per partial it can (3.13, *K per partial*).

### 3.13 Certified mode: the smoothness given (`core/smoothness.js`, `docs/proofs/smooth/`)

With `smoothness` (section 1), a leaf whose support has a known K and which no chord crosses
(neither its own nor its parent's) is decided in *certified mode*. A leaf a chord crosses (its
own, its parent's, or a supplied curve's, with no jump) is certified on its clipped bound with
the remainder added (*clipped under K*, below). Every other leaf is decided as above. Under a
single K one-axis splits are off (whatever the field's hint): K bounds every 5th partial alike,
so they would not pay. Under a K per partial they are on. A leaf that is not a square is
accepted on its fit bound mapped to the unit square where that passes, else certified at run
time (*K per partial*, below); the remainder tables do not cover its prediction's fans (2:1
parents, the cheap set, the 24 points).

- **The remainder.** r = K·L⁵, with K over the box within 5 sides of the leaf's centre per axis
  (its parent's data points and its vertices' stencil nodes) and L its side in coordinates (the
  longer one, were it not square). Every check the builder reads is a linear functional l_j of
  the field that is exact on quartics. Writing f = T4 + R about the leaf's centre,
  |l_j(R)| ≤ δ_j·r (Sard's kernel theorem, 5.9), with
  `SARD_DELTA` = δ_S .0548 (a surplus row), δ_R .0024 (residual), δ_SP .0038 (spokes), δ_M .0038
  (measured rows) and δ_T .0043 (the true error's remainder). They are taken at the leaf's centre,
  the less of the two expansion orders (`docs/proofs/k_clip/sard_fixed.py`). T4 is one quartic
  for all the leaf's functionals, so a bound about another centre is of another remainder.
  The first tables took the least over three centres per functional (R .0021, the others
  .0031), which mixed remainders. δ_S, δ_R, δ_SP and δ_M are maxima over the finite sets of
  rows the tests read. δ_T is a sup over each piece. It was the largest at 15 points per piece
  (.0038), a sample: the bound is larger between them (.00415 at finer points on o1's plain
  fan). It is now proved by branch and bound (`docs/proofs/k_clip/sard_t_sup.py`: Sard's bound
  at a part's corners plus a Lipschitz bound of the error across it), per stencil: c0 .0023,
  c1 and c2 .0018, one-sided .0043 (MODEL_T; δ_T the largest).
- **The tables' model, checked per leaf** (`#tabled()`). The tables are for one data layout:
  every vertex of the leaf's fan and of its parent's estimated by one stencil, the same at every
  vertex, at SPACING times its own cell's side (`sard_fixed.py`). The builder makes others: a
  vertex shared with a finer cell is estimated at the finer spacing, near the domain's end the
  stencils are one-sided, a stencil may be halved or replaced by a forward difference. On those
  the tables' derivation (the Sard bound of the whole functional) gives up to 1.848 times δ_T on
  squares (`unit_fit.py` (b)), so they do not bound them. A square is decided by the tables only
  where its data is the model (about 4 % of steepdiag's squares; a vertex estimated for a finer
  cell is the usual exception). Every other square with K known on the tables' box is decided
  at run time, as a stretched leaf: the fit bound with the run-time tail, then the clipped
  certificate (below). So is a square where K is not known there: the run-time certificate asks
  K only over what its own functionals read (3.16; before, such a square was decided without K).
- **The leaf's tolerance.** τ_L = τ − (D + δ_T)·r, D = max(1.8·rate·δ_S, δ_R, 1.25·δ_SP, 5.3·δ_M),
  each margin being the one its test applies (PRED_MARGIN at the leaf's rate, residual 1,
  SPOKE_MARGIN, SPLIT_LOOK_MARGIN the largest on measured rows; a rate not compared counts as 1).
  Every test of the leaf runs at τ_L, and τ_L = 0 fails. The spokes are read whatever the
  prediction when 0.233·(τ_L + 16·1.8·rate·δ_S·r) + δ_T·r > τ: the unread path's certified LP
  bound (0.233, 4.1) is then used up.
- **Rule E dropped.** Its margin is an assumption (5.6) the certificate does not need. The LPs
  of 4.1 hold at any rate once the remainder is charged. An untrusted leaf is accepted on its
  prediction, or in the veto on the look-ahead's measured rows, as a trusted one is.
- **The start grid from K.** The start depth is the shallowest d ≥ 2 at which a start cell's
  τ_L at rate 1 is still ≥ τ/2, K taken over the whole extent; else START_DEPTH. The residual's
  start-grid line midpoints (3.1) are not read on a certified leaf: they guard the grid's blind
  spots, which K bounds.
- **Fit acceptance (`fitBound()`).** Before any test, a certified leaf may be accepted on the
  values already cached around it, with no new sample. The least-squares quartic over up to 33
  points (`FIT_POINTS`: centre, corners, side midpoints, interior points and its vertices'
  stencil nodes) gives quartic coefficients ĉ_k = W_k·f, exact on quartics, so within β_k·r of
  T4's (β_k = Σ_i |W_ki|·|x_i|₁⁵/120). The fan is exact on cubics, and its error on
  u^(4−k)v^k is at most `FIT_SUP`[k] (.0638, .00455, .00399, .00455, .0638: the sup over 81 side
  configurations, + 2 %, `mono.py`). So the error is at most
  Σ s_k·(|ĉ_k| + β_k·r) + δ_T·r + (1 + G)·B, with G = Σ s_k‖W_k‖₁ and B the roughness (A1). The
  leaf is accepted if that is ≤ τ (`stats.fitted`). On osc2 every leaf of the final mesh passes
  it.
- **Stencils.** Where K is known within twice a stencil's spacing, central stencils are tried
  first (the tables are for c0 to c2) and no forward difference replaces them: a jump there would
  contradict K. "K known" is first asked on an aligned box of side 2S that holds the stencil's
  box (S the power of 2 at least its side), kept per box, then on the box itself where K is not
  known on the larger one (`Smoothness.near()`). On triptychial target this halves K5's time
  (0.89 → 0.42 s) at 5 more evaluations of 84,117 (7.19).
- **Noise** is handled as before (A1, A3), against τ: the noise verdicts, `rough()` and the
  noise-limited tests do not use τ_L.
- **Clipped under K** (`clippedBound()` with `kc`, `docs/proofs/k_clip/clipped.py`). The
  clipped bound (3.6) writes the error on each piece as c·q, q the quartic part, from rows
  |A_i·q| ≤ b_i. Under K that is exact, with no leading order:
  - **The data.** Every piece's data must be exact on quartics: its corners' values, their
    gradients from stencils (a vertex's own, or a cut point's recorded one-sided ones), and the
    interior value. A forward difference, a copied corner, data `steady()` changed, or an
    undefined interior value leaves the leaf uncertified (decided as without K). A clipped
    piece whose interior point is undefined (beyond a concave boundary) tries (1/3, 1/3, 1/3),
    (1/4, 1/2, 1/4) and (1/4, 1/4, 1/2) next; any interior point keeps it exact on cubics.
  - **Cut points.** Where K is known within a quarter of the cell's size around a bisected
    cut point, its gradient comes from the 4th-order stencils of a curve cut (3.14, item 3)
    instead of a forward difference (`stats.exactCuts`; `exactCutsForward` where none fits).
  - **The rows.** With f = T4 + R about the leaf's centre, each row is
    l_i(f) = f(x_i) − P(f)(x_i) = A_i·q + l_i(R). Its piece's patch is Σ_j card_j·d_j(f), so
    l_i(R) is a weighted sum of R at x_i and at every node of the piece's data, and
    |l_i(R)| ≤ ε_i·K·L⁵, ε_i from Sard's kernels at run time (`sardBound()`: each kernel's L¹
    norm bounded through its Bernstein coefficients, an upper bound, within 0.3 % of the
    quadrature, `bernstein_sard.py`). The row's bound becomes b_i + ε_i·K·L⁵. A row through a
    parent piece whose data is not exact is dropped.
  - **The parts.** On a piece or a slab T the error is c·q + R − Σ_j card_j·d_j(R), so it is
    within the certificate's bound on c·q plus ε_T·K·L⁵, where
    ε_T = max over T's corners |x − c|₁⁵/120 + max_m Σ_j ε_j·|b_jm(T)|. Here b_jm(T) are
    card_j's degree-4 Bernstein coefficients on T and ε_j the data functional's Sard bound.
  - **K** is taken over the box of every node the leaf's functionals read and the leaf itself.
    Where that is unknown, over the leaf's own pieces' nodes only, without the parent's rows.
  - **Acceptance.** The leaf is accepted when the bound, with (1 + N)·B for noise, is within τ
    (not τ_L: the remainder is in the bound). Rule E and the look-ahead veto do not apply. Every
    acceptance is counted: `stats.accepted`, `certified`, `clipCertified`, and `clipUncertified`
    (`clipInexact`, `clipUnknown`: why). A clipped leaf with no piece claims no value and
    counts as certified.
  - **Across the domain's boundary**, K bounds the 5th derivatives of a smooth extension of
    the field (the formula continued past the curve). A clipped leaf's box crosses the
    boundary, and Sard's lines from the leaf's centre (x, then y) may leave the domain. A K
    that reads null on boxes crossing the boundary leaves those leaves uncertified.
- **K per partial: one-axis leaves under K** (`docs/proofs/aniso_k/`). `smoothness` may give
  six bounds [K50, K41, K32, K23, K14, K05], K_ab ≥ |∂x^a∂y^b f| (section 1). K, their
  largest, is what everything else reads: the tables, τ_L, the stencils, the noise tests. A
  leaf whose K (over its support) is per partial may be split in one axis, with the field's
  hint or without it. Under a single K a build is as before, bit for bit: one-axis splits stay
  off there, for the reason below.
  - **The bound, weighted.** In Sard's representation (x then y) every kernel reads one
    partial: the rows ∂x⁵, G_i ∂x^i∂y^(5−i) at x = c_x; y then x the mirror. Each is within its
    own K_ab on the box, and in leaf units z = (p − c)/L every 5th partial scales by L⁵ alike,
    so |l(R)| ≤ K·L⁵·(κ50·Σ‖H_row‖₁ + Σ_i κ_(i,5−i)·‖G_i‖₁), κ = K_ab/K, the less of both
    orders (`sardBound(…, kappa)`; a zero weight drops its kernel). Taylor's term on a part T
    becomes Σ_a C(5, a)·|dx|^a·|dy|^(5−a)·κ_(a,5−a)/120 (`taylorBound()`), with the largest
    |dx| and the largest |dy| over T's corners (each convex; the mixed monomials are not).
    With every κ = 1 both are the single-K bounds. `per_partial.py` checks it on the one-axis
    configurations of `stretched.py` (aspects 1 to 256) for x-only, geometric, isotropic,
    y-only and nearly x-only profiles: the bound is 1.0000 to 1.0020 times the quadrature of
    the same weighted kernels over 860 functionals; end to end the certificate holds on random
    quintics with exact K_ab (true error at most 1.000 of the bound); the JS bounds match the
    Python port to 4e-16.
  - **The fit first, on the unit square** (`unit_fit.py`). A leaf W × H (coordinates) maps to
    the unit square by u = (x − c_x)/W, v = (y − c_y)/H. There ∂u^a∂v^b = W^a·H^b·∂x^a∂y^b, so
    the leaf is a unit square under the single K r = max_ab K_ab·W^a·H^b with weights
    κ̃_ab = K_ab·W^a·H^b/r (`Smoothness.unit()`). The patches are affine-invariant, and its
    stencils are exact on quartics, so the fan's error on each quartic u^(4−q)v^q is within
    FIT_SUP[q] as on a square, and the fit's coefficients are within β_q·r of the Taylor
    quartic's, Taylor's term per partial Σ_a C(5, a)·|u|^a·|v|^(5−a)·κ̃_(a,5−a)/120. The
    remainder's share of the true error is bounded at run time (`#fitTail()`, computed only
    where the rest of the bound passes), the less of two bounds, its own pieces only:
    - per piece as the clipped certificate bounds a part (`#partSard()`: Taylor's term at the
      piece's corners plus the cardinal patches' Bernstein coefficients times each datum's
      weighted Sard bound);
    - against a model (`#tailOf()`): the same fan with one stencil at every vertex at SPACING
      times the sides (c0, c1, c2, or one-sided in any of the 4 orientations), its nodes inside
      the extent. At q the error's remainder share is R(q) − Σ_j card_j(q)·d_j(R) =
      [R(q) − Σ_j card_j(q)·m_j(R)] + Σ_j card_j(q)·(m_j − d_j)(R), m_j the model's datum. The
      first is the model's, within MODEL_T·r (proved, `sard_t_sup.py`; on the unit square the
      model is the tables'). Each m_j − d_j is exact on quartics and small (both estimate the
      same derivative): within its weighted Sard bound, weighted by card_j's Bernstein
      coefficients on the piece. This is about as tight as the table where the data is close
      to the model, which `#partSard()` is not: its Taylor term alone reaches 1/120 per K·L⁵
      at a corner.
    A run-time leaf (stretched, or a square not in the tables' model) whose fan's sides are
    split to quarters at most, its own data exact on quartics, is accepted on that bound
    (`fitBound()` with r, the weights and the tail), K over the box within 3/2 sides of its
    centre per axis: everything the fit reads (FIT_POINTS, its vertices' stencil nodes) and
    the segments and Sard's lines from the centre to them. No aspect enters: the bound holds
    at any W/H, so the aspects the builder produces need no bound. `unit_fit.py` checks it at
    aspects 1/16 to 16:
    - (a) FIT_SUP on all 81 fans;
    - (b) the true-error functionals' weighted Sard kernels by quadrature, with random
      stencils per vertex and axis (c0, c1, c2, o1, o2, at SPACING times the side or up to 8
      times finer), five profiles: within the run-time tail;
    - (c) end to end on random quintics with exact K_ab, all FIT_POINTS known or a random 15
      or more;
    - (d) the JS against the port;
    - (e) the models: their whole functionals by quadrature within MODEL_T·r on the rectangle,
      each datum less the model's within its weighted Sard bound.
  - **δ_T assumes alike stencils.** (b) also measures the tabled δ_T·r on the builder's
    layouts: it holds where they are all one kind at one spacing (`sard_fixed.py`'s model),
    not where one-sided stencils mix spacings (up to 1.848 times it on squares, 1.432 at
    aspect 1/4; the 1-D extremal fields reach at most 0.130 of it, `unit_fit.out`).
    Hence `#tabled()` (above) and the model tail.
  - **Run time, where the fit fails.** A leaf that is not a square, or a one-axis child, or a
    square not in the tables' model, the fit not passing, is decided as a clipped leaf under K
    (above): its rows and parts take the weighted run-time bounds, with the box's own κ. The
    run-time bound assumes no square: each kernel runs on its own nodes, so
    a w × h leaf's terms carry w⁵, h⁵ and w^i·h^(5−i) from the geometry itself (`stretched.py`:
    aspects 1 to 1024, 1.000 to 1.007 times the quadrature, true error at most 0.85 of the
    bound). SARD_DELTA would hold only with the long side (`stretched.py` (c): the short side
    fails by up to 10¹⁵), and squares keep it.
  - **Why a single K cannot pay.** It bounds ∂y⁵ as it bounds ∂x⁵. Along the long side the
    1-D kernel has its own nonzero L¹ norm, so a leaf h long carries K·h⁵ whatever its width: a
    one-axis leaf is accepted only where a square of side h would be too (5.7 a). Measured with
    the hint forced on (7.13): 1.00 to 1.065× the square build's evaluations. Per partial, a
    front across x has K05 = 0 (or small), and a leaf long in y keeps only K50·w⁵ and the mixed
    terms: narrowing it in x certifies it.
  - **The axis choice.** `axes()` (3.12) reads the quartic error; under K its cost model takes
    each depth's tolerance as τ less the remainder Σ K_ab·w^a·h^b (its largest term). Where the
    children of the split it asks for would keep less than half the tolerance after their
    remainder, the split leaving the least remainder is taken, one axis before both on a tie
    (`#remainderAxes()`). Without that rule the first prototype (scalar K, 7.13) never ended on
    steep: tall children near the front failed on K·h⁵, and every column was split in x down
    to the grid floor (8 grid units) before y was split at all, exponentially many leaves,
    each with a clipped bound over hundreds of side vertices (0.2 to 0.7 s). It also takes a
    y-only field (the 1-D projection planes) into y splits, where the quartic model of an
    untrusted leaf asks for both.
  - **The start depth** per partial is the shallowest at which a start cell can be finished by
    one-axis splits: the less of K50·w⁵ (what splits in y alone leave) and K05·h⁵ (in x alone)
    takes at most half the tolerance. A field varying in one axis starts at depth 2.
  - **Cost.** A run-time bound per leaf costs CPU (the clipped certificate's LP and Sard
    kernels). Sard bounds are kept by their inputs' bits: leaves of one shape and fan share
    them exactly (99.8 % repeat on wave1d), and the weights are rounded up to 30 significant
    bits (`weightUp()`) so the same proportions give the same key. That cuts the time by a
    third to a half, and speeds up single-K builds with clipped leaves as well (7.15). (Rounded
    up to a multiple of 2⁻³⁰, as first, a weight that is 0 but for rounding, 1e-17 from a
    rotated frame, became 2⁻³⁰, which cost about 4 times the evaluations in a rotated-frame
    prototype. On the 7 per-partial cases compared the two give the same builds.)
    - **Kept per layout.** What the run-time bounds compute from the leaf's geometry and its
      vertices' stencils is kept per layout, in the leaf's units: its pieces' corners less its
      centre over its sides, per vertex each axis's stencil and cell side over the leaf's, and
      the weights (`#layoutKey()`, `#cornerKey()`). Kept so: the fit's tail (with which models
      are inside the extent), each piece's data functionals' Sard bounds and each row's
      (`#pieceEps()`, `#rowSard()`), the box of the leaf's own nodes, the clipped
      certificate's basis patches and Bernstein coefficients per piece shape (CLIP_PIECES),
      the cardinal patches' coefficients per part (PART_COEFS), and the corner functionals per
      vertex slot. The grid is dyadic and the leaves' sides powers of 2, so the leaf's units
      are exact and the patches read differences alone: a layout at another place gives the
      same bits, and the same at another scale where the result is in the leaf's units (the
      tail; the Sard bounds of gradients are not, so their keys hold the sides). The builds
      are bit for bit those without the caches (checked on 14 cases, both K modes). Most
      leaves hit: on steepdiag .01 the tail 99.9 %, the pieces' Sard bounds 96 %, the
      certificate's pieces 99.8 %.
    - **Sure failures without the parent's data** (`#surelyFails()`). The certificate fails
      where its pieces' own share of the remainder (`#ownRemainder()`) is above the tolerance.
      That share with K over the box of the leaf's own nodes alone is at most it (each K_ab
      there is at most the certificate's box's, and the share grows with each). So where it is
      above the tolerance (a margin of 2⁻²⁰ for the weights' rounding), the parent's pieces
      are not gathered (`#clipData()`): the leaf fails as before, after the same checks and
      noise test. Kept per layout. On osc2 .003 these are 40,466 of the squares that split.
  - **Measured** (7.15). Fronts in one axis take 30 to 125 times fewer evaluations than the
    single-K build, and 4 to 6 times fewer than the uncertified build with the hint, with less
    CPU than either. steepdiag (a front at 17° to the y axis, K_ab = K·.3^b) takes 0.45 to
    0.66× the evaluations at 1.5 to 2.4× the CPU. osc2, kinky and bumps (near-isotropic or
    single K) are unchanged. On DistortionField's 1-D planes, 3857>ground takes 0.63× and
    3031>3857@source 0.51×, every leaf certified.
- **Not included.** A lattice reconstruction (values derived by tensor quartic interpolation
  from a coarser lattice, error 0.0283·K·H⁵ from `lag.py`) was prototyped and dropped. Its
  charge on every leaf (35/512·τ) cost more than the samples it saved on most fields (1.73× HEAD
  in total against 1.33× without it).
- **DistortionField's provable K (`geo/distortion_smoothness.js`, `docs/proofs/projk/`).** With
  `{smoothness: true}`, a DistortionField bounds its own exact field's 5th partials over a box.
  - **The method.** Every supported projection's area element has a closed form: latitude-only
    for 3857, 4326, ground, 3035 and 3031; conformal on the sphere for PEIRCE and Triptychial.
    Each plane's inverse is analytic: tanh, sin, an ODE in a polynomial of (x, y) for 3035 and
    3031, and η = e^{−iπ/4}·cn(v, 1/√2) = theta quotients for the Peirce planes.
    - A Mercator plane against a Peirce projection is harmonic, Re of
      ½·Σ log(e^{iz/a} − r_k), so K = ½a⁻⁵·Σ|q·A₄(q)|/|1 − q|⁵/ln2 (A₄ Eulerian), bounded over
      the box's polar sector exactly.
    - Elsewhere, degree-5 Taylor jets with interval coefficients enclose every Taylor
      coefficient at every point of a cell: outward rounding, the standard recurrences, the
      theta series with their tails bounded, and a lattice shift so that |Im z| ≤ π/2.
    - A box is covered by cached dyadic cells (box/4 to box/8 while the box is coarser than
      1/64 of the extent, box/1 to box/2 below). Coarse cells are also bounded through their
      children.
    - Singular points (Peirce's four, the poles of 3857 and 4326, the LAEA antipode), and the
      3857 source's |ψ| > π in target coordinates, give null.
    - So do the caps where `at()` is ill-conditioned: in source coordinates, within 2.92° of
      3035's antipode and 0.125° of 3031's north pole (8° and 1° before the stencil's
      fourth-order refinement, 7.14). There the stencil, mapped through the target, is off
      smoothly (up to 4e-4 at 0.25° from the antipode), which neither K nor A1 covers. The
      radii are derived from the stencil's error model and its target accuracy
      (`docs/proofs/stencil/` 4); outside, `at()` is within 1e-6 of the field
      (`docs/proofs/projk/` 4).
  - **Coverage.** All 12 projection cases of the 70. Unsupported definitions and pairs give
    null, so the build is as without K (`docs/proofs/projk/` 6).
  - **Sound and tight.** No sampled 5th difference quotient of an independent formula exceeds K:
    the unit test, max ratio 0.93. Against the offline survey, K is 0.02 to 0.5× on the
    latitude planes and about 2.4× on the Peirce planes (4.2× Triptychial target, geomeans per
    case).
  - **Builds** (`docs/proofs/projk/` 8, against 426cb5d). 0 over in every case and no new over
    in the 70. The 12 projection cases go from 1.776M to 1.786M evaluations (1.019× geomean).
    - 3031>ground 0.29×, 3857>ground 0.63×, 3035>3857@source 0.87× (the antipode's cap null).
    - The two 3035 planes 2.66×: certified everywhere, they must make K·L⁵ small on every
      leaf.
    - The Peirce planes and Triptychial certify almost nothing: the remainder's support reaches
      a singular point at the depths their leaves are accepted. They move by the stencil choice
      alone: within 2 %, except 3857>PEIRCE@source at 1.11×. Against 49ee9a7, before the fold
      fix, that case was 0.38×. Most of that gain was the stencils reading across the fold,
      which 426cb5d fixes for every build.
  - **Cost.** 0.05 to 0.9 s of K per build, 500 to 6,300 cells: 1 to 64 % of the build's time,
    the larger shares on the small builds (3031>ground, the 3035 planes), where the cold JIT
    and the coarse cells' refinement dominate. The 12 builds together: 5.2 s of K in 54.5 s.

### 3.14 Supplied boundary curves (`core/boundary_curves.js`, `docs/proofs/curves/`)

Without curves, the builder finds the domain's boundary by bisecting mesh edges (3.7). A leaf
the boundary crosses is accepted only once its chords follow the boundary to within half a
resolution unit (straying, bulges). On Triptychial target that is about 90 % of the
evaluations (7.11). With `field.boundary()` (section 1):

1. **Sampling, once, before any leaf is decided.** Each curve becomes a polyline in grid
   coordinates. The allowance a(x, y) is a quarter resolution unit in every direction of the
   metric at that point (the metric taken at an infinite value, the finest), and at least one
   grid unit.
   - **With `bend`: a certified march.** A chord [ta, tb] is accepted when its sagitta bound
     s = M·(tb − ta)²/8, in grid units, is within the allowance at both ends. M is the bend
     bound, and the bound is Peano's: |p − chord| ≤ M(t − ta)(tb − t)/2. A chord is also
     accepted when it lies outside the build rectangle, even widened by s.
     - No chord crosses a break: a step that would is cut short at it. A polygon such as the
       image of a rectangle's four edges is thus certified with a bound per side, and its
       corners are vertices.
     - The first step is 1/64 of the range. After each chord, the step is scaled by
       0.9·√(a/s), at most ×2, so vertices end up near the largest spacing that passes.
     - Every vertex is a curve evaluation.
     - `stats.curves.band` is the largest accepted s: the polyline and the curve are within
       that distance of each other.
     - A null point inside the range contradicts the bound. The curve then falls back to the
       uncertified sampling.
   - **Without `bend`: a heuristic.** 256 + 1 starting parameters (plus `breaks`). A chord is
     kept when its parameter midpoint is within the allowance of it; otherwise it is halved.
     Runs of null parameters end a piece; their ends are found by bisection in t.
2. **Side probes.** At 1/2, 1/4 and 3/4 of each piece, two points four allowances off a
   chord's midpoint, one on each side, are evaluated (kind `boundary`). The first pair that
   reads defined on one side and undefined on the other decides:
   - it confirms the given `inside`, or drops a piece that contradicts it;
   - without `inside`, it gives the side, and a piece no pair decides is dropped.
   Each polyline is stored with the domain on its left.
3. **Cuts.** The EdgeCutter takes a mesh edge's crossing with the polylines as its cut point,
   with no bisection (`stats.curveCuts`).
   - The cut's gradient comes from one-sided 4th-order stencils on the defined side, at
     size/8, halving down to one grid unit. The equivalent step 2s/Σ|w| is stored for the
     gradient budget.
   - Where no stencil fits, a forward difference is used, as on a bisected cut
     (`stats.curveCutsForward`; 0 on both measured pairs).
4. **Curve leaves.** A leaf the polylines cross, with no jump chord, is a *curve leaf*. It is
   decided on its clipped bound (3.6) and is never split to follow the boundary: straying,
   bulges and the veto do not apply to it. Two parts of the leaf are not covered by its fan's
   pieces:
   - **Beyond a chord.** In a fan triangle T, the curve can bulge past the chord between T's
     two cuts. The region at() keeps there lies within the *slab* T ∩ {0 ≤ s ≤ d}, s being
     the distance past the chord. d is the largest s over the polyline's points in T and the
     corners of T that at() keeps (a linear function peaks at a polygon's vertex). The chord
     piece's polynomial, extrapolated, covers the slab. `clippedBound()` includes the slab's
     triangles in that piece's error estimate (`stats.curveExtensions`).
   - **Triangles with no piece.** The leaf fails when the polyline enters such a triangle
     deeper than half a unit (`curveCoverageFails`). It also fails when a boundary piece's
     data point is undefined (`curveInteriorFails`).
   - Under the smoothness given (3.13), a curve leaf is certified by K on the same bound, its
     slabs included, where its pieces' data are exact on quartics and K is known on its box
     (*clipped under K*). Curve cuts already take quartic-exact stencils.
5. **Query.** `at()` on a curve leaf first decides the side, then takes the piece holding the
   point, or else the slab triangle beyond a chord.
   - **The side.** It is read at the nearest point of the polyline's parts in the leaf: the
     segment's own side, or at a vertex the wedge rule (inside iff left of both segments at a
     convex vertex, of either at a reflex one).
   - **Why that is exact.** The segment from the point to that nearest point lies in the
     convex leaf and crosses no other part, so it stays in one region
     (`docs/proofs/curves/` §5).
   - **The data behind it.** The leaf-relative clip of each part is computed once when the
     surface is decoded (Float64, six values per part).
   - **Leaves with more than 8 parts** also get a G × G grid of cells, G a power of 2 from 4 to
     32 (about two cells per part). A cell no part meets lies in one region, so its side is
     stored. In a cell some part meets, the nearest point is sought among those parts, clipped
     to the cell. That is the same argument with the cell as the convex region.

### 3.15 Stored data: Float64 (format v5)

Every acceptance path certifies the surface in Float64. Up to v4 `#pack()` then stored it in
Float32 with no charge. The rounding was relative to |f|, so an offset broke the guarantee:
`waves` at τ = 10⁻⁴ plus 10⁴ was off by up to 4.87 τ; a projected x in metres over a continent at
τ = 0.1 m, by 1.17 τ (7.17). Since v5 the data is stored as certified: vertices, off-grid points
(positions too) and centres in Float64, and `at()`'s per-piece table in Float64. `at()` then
evaluates the certified polynomial itself. What remains is its own Float64 rounding: the point's
normalization, the barycentrics, the Bernstein sum. That was so in every version, and is the
"round-off included" of 4.1.

- **What was tried first: certify the Float32 data.** A storage charge ρ bounded |stored −
  certified| per piece and was subtracted from τ at decide time. It covered Bernstein control
  differences per channel, off-grid geometry, chord extensions re-expressed over their slabs, and
  `at()`'s rounding. Values were stored as Float32 pairs relative to an offset, gradients in one
  Float32 (pairs where a leaf needed them), and centres as Float32 residuals from Farin's
  prediction. It was sound and 35% smaller than Float64, but it changed decisions where the
  certified pieces are slivers. On triptychial (τ .003, no K) a coarse leaf's fan to fine
  neighbours has triangles 2·10⁶ grid units long and 8 wide. Their control nets span thousands,
  so the Float32 centre and gradients alone cost up to 1.4 τ and 0.43 τ. Such leaves failed and
  went unresolved: source 54,963 → 32,673 evaluations, with 2.4% of the field null (0 over).
- **Why Float64 and not the charge.** Measured on the same fields (7.17):
  - builds 4–14% faster, with no charge to compute;
  - `at()` as fast: random points within 3 ns (8 ns slower on projected x at 0.1 m), a grid's
    row-major sweep equal;
  - evaluations identical to v4's everywhere;
  - 0 over at offsets to 10⁶ and on projected x at 0.1 m and 0.01 m.

  It costs 55% more bytes than the charged layout (80% more than v4's Float32), and about 50%
  more held at run time. A mixed layout (values Float64, gradients and centres Float32, charged)
  has the charged layout's size, since a Float32 pair is 8 bytes, and the same charge, since the
  slivers' cost is in the centres and gradients. So it keeps the same lost leaves.
- **at()'s piece test.** `at()` takes the first piece whose barycentrics are all ≥ −2⁻⁴⁰
  (`SELECT`: rounding). Only where none is, it takes the first within 10⁻⁶ (`LOOSE`: past a cut,
  extrapolated as before). The polynomial of a sliver extrapolated by 10⁻⁶ in a barycentric can be
  far off when its controls span thousands, so a piece that holds the point is preferred.

### 3.16 Order-4 acceptance (`core/surface_builder.js`, `docs/proofs/k_clip/sard_t_sup.py` at ORDER=4)

The certificates of 3.13 charge the quintic remainder: K5·L⁵ with K5 over the box within 5 sides
of the leaf's centre (the tables), or within 3/2 sides (run time). Near a singular point that
box reaches it long before the leaf's own error is large, and K5 is null or huge there. A cubic
fan is exact on cubics, so its error is also bounded by the 4th partials over what it reads:
its data's stencil nodes, one side beyond the leaf at most. Where the field gives that bound
too, `smoothness = {4: K4, 5: K5}` (section 1), a leaf is first tried on it.

- **The bound.** For f with every 4th partial within K4 on the leaf grown by one side each way
  (clamped to the extent; x periodic unclamped), the error is within C·K4·L⁴, L the longer side
  in coordinates. C is per leaf layout (`#layoutKey()`, 3.13), computed at run time
  (`#order4Const()`), the less of:
  - each piece's own: Taylor's |q − c|₁⁴/4! at its corners (convex), plus Σ_j |card_j(q)|·
    sard4(d_j), by card_j's Bernstein coefficients on the piece (sard4: `sardBound4()`, the
    run-time Sard bound of 3.13 at order 4, `bernstein_sard.py` with ORDER=4, matched to 1e-16);
  - per model inside the extent (`#tailOf()`'s split at order 4): MODEL_T4 plus
    Σ_j |card_j(q)|·sard4(m_j − d_j). MODEL_T4 = [.012, .012, .012, .028] (c0, c1, c2,
    one-sided) is proved by `sard_t_sup.py` at ORDER=4 over all 108 classes
    (`sard_t_sup_o4.out`: sampled maxima .0094, .0068, .0061, .0250).
  It is taken in the leaf's unit square, so it holds at any aspect, and it is kept per layout
  and the mask of models inside the extent. A uniform layout gives MODEL_T4 exactly; mixed ones
  are about .014 on triptychial (a vertex estimated for a finer cell).
- **The test.** A plain leaf (no chord, its parent's or its own, no curve, not one-axis, checked,
  not blind, not noise-limited, its fan's sides split to quarters at most) whose data is all
  stencils' (a layout key; forward differences, cut points and steady() data have none) is
  accepted, certified, where v = C·K4·L⁴ < τ and v + B(σ) ≤ τ (B as everywhere, free σ or the
  noise estimate). Nothing else is asked: no K5, no fit, no certificate. Every other leaf, and
  one that fails, is decided by 3.13 as before, K5 asked only then.
- **K4 asked with what it would take.** The function form is called as (box, need, cell): box
  the grown leaf, need = τ/(C·L⁴) the K4 that would pass, cell the leaf's sides. A caller may
  stop refining once its bound is within need, or once it cannot get there. A number is a
  constant K4. A K4 that is not true voids the proof, as a false K5 does (5.4).
- **DistortionField's K4** (`geo/distortion_smoothness.js` `refined()`). The same interval jets
  as its K5 at order 4 (the Mercator–Peirce closed form with A₃; the latitude models where the
  field is y-only; null where no order-4 model is derived: 3031>ground, 3035>3857,
  3857>3035@source in the unit test's set). Refinement, each step only where the last is above need: the box's bound;
  the model's least value (a point enclosure's lower end) at the box's centre and corners, any
  above need ends it (no cover can pass); the leaf-sized cells, then 2 × 2 and 4 × 4 splits,
  each stopping at its first cell above need, a cell taken as the less of its own and its
  parent's enclosure, and not computed where its parent passes. Cells are cached by size and
  index, least values by point. The unit test checks K4 against sampled 4th differences.
- **The runtime default.** A square whose tables' K5 (5 sides about the centre) is null was
  decided without K, uncertified, before (3.13). It now goes to the run-time certificate, which
  asks K5 only over what its functionals read (3/2 sides). So the only uncertified leaves under
  K are the chord, curve and unknown-K ones of 3.13.
- **Measured** (7.18). On triptychial at τ .003, 0 over: target 84,117 evaluations against
  234,174 certified without order 4 (no K: 48,015), with 90 % of the accepted area certified.

## 4. The guarantee

### 4.1 Statement

For every point where the surface is defined, |s(x) − f(x)| ≤ τ, where f is the field *as
evaluated* (its round-off included), to leading order (the quartic certificate, plus the
remainder term of 4.2), under assumptions A1 to A3 and K5, on the trusted and clipped paths. Rule
E's path holds under its stated margin assumption. The regions the surface reports (4.3) are
excluded. The surface is stored as certified, in Float64 (v5, 3.15).

**Per path [C, T]** (constants §3, §4, §8; quartic, noise 0; with noise, Lemma R adds the c·B
charges of 3.9, which each test already includes):

| Acceptance path | Certified error | Class covered |
|---|---|---|
| prediction, 16·predicted > τ | ≤ 0.9999 τ | 45 configurations (all, through the gauge) |
| prediction, 16·predicted ≤ τ | ≤ 0.233 τ | same |
| veto, vertices only | ≤ 0.9996 τ | same |
| veto, 24 points | ≤ 0.942 τ plain (ρ 1.178 / 1.25); ≤ τ with outer-side splits | plain fans and outer-side splits |
| veto, inner-split fan | ≤ τ (margin 5.3 ≥ 5.27) | inner-side splits |
| clipped leaf | ≤ K ≤ τ, per piece, a posteriori | any cut without a jump, rank 5 |
| rule E, predicted to pass | quartic part ≤ 0.687 τ (0.658 plain) | **assumption** M = 2 for r^α (Lemma 2) |
| rule E, predicted to fail | quartic part ≤ 0.589 τ without an inner side split (M = 2); ≤ 0.9943 τ with one (M = 5.3) | **assumption** for r^α (Lemma 2) |

So every acceptance path is bounded by 1·τ at leading order, rule E's in its quartic part only.
The configurations enumerated have side splits at 1/2 and at quarters; eighths were not enumerated, and the
`checked()` spoke test to a finer vertex was not modelled (it only adds constraints).

### 4.2 Assumptions

1. **The start grid sees every feature.** A feature that changes no surplus at the 16 × 16 start
   grid's data points (spacing 1/64 of the extent) is missed with no flag. No evaluation-only
   method avoids this (5.1) **[T]**; **[M]** `tiny` (r = .004): error .075 at every τ.
2. **K5: a bound on the 5th derivatives** (5.4). On the stencil support |x − c|₁ ≤ 5h of every
   accepted leaf, |∂⁵f| ≤ K5. With η = K5·h⁵/τ, the accepted error is ≤ (κ + 0.07·η)·τ, κ the path's
   certified quartic constant. The builder does not check it. On a field with the anisotropic
   hint, on a one-axis leaf w × L (3.12)
   h is its long side L: the unchecked part is c_Γ·K5·L⁵, and a bump of half-side about L/32
   between its sample levels goes unseen, so where η is large the guarantee is materially weaker
   than on squares of side w (on steep at τ = .001, a 57 τ bump within the field's own K5: 5.7).
   With a single K given this cannot be bought back on long leaves: K bounds the long side's
   5th derivative too, so a one-axis leaf's certified remainder is still K·h⁵ in its long side
   h, and one-axis splits stay off. With K per partial it is bought back where the field says
   so: the long side's partial K05 (or K50) is the field's own claim, and each kernel is
   bounded with its own (3.13, *K per partial*).
3. **A1: the σ estimate.** |n| ≤ 2σ on the leaf's samples; a lower estimate of a supremum (2σ
   covers about 95 % of Gaussian samples; uniform noise is 1.73σ). The global noise term makes the
   same assumption.
4. **A3: the linear Λ bound** beyond the six computed configurations.
5. **Rule E's margin** M = 2 (5.3 on inner-split fans) on untrusted leaves, for the r^α class
   (5.6). M = 2 holds on 26 of 28 traced leaves at distance ≥ 10 leaf sizes from the singular point.
   Their quartic part is certified (4.1).
6. **Gradient budget.** The vertex data error is within τ/8 (stencil gaps, `jumped`'s 3/4).
7. **Continuity up to the build rectangle's edge.** The field on the rectangle's boundary equals
   its limit from inside, unless the field reports a null or a jump there. A zero-width offset on the
   edge line is consistent with every edge sample and invisible to interior ones (the fooling
   argument of 5.1 along a line). It is the field's duty: DistortionField meets it (7.4, 1353cfd).
   A generic builder check was measured and rejected: with the field fix reverted it caught the
   PEIRCE@source over, but added about 136–272 evaluations to every build and 3–4× on PEIRCE@source.

**With the smoothness given (3.13).** On every leaf where K is known and no chord crosses, and on
every clipped leaf certified under K (its pieces' data exact on quartics), assumptions 1 and 2
are no longer assumptions about the field beyond the input:

- **1 becomes a consequence.** A feature between the start grid's samples is part of the
  remainder R, which K bounds on every leaf, start cells included. A field that hides a bump
  there has a K at least as large as the bump requires, and that K forces the leaves small
  enough to see it (`tiny`: 0 over at every τ, 7.10).
- **2 is the input**, applied with the certified constants rather than to leading order: the
  0.07·η term becomes (D + δ_T)·K·L⁵, taken off each leaf's tolerance (on a clipped leaf,
  ε_i·K·L⁵ added to each row's bound and ε_T·K·L⁵ to each part's, 3.13).
- **5 (rule E) is not used**, and **6 (gradient budget)** is inside the certificate: the
  stencils are among the functionals the remainder tables (and a clipped leaf's run-time
  bounds) cover.
- **3, 4 and 7 remain:** noise is still A1's, and continuity at the extent's edge is still the
  field's duty, though a finite K on a box covering the edge implies it there.
- **DistortionField's own K** (`{smoothness: true}`, 3.13) is a theorem about the exact field,
  given one more assumption: L, that `Math`'s elementary functions are within 4 ulps (V8's are
  within 1). What `at()` adds to the exact field is the stencil's truncation (refined to fourth
  order where the second-order bound exceeds 1e-8, `docs/proofs/stencil/` 3), PROJ's polynomial
  approximation of Peirce's elliptic integral and the edge extrapolation (measured p99 2e-6,
  `docs/proofs/projk/` 7). K does not bound it. It is evaluation error, covered by A1 like any
  other noise. The exception is near the target's singular point in source coordinates, where
  that error is smooth and up to 4e-4 (0.52 before the refinement) at 0.25° from 3035's
  antipode, or 2.9e-4 within 0.09° of 3031's north pole; K is null there. A K that bounds the exact field but not that error is the right input: the
  certificate's remainder is the smooth part's, and the noise terms are charged separately.

**With supplied boundary curves (3.14).** These replace the boundary bisection of 3.7 on the
leaves the curves cross. The rest of the list applies unchanged to those leaves' values; their
pieces and slabs are bounded like any clipped leaf (3.6, assumptions 2, 4 and 6), or, under K
with their data exact on quartics, by K (3.13, clipped under K).
The proofs are in `docs/proofs/curves/`, and its section 8 lists every item.

8. **The curves are the domain's boundary (input).** `at()` is null exactly on the side the
   curves exclude, and `inside` is right. The probes check three points per piece. They also
   assume no other boundary lies within four allowances of a probed chord.
9. **The bend bound (input).** |p''| ≤ bend(ta, tb, pa, pb) on [ta, tb]. With it, the polyline
   is within `band` ≤ a quarter unit of the curve **[T]** (Peano). The allowance is taken at
   the chord's end points, which is exact for a constant metric and an assumption where the
   metric varies along a chord. DistortionField's bounds:
   - PEIRCE>3857 and Triptychial>3857 (target > source): a theorem given that the pair is conformal
     and univalent off the stated tears (Koebe; `docs/proofs/curves/` §3). The tears are
     derived for both (§3.1): the equator, and for Triptychial also its image under the
     projection's rotation, between ±45°. The earlier −60° for Triptychial was a scan artefact.
   - 3031>3857, 3857>3031 and 3857>3035: bounds on |D²F[e, e]| from the formulas, each
     checked against finite differences by `docs/proofs/curves/bends.mjs` (§10).
   - What remains assumed: that the code follows the analytic map to well within an
     allowance. PROJ's Peirce code has K 1 + 2.1e−8 too large (0.25 m; §3.1). The bounds carry
     a relative margin of 1e−9 for rounding only.
   - No bound is supplied for PEIRCE>3031, PEIRCE>3035, Triptychial>3031 and
     Triptychial>3035; §10.5 says why. The other pairs have no curve inside the target extent
     (§10.1).
10. **Without a bound,** the polyline's distance from the curve is not proved (5.10). Such
    curves and their leaves are reported as uncertified (4.3).

What is **proved** for curve leaves:

- `at()`'s side test is exact for the polyline (Float64 clip rounding aside, under 2⁻⁵² of the
  leaf's side).
- Every point `at()` keeps lies in a piece or in a slab covered by the chord piece's
  polynomial (`docs/proofs/curves/` §5, §6).

### 4.3 What is reported instead of guaranteed

- **Unresolved** (`stats.unresolved`, `unresolvedArea`): a leaf failing below the resolution or at
  the grid floor, a rough leaf, a blind sliver below the resolution. Null in `at()`.
- **Noise-limited** (`stats.noisy`, `noisyArea`, `noisyRing`): σ ≥ τ/33.8 confirmed (3.10), and its
  ring; and a clipped leaf whose noise charge (1 + N)·B alone reaches τ (3.6, `stats.clipNoisy`).
  Null in `at()`. `stats.noiseLimited` flags a field whose global noise exceeds τ/2.
- **Boundary and jump bands** within the bisection precision (1/4 unit) of the true boundary.
- **Clipped-leaf counters**: `clipChecked`, `clipFailed`, `clipBlind`, `clipNoisy`, `sliverLeaves`,
  `sliverSamples`.
- **Supplied curves** (`stats.curves`):
  - `certified`, `uncertified` and `rejected` curve pieces, and `band`, the largest certified
    chord sagitta in grid units;
  - `components`, `vertices`, `curveEvaluations` and `probeEvaluations`.
  - Per leaf: `curveLeaves`, `curveLeavesUncertified`, `curveExtensions`, `curveCoverageFails`,
    `curveInteriorFails`, `curveJumpLeaves` (crossed by a curve and a jump, so decided without
    the curve), `curveCuts` and `curveCutsForward`.
  - The boundary band is `band` on certified curves. On uncertified ones it is not bounded.

### 4.4 What is proved and what is not

- Given A1, A3 and K5, every leaf accepted on a trusted or clipped path is within τ to leading
  order **[T, C]**. Rule E's leaves are within τ given its margin **[T]** (Lemma 3), and the margin
  cannot be proved (Lemma 2).
- The noise charge on clipped leaves is computed per leaf, (1 + N)·B with N = max Σ|λ_i|/b_i, and
  covers the noise on every row it uses **[T]** (constants §8.4). A fixed charge (the former 2·B)
  cannot be shown.
- The statement is about the algorithm under these assumptions, not about f.

## 5. Optimality

Throughout, M₄ bounds the field's 4th derivatives (in the metric's coordinates), ε = τ, and A = |Ω|
is the domain's area. "Tree" means a conforming square-cell kd tree with cubic Hermite fans as in
section 2.

### 5.1 Lower bound: the fooling argument **[T]**

Let ψ be a fixed C⁴ bump supported in the open unit square, sup|ψ| = 1, M_ψ = sup|D⁴ψ|. Take any
method that only evaluates f, adaptively or not, and claims max error ≤ ε for every f with
|D⁴f| ≤ M₄.

1. Run it on f = 0, and let n be the number of points it evaluates.
2. Cut Ω into ⌊A/r²⌋ disjoint squares of side r. If n is smaller than that count, some square Q
   holds no sample.
3. f± = ±(c/2)·ψ((x − x_Q)/r) give the same value (0) at every point the method chose on f = 0, so
   it makes the same choices and returns the same output s. At the bump's peak,
   |s − c/2| + |s + c/2| ≥ c, so one of the two errors is ≥ c/2.
4. Both stay in the class when (c/2)·M_ψ/r⁴ ≤ M₄. Take c/2 = ε⁺ and r⁴ = ε·M_ψ/M₄.
5. So any such method needs

       n ≥ A/r² = c₀·A·√(M₄/ε),   c₀ = M_ψ^(−1/2).

- The constant depends on the choice of ψ; the order A·√(M₄/ε) does not.
- The bound needs r ≥ the resolution (below it nothing is required): it holds while
  ε ≥ M₄·res⁴/M_ψ.
- Localised, the same argument gives n ≳ ∫ √(M₄(x)/ε) dx for any M₄(x) roughly constant on squares
  of side r(x).
- It is also assumption 1: a bump narrower than the start grid's spacing is invisible to any
  method that has not sampled inside it.

### 5.2 Upper bound **[A]**

With exact vertex data, the patch error on a leaf of side h is ≤ C·M₄·h⁴ (cubic precision).
Stencil errors O(s⁴f⁽⁵⁾) keep this order under K5. Leaves of side h = (ε/(C·M₄))^(1/4) meet ε;
there are A/h² of them, and each costs O(1) evaluations. So the ideal tree (split exactly where a
leaf's own error exceeds ε) uses

    n = Θ(A·√(M₄/ε)),

which matches 5.1 up to a constant independent of f and ε. That the builder's tree is within a
constant of the ideal one is 5.3.

**Measured slope [M]** (final build, 7.1; evaluations at τ = .01 → .001; ε^(−1/2) predicts ×3.16
per decade):

| Field | Ratio per decade | Exponent |
|---|---|---|
| bumps | ×2.10 | −0.32 |
| logsing | ×1.95 | −0.29 |
| gridsing | ×1.87 | −0.27 |
| steep | ×3.00 | −0.48 |
| osc2 | ×2.91 | −0.46 |

The smaller exponents are pre-asymptotic: data shared with the start grid is a fixed cost.

### 5.3 The sandwich **[C, A]** (constants §4)

Let T*(t) be the minimal tree whose leaves have their own error e ≤ t (e in the fan the leaf has).
Errors in the max norm do not add across leaves, so T*(t) is contained in every tree whose leaves
all meet t. Setting: leading order (quartic fields, exact stencil data), trusted rates, no chords
or noise, the veto's gates passing.

- **Accept side.** Every leaf of T has e ≤ κ_acc·τ with
  κ_acc = max(0.9999, 0.9996, 0.942, ≤ 1) ≤ 1 (4.1). So T ⊇ T*(τ): T is admissible.
- **Split side.** A leaf with e ≤ τ/1.8 has residual ≤ (32/27)·e < τ and spokes ≤ 1.25·e < τ, so it
  can fail only on its prediction. Then S > τ/(1.8·rate) ≥ 4.44τ; since m ≤ e ≤ S/8 the drop test
  passes, 1.25·m ≤ τ, and 2.75·m_v ≤ τ or the interior is read. So it is kept. On an inner-split
  fan the same holds with e ≤ τ/5.3.

Hence

    T*(τ) ⊆ T ⊆ T*(τ/1.8)      (inner-split fans: T*(τ/5.3)),

and with |T*(t)| ∝ t^(−1/2), |T*(τ)| ≤ |T| ≤ √1.8·|T*(τ)| = **1.34·|T*(τ)|** leaves.

Before the fix: T*(2.11τ) ⊆ T ⊆ T*(τ/1.25) in the plain fan, so T was smaller (down to
|T*(τ)|/1.45) but not admissible.

**What is not proved.** Errors are not intrinsic: a leaf's fan depends on its neighbours, which
the re-decide passes handle only partly. The rate is clamped to [1/16, 1], so a leaf with no
history over-predicts by up to 16×; the veto bounds that. Untrusted leaves (rate > 1/8) and
inner-split fans are outside the 1.34 bound.

**Against axis-aligned kd meshes [C, A].** For a field with the anisotropic hint (one-axis splits, 3.12) the comparison class is
the dyadic kd meshes (cells split in x, y or both). Let N*_kd(t) be the fewest leaves of such a
mesh whose leaves all have e ≤ t. There is no least admissible kd tree (the axes are a choice),
so the sandwich takes this form:

- **Accept side [C].** Every leaf of T has e ≤ τ on every path, at any aspect: the XY family's
  constants above, and the one-axis family's measured acceptance (3.12; sup ≤ τ over the 54
  configurations, cheap set and 24-point fallback alike).
- **Split side [C].** A one-axis child that fails has e > τ/5.3: its measurement m ≤ e exceeds
  τ/M with M ≤ 5.3 (≤ 3.35 on the cheap set, 2.8 on a plain fan), or its residual or spokes
  exceed τ, which needs e > τ/1.25. A quad child fails as above (e > τ/1.8 on a trusted rate,
  τ/5.3 on an inner-split fan).
- **The axes [A].** On a trusted rate, in the separable quartic model, `cheapest()` is the least
  cost over all kd subtrees whose leaves meet their margins; the split in both axes, HEAD's tree,
  is one of its policies, so within the model it never costs more than the square tree. The
  dominance gate only turns one-axis picks into XY.

Hence, leading order, trusted rates, no chords or noise:

    N*_kd(τ) ≤ |T| ≤ C·N*_kd(τ/5.3),   C ≤ √2 (dyadic rounding of the aspect),

and, with N*_kd(t) ∝ t^(−1/2) on a fixed quartic form, |T| ≤ √2·√5.3·N*_kd(τ) ≈ 3.3·N*_kd(τ)
leaves; in evaluations a further COST_ONE/COST_QUAD = 1.16. On a plain fan (no inner split)
the factor is √2·√3.35 ≈ 2.6. Untrusted leaves are outside it, as above: a wrong one-axis choice
there costs at most a level of one-axis nodes (the children must still fail), not a bounded
factor ≤ 1.05.

**Measured [M]** (7.9): no case of the 85 costs more than 1.018× the square tree except noisy4
.001 (1.151×, no one-axis split at all: its noise is drawn in call order, so extra samples change
the field), and the 1-D fields fall to 0.28 to 1.0×.

The class is axis-aligned. Against general anisotropic triangulations the orientation blocks it
(5.7 c): a rotated front (steepdiag) gains only 0.93×.

### 5.4 The K5 remainder, and why some such assumption is unavoidable (constants §5, §8.2)

The certificates are for the quartic part. The remainder needs a hypothesis on f:

- **No relative bound [C].** Over degrees 4 and 5 with the code's stencils, the sup of the true
  error over what the checks admit is 132.6 τ (c0), 95.0 (c1), 95.4 (c2) for the prediction, ∞
  when spokes are unread, and 2.13 to 5.33 for the 24-point veto.
- **The rate history does not help [C].** Adding the two-generation history to the LP brings the
  sup down to 1.55 to 1.95 (for assumed decay ρ of 16 to 64), but the margin needed to bring it
  to 1 is 6.07 for one grandparent placement and > 16 for another. Quintic convergence (1/32) is
  clamped to 1/16 and looks quartic; quintic modes vanish on all coarse-level samples.
- **No finite sample can [T].** Without any bound on f, a bump placed between the samples (5.1)
  changes the error by any amount and no sample sees it. So every certificate from finitely many
  evaluations rests on a hypothesis about f between them. The quartic certificate assumes
  ∂⁵f = 0; K5 is the weakest form of that the LP can carry. Lemma 2 (5.6) is the same fact for
  r^α corners.

**Stated assumption.** On the stencil support |x − c|₁ ≤ 5h of every accepted leaf, every 5th
partial satisfies |∂⁵f| ≤ K5; η := K5·h⁵/τ. Each sampled functional moves by at most δ_j·K5
(surplus 0.74; residual, spokes and look-ahead ≤ 0.05) and the true error by 0.04·K5. The LP with
the bounds so inflated gives **sup ≈ κ + 0.07·η** (plain fan, c0 stencils): at η = 0.1 the fixed
prediction goes 0.982 → 0.989 and the 24-point veto 0.942 → 0.949. The guarantee is therefore

    (κ + 0.07·η)·τ = κ·τ + 0.07·K5·h⁵.

The rate checks do not enforce η ≪ 1. η → 0 as h → 0 wherever the quartic part does not vanish;
where it does, the worst configurations (0.9999) have no slack. Certifying against 1 − 0.07·η_max
was recommended and is not implemented.

### 5.5 Noise

- **Lower limit [T].** If f's samples carry independent noise of size a, two fields within ±a of
  each other cannot be told apart, so no method certifies an error below about a; a Hermite fit
  certifies no better than (1 + Λ)·a.
- **Builder [T, given A1 and A3].** It accepts exactly the leaves where the path's c·B fits, and
  reports the rest. Down to σ = τ/33.8 it is optimal within the constant
  (1 + Λ_min)·NOISE_SPREAD·k ≈ 34 in σ/τ. A clipped leaf pays (1 + N)·B, its own gain over its rows
  (3.6): where N is large it can be noise-limited at a σ below τ/33.8, which is the cost of
  certifying the piece from those rows.

### 5.6 Rule E: Lemmas 1 to 3 (`exp/ruleE/proof.md`)

- **Lemma 1 [T]** (self-similarity). Near a singular corner (f ≈ r^α g(θ), α ∈ (0, 2), a
  configuration that repeats in the corner child), every error the builder samples and the true
  maximum scale by 2^(−α) per level. The rate is 2^(−α) > 1/4 > TRUST_RATE forever: the leaves are
  never trusted, and refining does not improve a sampled estimate.
- **Lemma 2 [T].** For any finite measurement set Q, sup over g of max_L|e| / max_Q|e| = ∞ on the
  r^α g(θ) class. No margin applied to measured errors certifies acceptance there without an
  assumption on g. Never accepting on a measurement costs 3 to 10× on clean fields and runs out of
  memory on Triptychial (ruleE v1, v3) **[M]**.
- **Lemma 3 [T].** With local roughness A and margin M for f̄, acceptance is provable iff
  M·m + (M + 1)·A ≤ limit: 2m + 3A ≤ limit for M = 2. Lemma R makes A = B.
- **Quartic part [C]** (constants §3.6). On the quartic class (not r^α) the margin is certified: 0.589 τ
  at M = 2 on fans without an inner side split, 0.9943 τ at M = 5.3 on all 171 configurations. So
  the inner-split fans take 5.3. Lemma 2 is untouched (no M works for every g): for r^α the
  assumption is on the margin used, 2 or 5.3.

### 5.7 Anisotropy and the class of the guarantee **[T]**, **[C]**, **[M]** (`docs/proofs/iso/`)

5.1 to 5.3 compare the builder with square-cell trees, and, for fields with the anisotropic hint (b55be19), with axis-aligned kd
meshes (5.3). Stretched or rotated cells need ~ε^(−1/4) cells on 1-D structure where squares need
ε^(−1/2) (section 8). This section says against which class "optimal" holds, why the anisotropic
gain is of another kind, and what one-axis splits cost the guarantee.

**Setting.**
- |D^k f(x)| is the largest k-th partial at x. M₄(x) = max_θ |∂_θ⁴ f(x)| and m₄(x) = min_θ |∂_θ⁴ f(x)|
  are the largest and least directional 4th derivatives.
- C(K5) = {f : |D⁵f(x)| ≤ K5(x)} is the class 4.2's K5 assumption covers. The quartic part is
  measured, not assumed, so C(K5) puts no bound on it.
- F(μ, K5) = C(K5) ∩ {|D⁴f(x)| ≤ μ(x)}.
- h_μ = (ε/μ)^(1/4) is the side at which a quartic leaf meets ε, and η = K5·h_μ⁵/ε is 5.4's η at
  that side.
- The bump is φ(t) = (1 − t²)⁵ on |t| ≤ 1 and ψ(x, y) = φ(x)·φ(y), with sup ψ = 1,
  sup|D⁴ψ| = 240 and sup|D⁵ψ| = 3840 (`docs/proofs/iso/bump2.py`). A bump a·ψ((· − c)/r) lies in a class
  when 240·a/r⁴ ≤ μ and 3840·a/r⁵ ≤ K5.
- The weights μ and K5 are **slowly varying**: within a factor 2 on the square of side 4r(x)
  around x, where r(x) is the bump radius used at x.

**Theorem 5.7.** In each part, c and C are absolute constants.

**(a) Long side [T, C].** Take a w × L leaf (w ≤ L) whose patches and checks read only points
whose coordinates along the long axis lie in a set Y, and let G be the largest gap in Y.
1. **Lower bound.** Any certificate for the leaf that reads only these points and holds on
   C(K5) must allow an error of at least K5·(G/2)⁵/3840. That depends on L through G, and not
   on w.
   - In the builder's configurations (as enumerated for the aniso3 prototype), G ≥ L/8 in all
     162 (one-axis and square families; side splits at halves and quarters), and every level lies on the L/16
     lattice (`docs/proofs/iso/ylevels.py`). So the bound is ≥ 2.5e−10·K5·L⁵.
   - An L × L square read on the same levels has the same bound.
2. **Upper bound.** The patch and every check are affine-covariant under (x, y) → (x/w, y/L).
   The patches are exact on cubics, the gradients are edge-directional, and the prototype's
   stencils have spacing per axis (`sampler.vertex(x, y, w, h)`). So in leaf units the weights
   are those of the normalized configuration (3.12), and |x − c|₁ ≤ L·|u − c|₁. Each δ_j of 5.4 is then
   at most that of the same configuration at size L, and the guarantee is
   (κ + c_Γ·η_L)·τ with η_L = K5·L⁵/τ.
   - c_Γ = 0.07 for the plain square configuration (5.4).
   - c_Γ was not computed for the one-axis family.
3. **It is not an artefact of the bound [C].** With exact data, a quintic along the long side,
   f = K5·y⁵/120, has fan error 7.45e−5·K5·L⁵ for every w: identical at w/L = 1, 1/4 and 1/16.
   Each monomial x^a·y^b errs w^a·L^b times its unit-square sup, exactly to rounding
   (`docs/proofs/iso/rect_fan.py`).

*Proof of 1.*
- Take the open gap of length G, with midpoint y*, and x_Q inside the leaf.
- Let b = a·ψ((x − x_Q)/(G/2), (y − y*)/(G/2)) with a = K5·(G/2)⁵/3840, and let f₀ be any
  quartic.
- Then f± = f₀ ± b are in C(K5), and b vanishes at every point read, since their long
  coordinates lie in Y, outside the open gap.
- So f₊ and f₋ give the same samples, the same patch and the same verdict. They differ by 2a at
  (x_Q, y*), so one of them has error ≥ a there. ∎

b reaches past the leaf in x. That does not matter for a certificate that reads only its own
leaf; for a whole tree, see (c).

*What this says about the builder.*
- The rectangle LP (`docs/proofs/aniso/model_rect.py`) certifies the quartic part only, through
  the diagonal-scaling invariance of quartics modulo cubics. The builder does not add the K5
  term. On a stretched leaf the unchecked part is therefore c_Γ·K5·L⁵, set by the long side, and
  a bump of half-side about L/32 between its sample levels goes unseen (the fooling pair, c4).
- The cost of a one-axis child is something else: COST_ONE 13.45 against COST_QUAD 11.56
  evaluations (1.16×; 1.84× with the 24 points alone). That is the measured acceptance (3.12),
  which such a child needs because its prediction is not certified (pred_B up to 32.7 τ over
  the family, `docs/proofs/aniso/out_x.jsonl`).
- The builder gains 1.0 to 12× on the 1-D fields (7.9): steep .001 0.082×, ridge .001 0.295×,
  wave1d .001 0.283×.

**(b) Class optimality [T].**
1. **Adaption [T, standard].** C(K5) and F(μ, K5) are convex and symmetric, and approximation in
   the max norm is linear. For every adaptive method with n evaluations there is a nonadaptive
   one with n evaluations and at most twice the worst-case error: the information the adaptive
   method collects at f = 0, which is step 1 of 5.1 (Bakhvalov; Gal and Micchelli; Traub,
   Wasilkowski and Woźniakowski).
   - With μ and K5 known, adaption gains at most 2 in ε, so at most √2 in n.
   - So the builder's adaptivity is not what makes it minimax. What it buys is being near
     minimax for every μ at once, without knowing μ (adaptive minimaxity).
2. **Evaluations, lower bound [T].** Any method within ε on all of F(μ, K5) needs

       n ≥ c·∫ min( √(μ/(240·ε)), (K5/(3840·ε))^(2/5) ) dx

   with c = 1/4 for constant weights.
   - *Proof.* This is 5.1 with the bump of radius r(x) = max((240ε/μ)^(1/4), (3840ε/K5)^(1/5)),
     the smallest radius at which a bump of height ε is in F.
   - **Consequence for 5.1.** 5.1's bump is in F(M₄, K5) only when r(x) is set by μ, which
     means η ≳ 1. Below that, the floor is the quintic one.
3. **Evaluations, upper bound [A, standard].** Two nonadaptive square-cell methods match it:
   - cubic Hermite on squares of side ∝ h_μ, with cubic-exact gradient stencils (no K5
     needed);
   - degree-4 local interpolation on squares of side ∝ (ε/K5)^(1/5) (no μ needed).

   Choosing the cheaper one region by region gives

       n* ≍ ∫ min( √(μ/ε), (K5/ε)^(2/5) ) dx = ∫ √(μ/ε)·min(1, η^(2/5)) dx   (up to constants).

   Both optima are isotropic. ∫(K5/ε)^(2/5) is the minimax over C(K5) alone, and over F where
   η ≲ 1.
4. **Output size [T, C].** Take any piecewise-cubic output on convex cells, of any shape and
   orientation, conforming or not. On a cell Q of diameter d its error is ≥ m₄(Q)·d⁴/3072,
   where m₄(Q) = inf over Q of m₄. So it needs

       N ≥ (4/π)·∫ √(m₄/(3072·ε)) dx

   cells, to leading order (m₄ moves by about K5·d across a cell).
   - *Proof.* Q contains a segment of length d. Take the five Chebyshev extrema t_i on it. A
     cubic has zero 4th divided difference, and f's is f⁽⁴⁾(ξ)/24, of modulus ≥ m₄(Q)/24. Since
     Σ 1/|ω′(t_i)| = 128/d⁴, max|f − p| ≥ m₄·d⁴/3072. Isodiametric: area(Q) ≤ π·d²/4. ∎
   - The bound is tight. For the isotropic quartic (x² + y²)², the best cubic error on a
     unit-area rectangle of aspect 1, 2, 4, 8, 16 is 0.0313, 0.0488, 0.141, 0.516, 2.02, which
     is (a + 1/a)²/128 exactly (`docs/proofs/iso/bestcubic.py`). No cell shape beats the square on an
     isotropic quartic.
5. **The builder against it [C].**
   - On the witness f₀ = (μ/24)·|x|⁴ (|D⁵f₀| = 0, m₄ = M₄ = μ), the plain fan errs
     0.0625·(μ/24)·h⁴, twice the best cubic on the square.
   - Leaves of ideal side are then 2.22× the bound in (4). With dyadic sides (≤ 4×) and the
     sandwich (1.34×, trusted leaves) the factor is ≤ 11.9.
   - So for output size, square refinement is minimax over F(μ, K5) against every
     piecewise-cubic method with any cells, and no anisotropic method improves the worst case.

**What (b) does and does not give.**
- **Output size.** Minimax holds over F(μ, K5) when μ has an isotropic witness: f₀ for
  constant μ. A variable μ also needs one, which exists when |∇μ| ≲ K5.
- **Evaluations.** The builder makes O(1) evaluations per leaf (about 11).
  - It matches (2) where η ≳ 1.
  - Where η ≪ 1 it loses a factor ≍ η^(−2/5) to a quartic-precision method.
  - For a fixed f, η ∝ ε^(1/4), so the gap grows as ε^(−1/10).
  - It is evaluation-minimax only where its own K5 term (0.07·η·τ) is not small.
  - The ∫(K5/ε)^(2/5) rate is reached by isotropic refinement, but not by a cubic builder.
- **C(K5) alone (μ = ∞).** Quartics with any coefficients have D⁵ = 0, so the minimax output
  size of cubic methods is infinite, and so is the builder's worst case. "Minimax over the
  class the certificate covers" holds only over F(μ, K5), for every μ at once.
- **Rough weights.** The integrals need slowly varying weights. Otherwise the lower bound holds
  with the local inf over r(x)-squares and the upper with the local sup. Over all weights the
  ratio of the two is unbounded: a K5 spike much narrower than r(x) is enough. The K5 of 4.2,
  taken over the stencil support |x − c|₁ ≤ 5h, is already the local-sup form.
- **Certification floor [T].** Take any method that is correct on every field of C(K5), and any
  f with |D⁵f| ≤ K5/2 (base f, b with 3840·a/r⁵ ≤ K5/2). On that f it needs

      n(f) ≥ (1/4)·∫ (K5/(7680·ε))^(2/5) dx

  evaluations, even for f = 0.
  - The builder evaluates far less on smooth regions. That is consistent only because its
    guarantee there is (κ + 0.07·η)·τ with η unchecked (5.4).
  - A K5-capped builder (side ≤ ℓ5(x) = (τ(1 − κ)/(0.07·K5))^(1/5), which 5.4 recommends) costs
    ≤ 1.34·|T*(τ)| + C·∫(K5/ε)^(2/5).
  - That is within a constant of max(floor, (4)) wherever m₄ ≥ ι·M₄ for a fixed ι > 0.

**(c) Anisotropic gains are instance optimality [T, C, M].**
1. **Instance bounds.**
   - For one f, cubic outputs need ≥ (4/π)·∫√(m₄/(3072ε)) cells, and square trees use
     ≤ C·∫√(M₄/ε). Square trees are instance-optimal up to C·sup√(M₄/m₄), so up to constants
     exactly when f's quartic part is uniformly isotropic.
   - On 1-D structure m₄ = 0 and (b4) gives nothing: cells of (ε/M₄)^(1/4) × O(1) need ε^(−1/4).
   - m₄ = 0 is not enough. x²y² gains nothing from any aspect (0.0156 at aspects 1 to 16),
     whereas x⁴ falls as aspect⁻² (`docs/proofs/iso/bestcubic.py`). The sharp instance quantity is the
     shape function of the quartic form (optimal anisotropic meshes, Mirebeau); it is not
     derived here.
2. **Not certifiable under any isotropic class.**
   - The floor in (b) holds for every instance, 1-D or not, so a method certified on C(K5)
     needs ≳ ε^(−2/5) evaluations and cannot reach ε^(−1/4).
   - With the leaf-local cap of (a), certified stretched leaves need L ≤ ℓ5. On f = g(x) there
     are then ≥ A/(h_μ·ℓ5) of them, about ε^(−9/20): the geometric mean of the square count
     (ε^(−1/2)) and the quintic floor (ε^(−2/5)).
   - The gain over squares is ≤ η^(−1/5).
3. **What does certify ε^(−1/4).** An anisotropic class A_θ(K5, λ): in the frame (n, t) of a
   direction field θ(x),

       |∂_n^(5−k) ∂_t^k f| ≤ λ^k·K5   (and the same at order 4 for μ).

   - On an aligned w × L leaf the remainder is ≤ K5·(w + λL)⁵/120, so aspect 1/λ is free.
   - Fooling bumps in A_θ must be elongated (r × r/λ along t), and the floor falls by λ. As
     λ → 0 the class admits ε^(−1/4).
   - The union over θ is not convex, so (b1) does not apply: inferring θ from samples does
     pay, but only under the assumption.
4. **The assumption cannot be checked: the fooling pair [T, M].**
   - Let g = g(x) be 1-D, and let P be every point a method evaluates on g. If a square S of
     half-side r centred at c_S contains no point of P, put b = a·ψ((· − c_S)/r) and
     f± = g ± b.
   - (i) f± agree with g on P, so the method makes the same choices and outputs the same s.
   - (ii) One of f± has error ≥ a at c_S.
   - (iii) f± ∈ C(K5_g + 3840·a/r⁵), an isotropic class.
   - (iv) ∂_y⁵ f± = ±a·φ(x′)·φ⁽⁵⁾(y′)/r⁵, so f± ∉ A_y(K5, λ) once λ⁵·K5 < 3840·a/r⁵.
   - So f± look 1-D at every sample. A row of aligned w × L leaves reading levels on the L/16
     lattice leaves sample-free squares of half-side L/32 across the row: r ∝ L, the long
     side.
   - No finite P rules f± out. The anisotropic assumption is what excludes them, and it cannot
     be checked, as with K5 (5.4) and Lemma 2 (5.6).

   **Measured on steep [M]** (`docs/proofs/iso/fool.mjs`). Setup: 50·tanh(200(x − .5)), τ = .001, the
   aniso3 prototype core_v3 with UNTRUSTED_RULE=deep4, 242,701 evaluations. The largest sample-free square on the
   front has half-side 1.92e−3, centred at (.4995, .0527). The fooling bump uses a = 2τ and
   r = 1.9e−3.
   - No evaluation of the builds on g + b and g − b falls in b's support, and their sample
     sequences are identical to g's.
   - s(c) = −4.9834000 in all three builds. The error is 2.8e−7 on g and 2.000e−3 = 2τ on
     g ± b.
   - b's 5th partials are ≤ 3840·a/r⁵ = 3.1e14, against steep's own K5 = 50·200⁵·16 = 2.56e14.
     Its 4th partials are 3.7e10, against M₄ = 3.27e11.
   - So f± are in the isotropic class with K5 = 2.2× steep's, and look 1-D at every sample.

   Within |x − .5| ≤ .01, with a local K5 = 3× steep's (so |D⁵b| ≤ 2·K5(steep)):

   | Build | Evaluations | Largest sample-free half-side r | Largest undetectable bump, 2·K5(steep)·r⁵/3840 |
   |---|---|---|---|
   | Square tree (repository head) | 766,044 | 2.44e−4 | 1.2e−4·τ |
   | aniso3, deep4 | 242,701 | 1.9e−3 | 3.3·τ |
   | aniso3, default (deep16) | 595,227 | 2.44e−4 (barely stretched on the front) | 1.2e−4·τ |
   | Repository, b55be19, anisotropic hint | 62,911 | 3.9e−3 | 117·τ |

   On the repository build (`fool.mjs MODULE .001 .4922 .582 .0038 .002`): no evaluation falls in
   b's support; s(c) = −45.771020 in all three builds; the error is 2.9e−6 on g and 2.0e−3 = 2τ on
   g ± b, with |D⁵b| ≤ 9.7e12, below steep's own K5 = 2.56e14.

   **What one-axis splits cost the K5 guarantee [M].** The largest bump no sample sees, with
   |D⁵b| ≤ the sup of the field's own |D⁵f| on the bump's support (so f ± b ∈ C(2·K5) locally),
   searched over the whole square, in units of τ:

   | Field, τ | Splits in both axes (e408526) | One-axis splits (b55be19) | Evaluations, both / one-axis |
   |---|---|---|---|
   | steep .001 | 8.6e−4 | 57 | 766,044 / 62,911 |
   | steep .003 | 2.9e−4 | 0.59 | 391,096 / 48,910 |
   | steep .01 | 8.6e−5 | 0.18 | 239,706 / 37,075 |
   | ridge .001 | 6.9e−6 | 4.5e−3 | 159,215 / 47,015 |
   | wave1d .001 | 2.3e−5 | 2.2e−2 | 352,139 / 99,588 |

   Under assumption 2 (K5) the effective guarantee on a one-axis leaf is set by its long side.
   Where 5.4's η is large (steep's front: η ≈ 250 even for squares), a long leaf hides a bump
   above τ within the field's own K5; on ridge and wave1d it stays at 2 % of τ or less. A cap on
   the long side from a K5 estimate (the fifth divided difference across the split, from the
   lattice values) was tried: at a 1/64 share of τ it costs only steep .001 (62,911 → 102,572)
   and leaves 0.055 τ there, but 0.59 τ on steep .003, where the estimate (f⁽⁵⁾ at some point of
   a leaf wider than the front, not its sup) falls short. No cap can do better than its K5
   estimate, and K5 below the sample gap is what cannot be measured (c4). Not adopted.

**Caveats.**
- The constants are far apart. The lower constant of (a1), 1/(3840·16⁵), is about 2.5e−10. The
  δ-bound's 0.07 is about 1000× the exact-data quintic error (7.45e−5). So ℓ5 is known only
  within a factor of about 50; the orders are exact.
- On steep at τ = .001, 5.4's η is about 250 even for square leaves on the front: the K5 term is
  not small there for any build.
- 1.34 covers trusted leaves only (5.3), and (b5)'s 11.9 inherits that.
- (b2) and (b3) are statements about classes with known weights. The builder does not know μ,
  and its optimality is the simultaneous (adaptive) one.

### 5.8 Summary

| Claim | Status | Class |
|---|---|---|
| Lower bound n ≥ c₀·A·√(M₄/ε) | **[T]** | any evaluation-only method; \|D⁴f\| ≤ M₄; ε ≥ M₄·res⁴/M_ψ; in F(M₄, K5) only where η ≳ 1 (5.7 b2) |
| Ideal tree achieves Θ(A·√(M₄/ε)) | **[A]** standard | square-cell fan trees, K5 |
| Every trusted path ≤ τ, clipped ≤ K ≤ τ | **[C]** quartic, **[T]** with K5: (κ + 0.07η)τ | configurations to quarter splits |
| T*(τ) ⊆ T ⊆ T*(τ/1.8), \|T\| ≤ 1.34·\|T*(τ)\| | **[C]** constants, **[A]** leading order | trusted, no chords or noise |
| Noise: optimal down to σ ≈ τ/34 | **[T]** given A1, A3 | additive bounded roughness |
| Measured acceptance not certifiable | **[T]** Lemma 2 | r^α g(θ) corners |
| A stretched leaf's remainder and fooling bound scale with its long side | **[T]**, **[C]** (5.7 a) | leaf-local certificates on C(K5) |
| Adaption gains ≤ 2× in ε when the weights are known | **[T]** standard (5.7 b1) | C(K5), F(μ, K5) |
| Minimax evaluations ≍ ∫ min(√(μ/ε), (K5/ε)^(2/5)), by isotropic refinement | **[T]** (5.7 b2, b3) | F(μ, K5), slowly varying weights |
| Minimax output size ≍ ∫√(μ/ε); builder within 2.22 (ideal) / 11.9 (dyadic, 1.34) | **[T]**, **[C]** (5.7 b4, b5) | piecewise cubic, any convex cells; isotropic witness |
| Builder's evaluations minimax only where η ≳ 1; gap ≍ η^(−2/5) | **[T]** | F(μ, K5) |
| Certification floor n(f) ≥ ¼·∫(K5/(7680ε))^(2/5), every f | **[T]** | correct on all of C(K5) |
| Square cells suboptimal for 1-D structure | **[T]** rates, **[M]** prototypes | 1-D smooth structure |
| Anisotropic gains are instance optimality: certified ε^(−1/4) needs A_θ; under C(K5), ≳ ε^(−9/20) stretched leaves and ≳ ε^(−2/5) evaluations | **[T]** (5.7 c) | 1-D structure |
| A_θ cannot be checked: f± = g ± b agree at every sample, error 2τ | **[T]**, **[M]** steep (5.7 c4) | any evaluation-only method |
| One-axis children: every path ≤ τ at any aspect | **[C]** (3.12) | the 54 one-axis configurations, quartic part |
| N*_kd(τ) ≤ \|T\| ≤ √2·N*_kd(τ/5.3) | **[C]** margins, **[A]** axes and leading order (5.3) | axis-aligned dyadic kd meshes, trusted |
| On a one-axis leaf the K5 term and the undetectable bump follow its long side; 57 τ on steep .001 | **[T]**, **[M]** (4.2, 5.7) | C(K5) |

### 5.9 The optimality theorem

This collects 5.1–5.8 into one statement. "Optimal" is meant in the only sense a method that
reads field values can be held to: the worst case over a class of fields, which must be fixed
before any value is read (the fooling argument of 5.1 rules out guarantees without one).

**Setting.** A *method* is any algorithm, deterministic and adaptive, that chooses its next
evaluation point from the values read so far. It returns a piecewise-cubic surface and must
guarantee sup error ≤ τ on every field of its class. The classes are local and isotropic:
F(μ, K5) bounds |D⁴f| ≤ μ(x) and |D⁵f| ≤ K5(x), with slowly varying weights. Write h_μ for the
leaf size at which the quartic error reaches τ, and η = K5·h_μ⁵/τ.

**Theorem.**

1. **Output size [T], [C].** Every surface of convex cells of any shape, with error ≤ τ on
   F(μ, ·), has at least (4/π)∫√(m₄/(3072τ)) pieces (5.7 b4). On the isotropic witness the
   builder is within 2.22× of this at ideal leaf sizes, and within 11.9× with dyadic sizes and the
   1.34 sandwich (5.3, 5.7 b5). The 11.9× holds on trusted leaves, at leading order ([A]).
2. **Evaluations, η-uniform classes [T].** Let a method leave a square of side 7.9·h_μ with no
   evaluation in a region R. A bump of radius 3.94·h_μ and height τ placed there keeps f ± b in
   F(2μ, K5 + 4.05·τ/h_μ⁵). So the method errs by τ on a field whose η exceeds f's by at most
   4.05. Hence over any class F(μ, η₀τ/h_μ⁵) with η₀ ≥ 4, every method needs at least
   |R|/(62·h_μ²) evaluations in R. The builder uses ≍ |R|/h_μ² (5.3), so it is minimax up to a
   constant, uniformly in η. The constant from the bump bound is about 35–50. Measured on 70
   cases, the builder spends 11–16 evaluations per leaf (`docs/proofs/gap/table1.txt`).
3. **The η^(−2/5) gap is the price of η-uniformity [T].** The η-dependent minimax count
   ∫√(μ/ε)·min(1, η^(2/5)) (5.7 b2) is reachable only by a method that takes K5 as input, or
   assumes it relative to a measured value. With K5 known, a tensor quartic lattice reaches it
   with error ≤ κτ + 0.072·K5·H⁵ (`docs/proofs/gap/cs.py`). On real builds the gap is small:
   leaves with η < 0.1 hold 6.6 % of evaluations over the 70 cases, and the formula's headroom is
   1.00–1.02× on every refined case (`table1.txt`).
4. **Orientation and stretching [T].** On C(K5) a leaf's certified remainder and its undetectable
   bump follow its long side (5.7 a). No method certifies fewer than ≳ ε^(−2/5) evaluations on any
   instance (5.7 b3). Gains from stretched or rotated cells require a directional class A_θ.
   Membership in A_θ cannot be checked from values, because f± = g ± b agree at every sample with
   error 2τ (5.7 c4, measured on steep). So a cell that follows an angled front buys
   instance-optimality only on fields promised to be 1-D. Under every class a value-only
   certificate can rest on, square refinement is minimax-optimal, and the builder meets that
   bound. Axis-aligned stretching is available as an opt-in for fields that declare the promise
   (3.12).
5. **With K given [T], [C].** Let K(box) bound every 5th partial of the field's smooth part on
   each box the builder asks about (3.13; across the domain's boundary, of a smooth extension),
   with noise within A1. Then every leaf of a K build that is accepted where K is known and no
   chord crosses has error ≤ τ, and so does every clipped leaf accepted on its bound under K
   (`stats.clipCertified`). This holds exactly, not to leading order, and does not need the
   start-grid prior or rule E's margin.
   *Proof.* Each check is a linear functional l_j exact on quartics, applied at margin m_j against
   τ_L. With f = T4 + R about the leaf's centre, Sard's kernel theorem (expand in x, then in y)
   writes l_j(R) as Σ ∫ H·f₅₀ + Σ_i ∫ G_i·f_{i,5−i}(c_x, ·), so |l_j(R)| ≤ δ_j·K·L⁵, with δ_j
   the kernels' L¹ norms (`sard.py`; the worst over the 171 fan configurations with the stencils
   c0, c1 and c2 and the one-sided o1, o2, at the leaf's centre, `docs/proofs/k_clip/
   sard_fixed.out`). So T4 passes every test
   at τ_L + D·K·L⁵, D = max_j m_j·δ_j. The tests are homogeneous, so the certified LPs of 4.1
   (κ ≤ 1, quartics) bound T4's error by τ_L + D·K·L⁵. R adds at most δ_T·K·L⁵, which totals τ.
   The fit acceptance is bounded directly (3.13).
   On a clipped leaf the rows are l_i(f) = A_i·q + l_i(R) with |l_i(R)| ≤ ε_i·K·L⁵ (Sard's
   bound of the row's own nodes, computed at run time), so any λ with c = λ·A bounds c·q by
   Σ|λ_i|·(b_i + ε_i·K·L⁵); the error on a part T is c·q + R − Σ_j card_j·d_j(R), within that
   plus ε_T·K·L⁵ (3.13). Checked end to end on 12 chords of a leaf with quintic and sextic
   fields: the true error reaches at most 0.963 of the bound (`docs/proofs/k_clip/clipped.py`). ∎
   The δ_j are within 1.3 to 2.9× of a pure quintic's sup (`delta_q.py`), a lower bound for any
   constant this argument can use, and far below the Taylor-L1 bound (`delta_all.py`). Checked
   on random sine fields, |l(R)| reached at most 0.56 of the bound (`sard_check.py`; the
   three-centre bounds it was run against are smaller than these).
   *Cost.* A certified leaf needs (D + δ_T)·K·L⁵ < τ, so a K build has at least about
   ∫(K/τ)^(2/5) leaves, whatever its tests show. This floor, not the constants, sets its cost:
   with the quintic lower bound in place of SARD_DELTA, the prototype's evaluations fell by 0.5 %
   in geomean, and by at most 10 % (osc2 .01) (7.10).
   The default builder's leaves sit far above this floor on most refined fields, because its
   tests see the field's actual error, not K's worst case, so certification costs more there
   (7.10).
   Scope: square leaves split in both axes, side splits at 1/2 and quarters, as in 4.1, and,
   where K is per partial, one-axis leaves of any aspect, certified at run time by the weighted
   Sard bound (`docs/proofs/aniso_k/per_partial.py`). Under a single K one-axis splits are off:
   the run-time bound would certify them, but a w × h leaf's remainder carries K·h⁵ for its
   long side h, so they cannot beat squares (3.13).
6. **With supplied curves [T] for the geometry; values as 3.6.** Let the curves be the
   domain's boundary, each with a valid bend bound (4.2 items 8 and 9). Then:
   - the surface's domain is within `band` ≤ a quarter resolution unit of the true one;
   - every point at() keeps is covered by a piece or a slab of its leaf;
   - values there are as certified as any clipped leaf's (3.6): to leading order, under K5
     and A3; or, with K given and the leaf's data exact on quartics, exactly, by 5.
   This changes what the theorem counts on such leaves: the boundary costs about one curve
   evaluation per chord of the certified march, and no mesh refinement along it. Without a bound, the geometry is not certified (5.10), and only the value
   statement holds, on the uncertified polyline.

**What the theorem rests on.** The assumptions of 4.2: the start grid sees every feature (no
method avoids this), K5, A1 and A3 for noise, rule E's margin on the r^α class (Lemma 2: not
certifiable), and continuity up to the build rectangle's edge. The certified constants hold over
the enumerated configurations (quarter splits; eighths were not enumerated). Statements tagged
[A] hold at leading order.

### 5.10 Boundary curves: why the bend bound is an input **[T]** (`docs/proofs/curves/` §1)

No finite set of curve evaluations certifies a chord's sagitta. Take any parameters a method
evaluates, adaptively or not, and a chord between two of them. Add to the curve a smooth bump
supported between them, of any height, along the chord's normal. The new curve agrees with the
old at every evaluated parameter, so the method accepts the same chord, but the bump puts the
curve arbitrarily far from it. This is the fooling argument of 5.1 again, on a curve in place
of a field.

A certificate therefore needs an input, and the bend bound is the cheapest one that suffices.
With |p''| ≤ M on [ta, tb], the chord is within M(tb − ta)²/8 of the curve (Peano). The march
reads only the chord's end points, which it needs as vertices anyway, so the certificate costs
no extra evaluations. For DistortionField the bound comes from Koebe's growth and distortion
theorems for a univalent map on a disk. It is computed from the same two end points.

Without a bound, the midpoint test of 3.14 is what the builder can do. It is reported as
uncertified, like a K that is null.

## 6. Constants

Classes: **D** derived from τ or the resolution; **M** mathematical; **C** certified by LP;
**S** structural; **P** a prior; **R** a resource limit; **A** arbitrary.

| Constant | Value | Class | Derivation |
|---|---|---|---|
| START_DEPTH | 4 | P | The sampling prior: data points 1/64 of the extent apart. Not derivable (5.1). |
| FLOOR_DEPTH | 23 | S | N = 2^26, +3 levels for eighths of a cell; keys exact while N² < 2^53. |
| INTERIOR | (½, ¼, ¼) | S | Any interior point gives cubic precision; this one is a grid point two levels down. |
| CONVERGENCE | 16 | M | 2⁴: h⁴ for cubic-exact patches. |
| rate clamp | [1/16, 1], max of 2 generations | M | Fastest possible rate; two generations must agree. |
| SPACING | 1/2 | S | Stencil nodes coincide with the next cells' data points. |
| STENCILS | c0–c2, one-sided | M | 4th order; exact on degree ≤ 4. |
| GRADIENT_SHARE | τ/8 | D | Edge control moves δ·size/3; 1/8 of τ is left to data error. |
| stencil-cross test (`jumped`) | 3/4 | A | |
| STEP_RATIO | 2⁻¹⁰ | A | The smallest forward-difference step; enlarged by 3.11. |
| NOISE_STEP | 2⁻³⁰ | S | Input-precision floor of a third-difference probe. |
| ratio cap / noiseLimited | 1/4; 2σ̂ > τ | D | A step beyond a quarter cell is no difference; noise above τ/2 cannot be met. |
| √20 | | M | Std of Δ³ of iid noise: √(1 + 9 + 9 + 1). |
| EDGE_PEAK | 32/27 | M | Hermite edge, one slope off by δ: peak L·δ·4/27, midpoint L·δ/8. |
| PRED_MARGIN | 1.8 | C | With SPOKE_MARGIN 1.25: sup 0.9999 τ (constants §3.2). |
| SPOKE_MARGIN | 1.25 | C | As above. |
| LOOK_MARGIN | 1.25 | C | ρ over 24 points 1.178 (constants §2, §3.4). The code comment's 1.15 was a random-search estimate. |
| VERTEX_MARGIN | 2.75 | C | Vertex-only keep: sup 0.9996 τ (constants §3.3). |
| SPLIT_LOOK_MARGIN | 5.3 | C | Inner-split fans: the LP needs 5.27 (constants §3.4); rule E there: 0.9943 τ (constants §3.6). |
| LOOK_DROP | 1/32 | D | 1/(2·CONVERGENCE); also rule E's interior gate (constants §3.5). |
| LOOK_RATE = TRUST_RATE | 1/8 | M + A | 2 × 1/16. |
| UNTRUSTED_MARGIN | 2 | P | Unprovable for r^α (Lemma 2); holds on 26 of 28 traced leaves. Quartic part 0.589 τ off inner-split fans (C). |
| veto value-spread gate | surplus ≤ (hi − lo)/2 | A | |
| BOUND_FLOOR | 1e-3 of τ | S | A group measured 0 is bounded by this (else infinite weight). |
| RANK_GAIN | 1e-3 | S | A row adds rank only with this orthogonal component. |
| SLIVER_SAMPLES | 8 | S | Rank 5 needs at most 5 where candidates span; the rest where some fail. |
| PIVOT | 1e-12 | S | Relative pivot below which the normal matrix is singular. |
| NOISE_SPREAD | 2 | P (A1) | 95 % Gaussian; uniform 1.73. |
| LEBESGUE_BASE, SLOPE | 1.75, 0.42 | M (fit) | Upper line through the 6 computed Λ (3.9). |
| LEBESGUE_MIN | 2.38 | M | The line at g = 1.5; computed c0 own size 2.27 (appendix). |
| c per path | 1 + rate, margin + 1, 3 (6.3), 1 + N | M | Lemma R; N computed per clipped leaf (constants §8.4). |
| NOISE_LIMIT k | 5 (11.6 on inner-split fans) | M | pureNoise(M) = 2M + 1, pure noise through the accepting path (7.8). |
| noise-limited σ* | τ/33.8 | M | 1/(2·k·(1 + Λ_min)). |
| SMOOTH_SHARE | 1/8 | D | The smooth part of the confirming probe at σ*/8; threshold σ*/4. |
| step rule | h_σ = 2k·0.42·a·size/τ; h* = 2√(a/\|f''\|) | D | Half the acceptable B; truncation = amplification. |
| precision / allowance | 1/4, 1/2 unit; ≥ 1 grid unit | D | Quarter / half resolution. |
| straying | stray/4 > 1/2 unit | M | Chords converge by 1/4 per halving. |
| findJump | 1/2, 4, 8, .7, precision/8 | A (1/2 is M) | |
| `rough()` | quantile 1/4, ≥ 6 gaps, 8, τ/2 | A | |
| PLAIN_PIXELS | 4096 | P | Default metric for fields without one. |
| ONE_AXIS_MARGIN | 2.8 | C | One-axis child on its 24 lattice points: the LP needs 2.784 over the 54 configurations (`docs/proofs/aniso/m_x_R_SP_RA.jsonl`). |
| ONE_AXIS_SPLIT_MARGIN | 5.3 (= SPLIT_LOOK_MARGIN) | C | The same with a finer vertex on its inner side and every side segment midpoint read: 5.27 (14.6 without them). |
| CHEAP_POINTS | 18 points | C + S | The parent's lattice in the child (11, cached), 3 side midpoints, 4 at u = 1/8, 7/8, v = 1/4, 3/4 (restore rank 5: `pl_lib.py`). |
| CHEAP_MARGINS | 1.52 to 3.35, 46 configurations | C | The LP's least margin per configuration, rounded up to 0.01 (`cheap_margin.py`, `cheap_margin.json`); the 8 above 3.4 (4.25 to 11.22) use the 24 points. |
| MONO_SUP | .0625, .00447, .00391, .00447, .0625 | M | Sup of each quartic monomial's error on a plain fan, leaf units (`mono_sup.py`). |
| AXIS_EXPLAINED | 1/2 | A | Fit misfit ≤ half the largest error, else both axes. |
| AXIS_RATIO | 4 | M + A | √CONVERGENCE: the two pure terms balance (w⁴a = h⁴b, Lagrange); also the dominance gate. |
| COST_QUAD, COST_ONE | 11.56, 13.45 | M (fit) | Evaluations per child, weighted least squares over 8 builds (`docs/proofs/aniso/costs.md`). |
| AXIS_DEPTH | 12 | R | The cost model's depth per axis. |
| field test | mixed, 16 × curvature ≤ τ/1.8; chain 16, then 4 | A | Untrusted rate: 1-D up to a linear term; ×16 from the quarters' step h/8 to h/2. |
| maxNodes | 2^26 | R | CapacityError discards the build. |
| STRIDE, RECORD, PLAIN, WHOLE | 16, 13, 29, 255 | S | Record and format layout. |
| SARD_DELTA (`smoothness.js`) | S .0548, R .0024, SP .0038, M .0038, T .0043 | C | Sard kernel L¹ norms per unit side at the leaf's centre, the less of both orders, worst over 171 configurations × c0–c2 and the one-sided o1, o2, rounded up (`docs/proofs/smooth/sard.py`, `docs/proofs/k_clip/sard_fixed.py`, `sard_fixed.out`). T is a sup over each piece, proved by branch and bound (`sard_t_sup.py`, `sard_t_sup.out`): MODEL_T's largest. They hold for squares whose data is their layout (`#tabled()`, 3.13). |
| MODEL_T (`surface_builder.js`) | c0 .0023, c1 .0018, c2 .0018, one-sided .0043 | C | δ_T per stencil, every vertex alike: proved sups over each piece of the 81 fans, rounded up (`sard_t_sup.py`). The run-time fit's tail against a model (3.13). |
| MODEL_T4 (`surface_builder.js`) | c0 .012, c1 .012, c2 .012, one-sided .028 | C | The same sups at order 4 (per K4·L⁴, K4 over the leaf grown by one side): `sard_t_sup.py` with ORDER=4, `sard_t_sup_o4.out` (sampled .0094, .0068, .0061, .0250). The order-4 constant against a model (3.16). |
| UNREAD | 0.233 | C | The unread-spokes path's LP bound (4.1); spokes are read once it is used up. |
| certified start depth | shallowest d ≥ 2 with τ_L ≥ τ/2 at rate 1 | D | A start cell keeps half the tolerance (3.13). |
| FIT_POINTS, FIT_TERMS | 33 points, 15 monomials | S | Values cached around a leaf; total degree ≤ 4. |
| FIT_SUP | .0638, .00455, .00399, .00455, .0638 | M | Sup of each quartic monomial's fan error over 81 side configurations, + 2 % (`docs/proofs/smooth/mono.py`). |
| CURVE_ALLOWANCE | 1/4 unit in every direction, ≥ 1 grid unit | D | A supplied curve's chord sagitta: the boundary precision of 3.7, without bisection (3.14). The metric is taken at an infinite value, the finest. |
| Peano factor | 1/8 | M | max (t − ta)(tb − t)/2 = (tb − ta)²/8 (`docs/proofs/curves/` §2). |
| FIRST_STEP, GROWTH | 1/64 of the range; ×2, else 0.9·√(a/s) | A | The certified march's start and step; soundness does not depend on them. |
| HEURISTIC_START | 256 | A | Starting parameters of an unbounded curve. |
| probe distance, probe points | 4 allowances; at 1/2, 1/4, 3/4 | A | At least 3a from a certified curve on either side. |
| Koebe factors | (1 + ρ)², (1 + ρ)/(1 − ρ)³, (4 + 2ρ)/(R(1 − ρ²)) | M | Growth, distortion and f''/f' of a univalent map on a disk of radius R (`docs/proofs/curves/` §3). |
| R (DistortionField) | min(πa, distance in y to the tears' latitude) | M | Half the Mercator period; tears 0 (PEIRCE), 45° N and 60° S (Triptychial, measured at 0.05°). |
| coverage lens | 1/2 unit | D | A triangle with no piece the polyline enters deeper than this fails the leaf. |
| curve-cut stencils | size/8, halving to 1 grid unit | S | One-sided 4th-order stencils on the defined side; else a forward difference. |
| CELLS_MIN, cell grid | 8 parts; G = 2^⌈log₂√(2n)⌉ in [4, 32] | S | at()'s side lookup: about two cells per part. |

## 7. Measured tables

7.1 to 7.8 are square-tree builds (splits in both axes only); 7.9 compares the one-axis splits of
b55be19 with them. Final build: the working tree at e9105a0, run with the prototype scripts in `tests/prototypes/`
(`bezier_surface_stress.mjs`, `bezier_surface_compare.mjs`, `bezier_surface_projections.mjs`)
and the memory harness of `mem2/`. Sources: `port2/final_stress.txt`, `final_trip_source.txt`,
`final_trip_target.txt`, `final_pairs.txt`, `mem_final.jsonl`. Build times are left out (section 8).

### 7.1 Stress fields (resolution 1; 20,000 seeded random points; over = points > τ, lost = field defined, surface null)

| Field | τ | Evaluations | Depth | Unresolved (noise-limited) | Max error | Over | Lost | Note |
|---|---|---|---|---|---|---|---|---|
| smooth | .01 / .003 / .001 | 2,313 / 2,313 / 2,505 | 4 | 0 | 2.9e-6 | 0 | 0 | |
| bumps | .01 / .003 / .001 | 5,744 / 8,080 / 12,046 | 7 | 0 | .0043 / .0012 / .00048 | 0 | 0 | |
| tiny | .01 / .003 / .001 | 2,313 | 4 | 0 | .075 | 4 / 6 / 7 | 0 | feature r .004, missed |
| logsing | .01 / .003 / .001 | 8,272 / 11,588 / 16,114 | 13 | 34 / 51 / 95 | .0031 / .00093 / .00038 | 0 | 0 | |
| gridsing | .01 / .003 / .001 | 6,980 / 9,450 / 13,082 | 13 | 24 / 48 / 75 | .0017 / .00050 / .00043 | 0 | 0 | |
| holes | .01 / .003 / .001 | 8,544 / 8,957 / 10,138 | 13 | 2 | .00026 | 0 | 0 | |
| throws | .01 / .003 / .001 | 2,602 | 4 | 0 | 7.4e-7 | 0 | 1 | |
| periodic | .01 / .003 / .001 | 3,520 / 5,568 / 13,776 | 4 / 4 / 5 | 0 | .0014 / .0014 / .00010 | 0 | 0 | |
| noisy7 | .01 / .003 / .001 | 2,313 / 2,313 / 2,505 | 4 | 0 | 3.0e-6 / 2.9e-6 / 2.9e-6 | 0 | 0 | uniform noise 1e-7 |
| noisy4 | .01 / .003 / .001 | 2,471 / 3,296 / 6,911 | 4 / 4 / 6 | 0 / 0 / 312 (312) | .00036 / .00039 / .00017 | 0 | 0 / 0 / 19,701 | uniform noise 1e-4; noise-limited at .001 |
| jump | .01 / .003 / .001 | 5,840 | 6 | 0 | 8.8e-9 | 0 | 0 | discontinuous |
| steep | .01 / .003 / .001 | 239,706 / 371,274 / 720,036 | 10 / 10 / 11 | 0 | .0027 / .0012 / .00055 | 0 | 0 | |
| crack | .01 / .003 / .001 | 3,718 / 3,718 / 4,436 | 4 / 4 / 5 | 0 | 7.5e-6 / 7.5e-6 / 4.6e-6 | 0 | 0 | null stripe 2e-4 wide |
| allnull | .01 / .003 / .001 | 609 | 4 | 0 | 0 | 0 | 0 | |
| erratic | .01 / .003 / .001 | 4,934 / 4,934 / 5,126 | 13 | 77 (67) | 2.9e-6 | 0 | 846 | erratic disc r .05, amplitude 10 |
| osc | .01 | 13,453,397 | 10 | 0 | .0044 | 0 | 0 | resolvable oscillation |
| osc2 | .01 / .003 / .001 | 755,091 / 1,019,939 / 2,198,303 | 8 / 8 / 9 | 0 | .0050 / .00096 / .00067 | 0 | 0 | |
| kink | .01 / .003 / .001 | 3,412 / 12,294 / 24,310 | 4 / 7 / 8 | 0 | .0046 / .0011 / .00057 | 0 | 0 | C⁰ kink |
| spike | .01 / .003 / .001 | 2,605 / 3,005 / 637,402 | 4 / 4 / 13 | 0 / 0 / 5,935 | .0013 / .0013 / .0012 | 0 / 0 / 2 | 0 / 0 / 2 | +.0013 strip 1e-5 wide |
| lowsing | .0001 | 37,625 | 13 | 249 | 3.8e-5 | 0 | 0 | |
| infinity | .01 / .003 / .001 | 2,550 / 2,550 / 2,742 | 4 | 0 | 2.9e-6 | 0 | 0 | Infinity for x, y < .2 |

The only overs are `tiny` (assumption 1) and spike at .001 (a strip 1e-5 wide: 2 points over).
noisy4 at .001 and erratic lose their points to noise-limited and unresolved leaves.

### 7.2 Triptychial (τ = .003, default resolution, ContourVisibility metric)

| Build | Evaluations | Unresolved | Points: max error / over τ | Paths (over .005) | Data bytes |
|---|---|---|---|---|---|
| source, final | 49,646 | 97 | 9.5e-4 / 0 of 20,000 | 189 (0) | 126,446 (12.3 per patch) |
| source, contour atlas | 417,712 | | | 212 (0) | 135,387 as JSON |
| target, final | 465,914 | 299 | 2.1e-3 / 0 of 19,948 | 197 (0) | 1,335,296 (22.5 per patch) |
| target, contour atlas | 510,904 | | | 187 (5) | 96,129 as JSON |

On target, 38,635 cuts. Target evaluations across the commits (`lp/constants.md` §8.3, prototype;
`port2/progress.md`): 375,174 with the margins alone, 606,599 with the clipped-leaf bound, 465,770
with sliver samples in the prototype and 465,914 in the repository.

### 7.3 Projection pairs (τ = .003; random points where the field is defined)

| Pair | Evaluations | Atlas evaluations | Unresolved (noise-limited) | Points | Max error | Over | Lost | Spurious | Paths atlas → recovered | Over .005: atlas / recovered (over .01) |
|---|---|---|---|---|---|---|---|---|---|---|
| 3035>3857 | 2,337 | 22,522 | 0 | 20,000 | 9.2e-6 | 0 | 0 | 0 | 6 → 6 | 0 / 0 (0) |
| 3031>ground | 2,313 | 19,531 | 0 | 20,000 | 2.5e-7 | 0 | 0 | 0 | 5 → 5 | 0 / 0 (0) |
| 3857>3035@source | 2,337 | 22,522 | 0 | 20,000 | 9.2e-6 | 0 | 0 | 0 | 6 → 6 | 0 / 0 (0) |
| 3031>3857@source | 1,480 (+1,056 domain) | 151,942 | 0 (0) | 7,458 | 4.2e-6 | 0 | 0 | 0 | 21 → 21 | 0 / 0 (0) |
| 3857>ground | 3,488 | 42,888 | 0 | 20,000 | 1.5e-4 | 0 | 0 | 0 | 28 → 28 | 0 / 0 (0) |
| 3035>3857@source | 1,363 (+1,072 domain) | 103,043 | 0 (0) | 938 | 5.5e-5 | 0 | 0 | 0 | 7 → 7 | 0 / 0 (0) |
| PEIRCE>ground | 30,112 | 444,230 | 256 (227) | 19,999 | 1.3e-3 | 0 | 0 | 1 | 245 → 248 | 7 / 0 (0) |
| PEIRCE>3857 | 424,757 | 565,567 | 323 (227) | 19,962 | 1.3e-3 | 0 | 0 | 1 | 268 → 275 | 6 / 1 (0) |
| 3857>PEIRCE@source | 347,757 (+3,677 domain) | 4,545,054 | 9,460 (6,535) | 19,485 | 1.6e-3 | 0 | 480 | 0 | 168 → 266 | 1 / 11 (0) |
| 3031>4326@source | 1,519,945 (+1,056 domain) | 581,915 | 73,708 (0) | 5,417 | 7.2e-4 | 0 | 13 | 0 | 41 → 26 | 0 / 0 (0) |

The two spurious points (surface defined, field null) are both at uv(1.0000, 0.9991), on PEIRCE's
extent edge.

The four source-coordinate rows are built with the domain hook (section 3.7), which DistortionField
provides there. Without it, the same build at dd1d537 gives 3031>3857@source 736,802 evaluations
(147 unresolved), 3035>3857@source 505,633 (102), 3857>PEIRCE@source 1,942,807 (45,135) and
3031>4326@source 1,529,618 (73,693). In the two 3857 rows almost all of that went into following the
target extent's edge in the source plane. A curve there that is not a failure, only a clip, was cut
and bisected down to the grid floor: stray and bulge splits, cut bisections, clipped-leaf bounds,
and the unresolved leaves at the floor. With the hook the edge is exact: the boundary distance between
field and surface, measured on 1,154 and 1,475 crossings of a 1024² raster, is at most 1e-15 of
the extent, against 3.9 m and 2.9 m before. On PEIRCE@source the hook removes the cuts along the
padded target extent (35,878 → 3,553): 1,942,807 → 1,573,851 evaluations, the lost points
unchanged. PEIRCE's own extent edge is a real failure and is cut as before. Its row is measured
with DistortionField's edge continuity as well (section 7.4), which takes it on to 347,757. On
3031>4326@source, raster crossings whose definedness the surface got wrong drop from 20 to 0;
the cost is still in the rows along the pole line (96 % of the evaluations within v < 0.004),
where the field is singular below the resolution.

Over the 70 digest cases: with the hook stripped from the field, all 70 are identical to dd1d537
(digests and evaluations). With it, only these four change: 12,347,288 → 10,729,067 evaluations
(−13.1 %), no new overs, lost unchanged, no spurious points. With the edge continuity of section 7.4
as well: 9,503,039 (−23.0 % in all); PEIRCE@source 347,757, the others within 0.1 %, no new overs.

### 7.4 PEIRCE@source (3857>PEIRCE@source)

It finishes. At 6d26532 it did not: it stopped at 3,061 MB RSS after 51M evaluations
(`mem2/progress.md`). With the domain hook and DistortionField's edge continuity:

| | Current | bf508ff |
|---|---|---|
| Evaluations | 347,757 (vertex 47,499, gradient 112,516, interior 116,220, boundary 20,295, jump 2,796, noise 48,410, sliver 21) | 3,011,879 |
| Domain evaluations | 3,677 | |
| Contour atlas evaluations | 4,545,054 | 5,217,718 |
| Unresolved leaves (noise-limited) | 9,460 (6,535); ring re-decisions 1,433 | 82,748 (79,313); 17,025 |
| Passes, max depth | 51, 23 | 104, 23 |
| Points | 19,485 compared: max 1.6e-3, 0 over τ, 480 lost (2.4 %), 0 spurious | 16,535: max 2.4e-3, 0 over, 3,430 lost (21 %) |
| Recovered contours | 266 paths (atlas 168); 11 over .005, 0 over .01 (atlas: 1 over .005) | 186 (atlas 153); 8 over .005, 3 over .01 |
| Patches, data | 69,229; 1,040,014 bytes (15.0 per patch) | 647,399; 8,559,615 bytes |
| Memory (digest harness) | peak heap 66.1 MB, heap + array buffers 71.0 MB; 3.97 MB held | 242.8 MB true total, 391.5 MB peak RSS |

**Edge continuity.** Most of what had looked like heavy-tailed round-off near PEIRCE's extent edges
was a bias of the field on and near the edge line. The PEIRCE transform snaps source points within
about 1e-8 of the extent onto the edge, and positions there are off by up to 11 cm, against 1 to
2 cm elsewhere. A stencil reaching the edge (it spans 2h, h ≤ step) was one-sided and biased:

- On the edge line, 2,270 of 5,952 points were more than τ/2 off the interior's limit (4,276
  more than τ/10).
- Points 1 and 2 steps in, whose stencil points land on the edge, were biased too.
- From 2.5 steps in, the field was clean.

Built on that, the surface followed biased vertex data on the edge, with three consequences:

- **One point over τ.** It was 3.3e-3 at uv(1.0000, 0.8562), 8.6e-6 of the extent inside. The
  field there was well-conditioned; the surface's edge values sat 2.3e-3 low.
- **No check saw it.** The leaf was accepted on the untrusted-rate path: rate 0.74, predicted 2.2e-3,
  error measured at its children's points. Every check point was either on the biased edge line or
  at least 1/16 of the leaf inside it.
- **Unresolved edge leaves.** Many edge leaves were unresolved as rough or noise-limited.

DistortionField now extrapolates linearly from the interior within 3 steps of the source plane's
extent edge, along each edge's normal, from 3, 6 and 12 steps:

- The 3 steps are the stencil's span (2h) plus the one step a stencil point keeps from the edge.
- It does so only where the field is defined there and linear. The two extrapolations to the edge
  (from 3 and 6 steps, from 6 and 12) must agree within what the values' own error allows: about
  2c²/(3 ln 2) each for a stencil accepted at bend c = .02, times 6 for the combination.
- A singular edge, such as a lon/lat plane's pole (½·log2 of the distance), misses by ½ and keeps
  its old value.

Points off by more than τ/2 drop to 12 on the edge line (2 to 21 within 4 steps), all within 0.02
of the corners or at the cone points. The other configurations change by 2e-9 at most. On the
20,000 points, lost goes from 3,460 to 480 and the over goes away. On the 70 cases, only
PEIRCE@source moves by more than 0.1 %.

### 7.5 Memory (true total = heap + array buffers + resizable buffers / peak RSS, MB)

| Case | 6d26532 | 13479d4 | Final | Reference |
|---|---|---|---|---|
| Triptychial source | 57.1 / 152.2 (48,605 evals) | 56.7 / 146.6 (46,239) | 56.4 / 153.7 (49,646) | atlas 69.0 |
| Triptychial target | 93.6 / 188.0 (514,800) | 90.2 / 179.6 (369,535) | 120.6 / 223.8 (465,914) | atlas 75.2 |
| osc2 .001 | 147.6 / 234.4 (1,838,104) | 159.5 / 252.3 (1,989,927) | 184.8 / 275.1 (2,198,303) | output 31.2 |
| PEIRCE@source | did not finish | 217.5 / 320.3 (2,662,239) | 242.8 / 391.5 (3,011,879) | output 36.1 |
| osc .01 | 705 / 780 | | not measured | output 212.9 |

Sources: `port2/mem.jsonl` (6d26532 as "head", 13479d4 as "new"), `port2/mem_final.jsonl`,
`mem2/progress.md` (osc .01 and the atlas figures).

**The compact build** (the commit after 46071a5) against 46071a5: the same digests and
evaluations on all 70 cases and on the anisotropic path (22 builds). One build at a time, two to
three runs each; true total / peak RSS, MB; build time, s:

| Case | 46071a5 | Compact | Reference |
|---|---|---|---|
| Triptychial target (464,626 evals) | 101–104 / 211–228; 11.8–13.6 | 83–85 / 189–202; 11.4–13.1 | atlas 73.9–74.8 / 158–165; 8.2 |
| Triptychial source (54,374) | 58–62 / 150–156; 1.5–1.6 | 58.6–60.3 / 152–158; 1.4–1.7 | atlas 69.7 |
| osc2 .01 (848,911) | 105–111 / 193–202; 10.9–12.2 | 94–96 / 181–201; 10.8–11.3 | output 14.4 |
| osc2 .001 (2,417,588) | 200–208 / 289–298; 31–35 | 159 / 256; 30.0 | output 39.0 |
| PEIRCE@source (347,757) | 84–88 / 187–203; 11.0–13.6 | 77–78.5 / 179–186; 11.4–12.3 | atlas 132.7; output 4.0 |
| osc .01 (13,890,065) | 931 / 1007 | 644 / 729; 190 | output 226.3 |

What it changes: FloatTable keeps keys and values apart (values Float64 or Int32), at load
0.79 to 0.88, growing ×1.3 while a segment is under 16K entries and ×1.12 after, each old buffer
given back at once (`transfer(0)`); plain buffers, as views on resizable buffers made `get` some
20 % slower on osc2. Point sets in `checked()`, `residual()` and the leaf output are typed
(SameValueZero), not string Sets: number strings were old-generation garbage. Parent records sit in
one buffer (Float64 / Int32 / Uint16 views, 566 → 355 bytes each on Triptychial target): corners
are slot or cut-point references, and `steady()` logs what it overwrites (axis, old value, clock)
so a record reads its slots as they were when it was made (`dataAt`). The stencil's gap and spread
come from one stored difference with the same arithmetic; rulers are recomputed from the stored
metric value (no evaluations). The cutter's tables and the decode vertex index are Int32 tables,
released when done.

At the peak on Triptychial target the fixed part is the same as the atlas's (base heap ~38, new
space ~14 to 16, code ~6); the builder's typed state is ~20 MB (cutter arrays 3.9, of which line
samples 2.5; records 2.7; value cache 2.6; off-grid values 2.3; vertex data 1.9; cut tables 1.7;
output pool 1.65; differences 1.3), with 2 to 5 MB of old-generation garbage.

Sources: scratch `mem3/time3.jsonl`, `time2.jsonl`, `mm2.jsonl`, `mm3.jsonl`, `cmp_vJ.txt`,
`aniso_head.txt` / `aniso_vJ.txt`.

### 7.6 Corner scans (prototypes; not rerun on the final build)

Triptychial target, dense 4 × 601² around the singular corners; PEIRCE cones (pscan). τ = .003.

| Build | Dense evaluations | Over / max | Lost | pscan over / max |
|---|---|---|---|---|
| strict (no veto) | 556,343 | 5 / 3.4e-3 | 361k | 0 / 2.3e-3 |
| cost reference | 505,198 | 6 / 3.4e-3 | 354k | 0 / 2.5e-3 |
| ruleE v4 | 536,953 | 3 / 3.2e-3 | | 0 / 2.7e-3 |
| rough r7 | 582k | **0** / 1.4e-3 | 681k (666k noise-limited) | 0 / 1.7e-3 |
| rough v3f (the base of the final build) | 369.6k | **0** / 3.3e-4 | 927k (all noise-limited) | 0 / 1.7e-3 |
| aniso_v2 | 504,411 | 15 / 3.4e-3 | 351k | 2 / 2.7e-2 |

Sources: `exp/aniso2/res_base`, `r2_cost`, `r2_v2`; `exp/ruleE/proof.md` §6; `exp/rough/proof.md`
§6, §9.

### 7.7 Step E (c16871b) against the tables above

Rule E at SPLIT_LOOK_MARGIN on inner-split fans, and the clipped leaf's (1 + N)·B with its
noise-limited verdict. The same 70 digest cases as for e9105a0 (`port2/out_P10` against `out_P9`;
the port is identical to its prototype on all 70). 45 cases are unchanged. Over: 19 → 19 (all
`tiny` and spike .001, as before); max errors equal or lower; lost points unchanged except
PEIRCE@source.

| Case | Evaluations | Unresolved | Noise-limited | Lost |
|---|---|---|---|---|
| bumps .01 / .003 / .001 | +6.2 / +10.4 / +6.8 % | 0 | 0 | 0 |
| logsing .01 / .003 / .001 | +3.4 / +10.3 / +6.6 % | 34 / 56 / 104 (was 34 / 51 / 95) | 0 | 0 |
| gridsing .01 / .003 / .001 | +4.7 / +2.3 / +1.6 % | 35 / 48 / 75 (was 24 / 48 / 75) | 0 | 0 |
| holes .001 | +1.5 % | 2 | 0 | 0 |
| steep .003 / .001 | +5.3 / +6.4 % | 0 | 0 | 0 |
| osc2 .01 / .001 | +12.4 / +10.0 % | 0 | 0 | 0 |
| kink .003 / .001 | +1.0 / +1.9 % | 0 | 0 | 0 |
| lowsing .0001 | +7.7 % | 280 (was 249) | 0 | 0 |
| Triptychial source | 49,646 → 54,374 (+9.5 %) | 97 | 0 | 0 |
| Triptychial target | 465,914 → 466,585 (+0.1 %) | 314 (was 299) | 218 (was 200) | 0 |
| 3031>3857@source | 739,019 → 736,802 (−0.3 %) | 147 (was 142) | 8 (was 0) | 0 |
| 3035>3857@source | 506,861 → 505,633 (−0.2 %) | 102 (was 97) | 8 (was 0) | 0 |
| PEIRCE>ground | 30,112 → 32,111 (+6.6 %) | 259 (was 256) | 230 (was 227) | 0 |
| PEIRCE>3857 | 424,757 → 424,914 (+0.0 %) | 340 (was 323) | 246 (was 227) | 0 |
| 3857>PEIRCE@source | 3,011,879 → 3,962,815 (+31.6 %) | 114,755 (was 82,748) | 110,915 (was 79,313) | 3,490 (was 3,455) |

The 70 cases total 13.03M → 14.37M evaluations (+10.3 %).

**Which change costs what.** With the rule E change alone, PEIRCE@source takes 3,964,489
evaluations; with the clipped-leaf change alone, 3,010,211 (against 3,011,879). Likewise
Triptychial source (54,374 / 49,646), bumps .003 (8,924 / 8,080) and osc2 .01 (848,769 / 755,091).
So the cost is rule E's certified margin, not the noise term. The noise-limited verdict on clipped
leaves saves work wherever it fires (verdict on against off; clipped leaves stopped):

| Case | Evaluations | Leaves | Stopped |
|---|---|---|---|
| Triptychial target | 466,585 against 469,428 | 60,120 against 60,338 | 24 |
| PEIRCE>3857 | 424,914 against 427,960 | 53,724 against 53,987 | 22 |
| 3031>3857@source | 736,802 against 739,019 | 85,558 against 85,757 | 15 |
| PEIRCE@source | 3,962,815 against 3,964,489 | 870,777 against 870,931 | 15 |

noisy4 has no clipped leaves (2,466 / 3,282 / 5,843 evaluations, 273 noise-limited at .001).

### 7.8 Path-specific noise limit

The veto (since 8056154) and rule E (since c16871b) charge (M + 1)·B with M = SPLIT_LOOK_MARGIN 5.3
on a fan with an inner side split, so a leaf of pure noise passes there only if 11.6·B ≤ τ. The
verdict used k = 5, so a leaf with 5·B < τ ≤ 11.6·B could neither pass nor be noise-limited: it split
down to the resolution. Now one helper, pureNoise(M) = M + (M + 1) (within(M·m, M + 1) at m = B),
gives each leaf the limit of the path that would accept it: pureNoise(5.3) = 11.6 on inner-split fans,
pureNoise(UNTRUSTED_MARGIN 2) = 5 elsewhere. It drives the verdict, the probe threshold, the
confirmation, the ring and the NOISY flag, so the charge and the verdict cannot drift apart again.
Step E against the fix (70 cases; 63 identical; no new overs; max errors equal or lower):

| Case | Evaluations | Unresolved | Noise-limited |
|---|---|---|---|
| 3857>PEIRCE@source | 3,962,815 → 1,942,807 (−51 %; 3,011,879 at bf508ff) | 114,755 → 45,135 | 110,915 → 43,961 |
| Triptychial target | 466,585 → 464,850 | 314 → 251 | 218 → 159 |
| PEIRCE>ground | 32,111 → 30,374 | 259 → 198 | 230 → 173 |
| PEIRCE>3857 | 424,914 → 423,285 | 340 → 279 | 246 → 189 |
| noisy4 .001 | 5,843 → 5,399 | 273 → 256 | 273 → 256 |
| osc2 .01 / .003 | +142 / +129 | 0 | 0 |

The 70 cases total 14.37M → 12.35M evaluations. PEIRCE@source loses 3,499 points (3,490 before).
The clipped-leaf noise harness (accepted leaves, measurements moved by up to B/b_i) held: error /
(K + N·B) at most 0.73 and (error + B)/τ at most 0.40 over 1.24M draws on Triptychial target,
PEIRCE>3857 and 3031>3857@source.

### 7.9 Splits in one axis (b55be19 with the anisotropic hint against e408526)

The 70 digest cases plus five 1-D fields (ridge, wave1d, steepdiag, ring, kinky) at .01, .003 and
.001: 85 builds, the digest harness (20,000 seeded points; 256² grid digest). With
the default (no hint) all 85 are identical to e408526 (digests and evaluations), and the golden
fixture is unchanged; the one-axis columns force the hint on (`SurfaceBuilder.ANISOTROPIC = true`).

| Set | Evaluations, geomean (range) | Patches, geomean | Over | Lost |
|---|---|---|---|---|
| Stress (58) | 0.890 (0.082 steep .001 to 1.151 noisy4 .001) | 0.870 | 19 → 19 | 22,088 → 22,526 (noisy4 .001: +440; spike .001: 2 → 0) |
| 1-D fields (15) | 0.649 (0.283 wave1d .001 to 1.001) | 0.597 | 0 → 0 | 0 → 0 |
| Triptychial (2) | 1.003 (1.000 to 1.005) | 1.002 | 0 → 0 | 0 → 0 |
| Projection pairs (10) | 0.989 (0.921 PEIRCE@source to 1.000) | 0.992 | 0 → 0 | 460 → 464 (PEIRCE@source 455 → 459) |

Every case is at most 1.018× (logsing .01) except noisy4 .001 (1.151×). That one makes no one-axis
split: its noise is drawn in call order, so the axis fit's extra samples change the field itself;
with position-hashed noise (noisy4h, the aniso3 prototype) both builds are identical.

| Case | Evaluations | × | Patches | Data bytes | Largest aspect |
|---|---|---|---|---|---|
| steep .01 / .003 / .001 | 239,706 / 391,096 / 766,044 → 37,075 / 48,910 / 62,911 | 0.155 / 0.125 / 0.082 | 209,038 → 12,486 (.001) | 2,563,978 → 157,826 (.001) | 32 / 32 / 128 |
| ridge .001 | 159,215 → 47,015 | 0.295 | 41,808 → 9,766 | 513,828 → 122,402 | 16 |
| wave1d .001 | 352,139 → 99,588 | 0.283 | 65,536 → 17,439 | 811,360 → 222,111 | 16 |
| steepdiag .001 | 755,622 → 702,921 | 0.930 | 209,835 → 187,465 | | 2 |
| ring .001 | 411,234 → 385,244 | 0.937 | 107,032 → 99,424 | | 8 |
| kink .001 | 24,763 → 19,512 | 0.788 | 4,250 → 3,510 | | 4 |
| spike .001 | 637,402 → 554,321 | 0.870 | 179,735 → 148,533 | | 1 (unresolved 5,935 → 948) |
| osc2 .003 | 1,020,068 → 1,028,845 | 1.009 | 262,144 → 262,432 | | 2 |
| Triptychial source / target | 54,374 / 464,626 → 54,655 / 464,623 | 1.005 / 1.000 | | | 1 |
| PEIRCE@source | 347,757 → 320,168 | 0.921 | 69,229 → 64,612 | 1,040,014 → 951,538 | 4 (unresolved 9,460 → 8,866) |

**Scans** (0 over in all): dense corner scan (G = 600) 464,626 → 464,623 evaluations, max 4.3e−4,
lost 1,076,283 unchanged; PEIRCE cones 30,374 → 29,647, max 1.5e−3, lost 48,272 → 45,338.

**Time and memory** (one build at a time; two runs each; digest harness peak heap / heap + array
buffers, MB):

| Case | Build time, s | Peak heap | Heap + buffers |
|---|---|---|---|
| Triptychial target | 12.8, 13.1 → 13.0, 13.8 (+4 %) | 78.0, 76.2 → 77.9, 76.7 | 83.6, 86.0 → 87.9, 85.9 |
| PEIRCE@source | 13.7, 13.0 → 12.0, 11.4 (−12 %) | 55.0, 63.2 → 67.9, 57.3 | 59.9, 68.0 → 72.4, 61.8 |

The axis fit runs on every failing leaf that qualifies (its rows cached per fan shape); osc2 .003
takes about 1.1× the time for 1.009× the evaluations.

### 7.10 The smoothness given (certified mode, 3.13) against 50f936b

The 70 digest cases (20,000 seeded points, 256² grid digest), each built without the option and
with K. Without the option every case is identical to 50f936b (digests, evaluations and the
value dumps). K for the stress fields comes from their formulas:
- Gaussians: Cramér's bound on Hermite functions, h·1.0865²·2^(5/2)·√120·e^(−d²/2ρ²)/ρ⁵.
- Logarithmic singularities: 1.01·24·scale/d⁵.
- tanh⁽⁵⁾: its sup on the box, by a scan.
- Noisy fields: their smooth part's (243).
- null on holes, jumps, cracks, throws and the spike's strip.

K for Triptychial and the projection pairs is an *estimate*, not derived from the formulas (8).
An offline survey takes 5th differences in 4 directions at two spacings on 64 × 64 tiles, times 4.
A tile is null where the field is undefined or where the spacings disagree by more than 4×. The
survey's 0.95M evaluations per case are not counted.

| Set | Evaluations, geomean against HEAD | Total | Over |
|---|---|---|---|
| All 70 | 1.227 | 9.50M → 12.66M (1.33×) | 4 cases → 1 (spike .001: 2 → 2) |
| The 66 where HEAD has no over | 1.091 | | 0 → 0 |

Evaluations per patch, pooled: 3.75 → 2.63. 13 cases are cheaper (< 0.98×), 23 dearer
(> 1.02×), and 34 within 2 %. Certification costs more than HEAD's tests on most refined fields,
because it must make K's worst case small on every leaf (5.9, item 5). It is cheaper where a
coarser start grid suffices. It is sound where HEAD is not: `tiny` (HEAD's start grid misses
the bump, 4 to 7 over) costs 15 to 22×. The prototype's lattice reconstruction (dropped, 3.13)
gave 1.237 and 1.73× in total. One-axis splits under K gave 1.257 (steep 1.55× dearer than without
them; 3.13 says why they cannot pay with a single K).

| Case | HEAD | Over | With K | Over | Ratio | Start depth | Evaluations / patch |
|---|---|---|---|---|---|---|---|
| smooth:.01 | 2313 | 0 | 681 | 0 | 0.29 | 3 | 2.3 → 2.7 |
| smooth:.003 | 2313 | 0 | 681 | 0 | 0.29 | 3 | 2.3 → 2.7 |
| smooth:.001 | 2505 | 0 | 2313 | 0 | 0.92 | 4 | 2.4 → 2.3 |
| bumps:.01 | 6100 | 0 | 40660 | 0 | 6.67 | 4 | 3.7 → 2.3 |
| bumps:.003 | 8924 | 0 | 56752 | 0 | 6.36 | 4 | 3.9 → 2.3 |
| bumps:.001 | 12867 | 0 | 66181 | 0 | 5.14 | 4 | 3.9 → 2.3 |
| tiny:.01 | 2313 | 4 | 34267 | 0 | 14.81 | 4 | 2.3 → 2.3 |
| tiny:.003 | 2313 | 6 | 37216 | 0 | 16.09 | 4 | 2.3 → 2.3 |
| tiny:.001 | 2313 | 7 | 50254 | 0 | 21.73 | 4 | 2.3 → 2.3 |
| logsing:.01 | 8555 | 0 | 12275 | 0 | 1.43 | 4 | 3.6 → 3.0 |
| logsing:.003 | 12777 | 0 | 18584 | 0 | 1.45 | 4 | 3.6 → 3.0 |
| logsing:.001 | 17177 | 0 | 31980 | 0 | 1.86 | 4 | 3.5 → 2.8 |
| gridsing:.01 | 7308 | 0 | 11470 | 0 | 1.57 | 4 | 3.5 → 2.9 |
| gridsing:.003 | 9668 | 0 | 13602 | 0 | 1.41 | 4 | 3.5 → 3.0 |
| gridsing:.001 | 13296 | 0 | 21133 | 0 | 1.59 | 4 | 3.6 → 2.9 |
| holes:.01 | 8544 | 0 | 8091 | 0 | 0.95 | 4 | 5.7 → 5.4 |
| holes:.003 | 8957 | 0 | 9818 | 0 | 1.10 | 4 | 5.8 → 4.7 |
| holes:.001 | 10293 | 0 | 11477 | 0 | 1.12 | 4 | 6.2 → 4.8 |
| throws:.01 | 2602 | 0 | 2602 | 0 | 1.00 | 4 | 2.6 → 2.6 |
| throws:.003 | 2602 | 0 | 2602 | 0 | 1.00 | 4 | 2.6 → 2.6 |
| throws:.001 | 2602 | 0 | 2602 | 0 | 1.00 | 4 | 2.6 → 2.6 |
| periodic:.01 | 3520 | 0 | 8928 | 0 | 2.54 | 4 | 3.4 → 2.2 |
| periodic:.003 | 5568 | 0 | 8928 | 0 | 1.60 | 4 | 5.4 → 2.2 |
| periodic:.001 | 13776 | 0 | 8928 | 0 | 0.65 | 4 | 3.5 → 2.2 |
| noisy7:.01 | 2313 | 0 | 681 | 0 | 0.29 | 3 | 2.3 → 2.7 |
| noisy7:.003 | 2313 | 0 | 681 | 0 | 0.29 | 3 | 2.3 → 2.7 |
| noisy7:.001 | 2505 | 0 | 2313 | 0 | 0.92 | 4 | 2.4 → 2.3 |
| noisy4:.01 | 2466 | 0 | 681 | 0 | 0.28 | 3 | 2.4 → 2.7 |
| noisy4:.003 | 3282 | 0 | 681 | 0 | 0.21 | 3 | 3.2 → 2.7 |
| noisy4:.001 | 5399 | 0 | 4909 | 0 | 0.91 | 4 | 5.1 → 4.3 |
| jump:.01 | 5840 | 0 | 5844 | 0 | 1.00 | 4 | 3.8 → 3.8 |
| jump:.003 | 5840 | 0 | 5844 | 0 | 1.00 | 4 | 3.8 → 3.8 |
| jump:.001 | 5840 | 0 | 5844 | 0 | 1.00 | 4 | 3.8 → 3.8 |
| steep:.01 | 239706 | 0 | 508942 | 0 | 2.12 | 4 | 3.5 → 2.3 |
| steep:.003 | 391096 | 0 | 1028881 | 0 | 2.63 | 4 | 3.8 → 2.3 |
| steep:.001 | 766044 | 0 | 1302357 | 0 | 1.70 | 4 | 3.7 → 2.3 |
| crack:.01 | 3718 | 0 | 3718 | 0 | 1.00 | 4 | 3.4 → 3.4 |
| crack:.003 | 3718 | 0 | 3718 | 0 | 1.00 | 4 | 3.4 → 3.4 |
| crack:.001 | 4436 | 0 | 4441 | 0 | 1.00 | 4 | 3.6 → 3.6 |
| allnull:.01 | 609 | 0 | 609 | 0 | 1.00 | 4 | – → – |
| allnull:.003 | 609 | 0 | 609 | 0 | 1.00 | 4 | – → – |
| allnull:.001 | 609 | 0 | 609 | 0 | 1.00 | 4 | – → – |
| erratic:.01 | 4934 | 0 | 4972 | 0 | 1.01 | 4 | 2.8 → 2.8 |
| erratic:.003 | 4934 | 0 | 4972 | 0 | 1.01 | 4 | 2.8 → 2.8 |
| erratic:.001 | 5126 | 0 | 5036 | 0 | 0.98 | 4 | 2.9 → 2.8 |
| osc2:.01 | 848911 | 0 | 891586 | 0 | 1.05 | 4 | 3.2 → 2.3 |
| osc2:.003 | 1020068 | 0 | 2363545 | 0 | 2.32 | 4 | 3.9 → 2.3 |
| osc2:.001 | 2417588 | 0 | 2363545 | 0 | 0.98 | 4 | 3.4 → 2.3 |
| kink:.01 | 3412 | 0 | 3412 | 0 | 1.00 | 4 | 3.3 → 3.3 |
| kink:.003 | 12414 | 0 | 12405 | 0 | 1.00 | 4 | 5.2 → 5.2 |
| kink:.001 | 24763 | 0 | 24758 | 0 | 1.00 | 4 | 5.8 → 5.8 |
| spike:.01 | 2605 | 0 | 2605 | 0 | 1.00 | 4 | 2.5 → 2.5 |
| spike:.003 | 3005 | 0 | 3005 | 0 | 1.00 | 4 | 2.9 → 2.9 |
| spike:.001 | 637402 | 2 | 644292 | 2 | 1.01 | 4 | 3.5 → 3.5 |
| infinity:.01 | 2550 | 0 | 2550 | 0 | 1.00 | 4 | 2.5 → 2.5 |
| infinity:.003 | 2550 | 0 | 2550 | 0 | 1.00 | 4 | 2.5 → 2.5 |
| infinity:.001 | 2742 | 0 | 2646 | 0 | 0.96 | 4 | 2.7 → 2.6 |
| lowsing:.0001 | 40517 | 0 | 131444 | 0 | 3.24 | 4 | 3.4 → 2.3 |
| trip:source | 54374 | 0 | 54356 | 0 | 1.00 | 4 | 4.2 → 4.2 |
| trip:target | 464626 | 0 | 464568 | 0 | 1.00 | 4 | 7.8 → 7.8 |
| proj:EPSG:3035→EPSG:3857 | 2337 | 0 | 2337 | 0 | 1.00 | 4 | 2.3 → 2.3 |
| proj:EPSG:3031→ground | 2313 | 0 | 2313 | 0 | 1.00 | 4 | 2.3 → 2.3 |
| proj:EPSG:3857→EPSG:3035@source | 2337 | 0 | 2337 | 0 | 1.00 | 4 | 2.3 → 2.3 |
| proj:EPSG:3031→EPSG:3857@source | 1480 | 0 | 1480 | 0 | 1.00 | 4 | 3.3 → 3.3 |
| proj:EPSG:3857→ground | 3488 | 0 | 5216 | 0 | 1.50 | 4 | 3.4 → 2.4 |
| proj:EPSG:3035→EPSG:3857@source | 1363 | 0 | 1366 | 0 | 1.00 | 4 | 10.5 → 10.8 |
| proj:EPSG:PEIRCE→ground | 30374 | 0 | 30405 | 0 | 1.00 | 4 | 4.8 → 4.8 |
| proj:EPSG:PEIRCE→EPSG:3857 | 423575 | 0 | 423542 | 0 | 1.00 | 4 | 8.0 → 7.9 |
| proj:EPSG:3857→EPSG:PEIRCE@source | 347757 | 0 | 347807 | 0 | 1.00 | 4 | 5.0 → 5.0 |
| proj:EPSG:3031→EPSG:4326@source | 1519945 | 0 | 1520186 | 0 | 1.00 | 4 | 3.4 → 3.4 |

### 7.11 Supplied boundary curves (3.14) against 2ad3acc

**The 70 digest cases** (20,000 seeded points, 256² grid digest, value dumps):

- 68 are identical to 2ad3acc in digest, evaluations and value dump: every case without curves.
  Only trip:target and PEIRCE>3857 have curves.
- Total evaluations: 9,503,039 → 8,715,669 (−8.3 %).
- No case gains an over, a lost or a spurious point, or a larger max error.

| Case | Evaluations | Curve points | Unresolved | Max error | Over / lost / spurious | Boundary band, max (p99) | Build ms | Recovered paths |
|---|---|---|---|---|---|---|---|---|
| trip:target, 2ad3acc | 464,626 | – | 251 | .0021 | 0 / 0 / 0 | 1,100 m (2.7 m) | 8,703 | 196 |
| trip:target, curves | 47,623 | 9,494 | 165 | .0021 | 0 / 0 / 0 | 1.44 m (0.77 m) | 1,344 | 196 * |
| PEIRCE>3857, 2ad3acc | 423,575 | – | 278 | .0014 | 0 / 0 / 0 | 427 m (2.1 m) | 6,777 | 276 |
| PEIRCE>3857, curves | 53,208 | 6,986 | 198 | .0014 | 0 / 0 / 0 | 1.98 m (1.95 m) | 1,245 | 276 |

How to read the table:

- **Curve points** are forward-transform calls on the edges, not field evaluations. They are
  counted in `stats.curves.curveEvaluations`; the side probes add 4 field evaluations per case.
- **The band** is measured: the distance of the surface's domain edge from the true edge, at
  200,000 points. The certified band is 0.81 grid units on both curve cases (0.57 m), within
  the allowance. The measured band is larger. The rest lies outside the certificate: the
  difference between the edge's forward image and where the field's at() turns null, plus
  the measurement's own precision.
- **Unresolved** falls by 86 and 80 leaves. These were boundary leaves at the grid floor that
  the mesh could not follow; no curve leaf is unresolved.

Curve stats on both cases:

| Case | Curve leaves | With slabs | Coverage / interior fails | Curve cuts | Forward-difference cuts |
|---|---|---|---|---|---|
| trip:target | 143 | 143 | 0 / 0 | 577 | 0 |
| PEIRCE>3857 | 228 | 228 | 0 / 0 | 1,060 | 0 |

All curves are certified on both cases, and none is rejected.

**at() and contour time** (medians, 8 alternating runs per build in separate processes):

| Case | at(), ns per call | Contour extraction, ms |
|---|---|---|
| trip:target | 135 → 131 (ranges 128–148, 127–140) | 430 → 438 (395–458, 399–494) |
| PEIRCE>3857 | 138 → 123 (133–225, 121–130) | 408 → 425 (370–446, 393–448) |

On the atlas's own queries, which crowd at the boundary, at() takes 44 ms against 36 ms per
421,787 queries on trip:target. This is the side lookup of 3.14, after the cell grid; a scan of
every part took 52 ms.

**Memory** (memory harness of 7.5; medians of 5):

| Case | Peak true total, MB | Peak RSS, MB | Surface held, MB |
|---|---|---|---|
| trip:target | 84.0 → 79.7 | 195.4 → 193.7 | 3.95 → 1.33 |
| PEIRCE>3857 | 79.2 → 61.5 | 188.3 → 183.1 | 3.52 → 1.16 |

The surface's data falls from 1,332,299 to 273,718 bytes on trip:target.

**Bend bound check** (`docs/proofs/curves/koebe.mjs`): over 4,096 chords per curve, the largest
deviation is 0.785 (PEIRCE) and 0.592 (Triptychial) of the bound. The Cauchy–Riemann residual
is 8e−7 and 1.9e−6, with det J > 0. The tears are found at 0.00 to 0.05° and −60.00 to 45.00°.
(The −60° was a scan artefact at the seam; the tears are now derived, 7.12.)

\* 195 before the ContourAtlas snap fix (8). The level-3.25 path along the N hole is real, but
the atlas dropped it because of an ulp rounding in `#snapInside()`.

### 7.12 Derived tears, PEIRCE's inverse, and more bounded pairs, against 49ee9a7

Four changes (`docs/proofs/curves/` §3.1, §9, §10):

- **The tears are derived.** Triptychial's are the equator and its image under the rotation,
  between −45° and 45° (not −60°). The bound's disk grows (R from 1.82a to 2.26a on the
  Triptychial south edge), so the old bound was sound but loose.
- **PEIRCE's inverse is exact at its singular points.** The corner slivers of 8 were
  `locate()` failures because `horizontalInverse()` took acos of a value near 1 and lost half
  its digits there. It now uses sin²φ = cos²m·cos²n and half-angle forms. The worst round trip
  falls from 5.5e−7 K to 6.9e−14 K. Triptychial and 3857>PEIRCE@source use the same inverse.
- **Stencils keep to one side of the fold** (8). PEIRCE's and Triptychial's forward maps jump
  by 0.5 m across the (rotated) equator. A stencil point on the other side of it from the
  stencil's centre now reads as outside, and `areaScale()` takes one-sided quadrants, shrinking
  them by their own bend until they fit (option `cut`).
- **More pairs carry a bound,** and the certified march ends chords at breaks (3.14), so the
  image of a rectangle certifies with one bound per side.

**The 70 digest cases** (20,000 seeded points):

- 65 are identical to 49ee9a7 in digest, evaluations and value dump.
- Total evaluations: 8,715,669 → 8,425,550 (−3.3 %).
- No case gains an over, a lost or a spurious point, or a larger max error.

| Case | Evaluations | Unresolved (area) | Noisy | Max error | Over / lost / spurious | Recovered paths | Path error max (over .005) |
|---|---|---|---|---|---|---|---|
| trip:target | 47,623 → 48,015 | 165 → 101 (760,405 → 45) | 144 → 0 | .0021 → .0014 | 0 / 0 / 0 | 196 → 212 | .00417 → .00506 (0 → 3) |
| trip:source | 54,374 → 54,963 | 97 → 104 (54,726 → 58,162) | 0 → 0 | .00077 → .00077 | 0 / 0 / 0 | 210 → 204 | .403 → .00498 (5 → 0) |
| PEIRCE>3857 | 53,208 → 55,449 | 198 → 107 (216,497 → 49) | 173 → 0 | .0014 → .0014 | 0 / 0 / 0 | 276 → 296 | .00532 → .00503 (1 → 1) |
| PEIRCE>ground | 30,374 → 32,481 | 198 → 107 (215,047 → 48) | 173 → 0 | .0013 → .0012 | 0 / 0 / 0 | 250 → 268 | .005 → .005 (0 → 0) |
| 3857>PEIRCE@source | 347,757 → 52,309 | 9,460 → 144 | 6,535 → 0 | .0016 → .0016 | 0 / 455 → 0 / 0 | 266 → 297 | .00993 → .00529 (11 → 1) |

How to read the table:

- **The target cases cover more.** At 49ee9a7 the field itself read null near the singular
  points (on Triptychial target, 52,326 of 160,000 points of a 24 m grid around them): the
  lost digits made `locate()` reject them. Those regions were unresolved or noise-limited
  leaves; now they are defined and fitted. With the inverse fix alone the target cases took
  55,123, 57,626 and 34,792 evaluations; the one-sided stencils, smooth across the fold, bring
  them down to the figures above.
- **3857>PEIRCE@source** evaluates the same inverse in its stencils. Its noise came from the
  lost digits, and goes away with them. (Its stencils map into 3857, which has no fold.)
- **trip:source** changes with the fold only: its stencils crossed it too. Five recovered
  paths there missed their level by .022 to .40, each at its end, within 1e−7 of the width of
  a singular point, where the field's stencils crossed the fold; now none misses by .005. Six fewer paths are
  recovered and 7 more leaves are unresolved (3,400 more units of area).
- **The recovered-path errors** are the extracted contours against the field. On trip:target
  three paths miss by just over .005 (.00503, .00504 and .00506, levels −11.75 and −11.25),
  each next to its end on the extent's edge, 3.7 km from a polar singular point. The surface
  is within 2e−4 of the field at those points: the miss is ContourAtlas's fit of the surface's
  contour (its acceptance is .01), 13 m of position where the field changes by 3.9e−4 per
  metre. With the inverse fix alone there were two (.00504 and .00501, at the same places).
  At 49ee9a7 the field was null there.

**The 200,000-point checks** (target mode, against 49ee9a7):

| Pair | Evaluations | Curve | Curve points | Band certified (grid units) | Band measured, max (of the width) | Max error | Over / lost / spurious |
|---|---|---|---|---|---|---|---|
| trip:target | 47,623 → 48,015 | certified | 9,494 → 8,984 | .81 → .93 | 3.0e−8 → 3.2e−8 | .0021 → .0014 | 0 / 0 / 0 |
| PEIRCE>3857 | 53,208 → 55,449 | certified | 6,986 → 6,986 | .81 → .81 | 4.2e−8 → 4.2e−8 | .0014 → .0014 | 0 / 0 / 0 |
| PEIRCE>ground | 30,374 → 32,481 | – | – | – | – | .0014 → .0014 | 0 / 0 / 0 |
| 3031>3857 | 9,261 → 8,946 | uncertified → certified | 278,530 → 111,963 | – → .81 | 1.8e−8 → 3.5e−7 | 6.2e−4 → 6.2e−4 | 0 / 0 / 0 |
| 3857>3031 | 3,102 → 3,140 | uncertified → certified | 23,297 → 10,844 | – → .81 | 1.1e−8 → 7.9e−8 | 2.4e−6 → 2.4e−6 | 0 / 0 / 0 |
| 3857>3035 | 1,526 → 1,613 | uncertified → certified | 14,083 → 29,838 | – → .81 | 3.1e−8 → 2.1e−8 | 5.2e−5 → 5.2e−5 | 0 / 0 / 3 → 3 |

3035>3857, 3031>ground and 3857>ground are unchanged.

- **The measured band on 3031>3857 grows** from 1.8e−8 to 3.5e−7 of the width (3.4 m): the
  uncertified sampling had placed 16,385 vertices, the certified march places 4,740, each
  chord within its certified sagitta (0.81 grid units). The band stays within the allowance.
- The 3 spurious points on 3857>3035 are the same points before and after.

**Dense corner scan** (points in boxes of 2e−3, 2e−4 and 2e−5 of the width around each
singular point; lost = field defined, surface null):

| Case | Box 2e−3: defined, lost | Box 2e−4: defined, lost, over (max error) | Box 2e−5: defined, lost |
|---|---|---|---|
| trip:target | 45,892 → 45,900, 1,959 → 28 | 42,448 → 45,900, 42,398 → 2,109, 0 → 0 (.00014 → .0012) | 8,440 → 45,900, all lost |
| PEIRCE>3857, PEIRCE>ground | 46,044 → 46,050, 1,605 → 36 | 42,596 → 46,050, 42,596 → 2,593, 0 → 0 (– → .0012) | 7,320 → 46,050, all lost |

- The field is now defined at every scanned point but the 4 to 6 within 10 m of a singular
  point (at 49ee9a7 it was null on most of the inner boxes). The innermost box is all
  unresolved, as below the resolution.
- With the inverse fix alone, PEIRCE had one point over (0.00317 = 1.06 τ, 126 m and 1,765 m
  from (0, −K)): the field's stencils crossed the fold there, at |x| < 42 m, and creased it by
  4e−3. With the one-sided stencils the crease is gone (`tests/geo/distortion_field_node.mjs`
  checks the second differences across it) and so is the over.

**The contour atlas** (`tests/fixtures/contour_atlas_digests.json`): only the
`FROST:TRIPTYCHIAL>EPSG:3857` digests change. Per stage against 49ee9a7 (the atlas has 4 steps
per unit; levels are step/4):

- Each of the 178, 187 and 188 old paths (coarse, medium, fine) has a counterpart at the same
  step (distances between control polygons, in fractions of the width). Those that moved by
  more than 1e−4 lie within 3.3e−4 of a singular point, except:
  - two step −1 (level −0.25) paths, near (0.016, 0.006) and (0.5, 0.248) of the extent,
    which moved by up to 0.062, 0.021 and 0.0059 in the three stages. The field is nearly flat
    there; in the final stage both old and new paths lie within 2.2e−4 of their level on the
    field (new: within 1.6e−4).
  - two step −2 paths (0.0014, coarse), two step −4 (2.2e−4, medium) and two step −8
    (1.2e−4, fine).
- 33, 25 and 24 new paths, at steps −47 to −38 (levels −11.75 to −9.5), all within 3.2e−4 of a
  singular point: the region now defined.
- Unresolved components 44, 76 and 106 → 1, 1 and 1; omitted components 31 → 0 in the final
  stage; max sampled error in the final stage .0090 → .0038.

### 7.13 Clipped leaves under K (3.13) against 49ee9a7

The 70 digest cases, built with K in three ways: 49ee9a7; the new constants with clipped leaves
decided as before (`SurfaceBuilder.CLIP_SMOOTH = false`, the SARD_DELTA change alone); and the
new build. *K* is 7.10's K. *KX* is the same, except that a box crossing the domain's boundary
reads the K of the field's smooth extension (3.13): holes 9⁵, throws 0, crack and infinity
243, and the projection survey taken on the source widened to ±89° (the formula continued past
the 3857 world's edge).

- **Without K** every case is identical to 49ee9a7: digests, evaluations per kind, recovered
  contours and value dumps.
- **Overs.** None gained: 2 on spike .001 in every run, as before. lost and spurious are
  unchanged (22,911 lost points, the same cases). The largest error grew only on holes .003
  (KX: 1.97e-4 → 2.05e-4) and crack .01, .003 (KX: 4.06e-5 → 4.41e-5), all far within τ.

| Run | Evaluations, total | Geomean | Largest ratio | Accepted leaves certified | Clipped leaves certified / not |
|---|---|---|---|---|---|
| K, 49ee9a7 | 11,874,420 | | | – | – |
| K, new constants only | 12,004,577 | 1.0027 | 1.108 (steep .003) | 991,122 of 1,067,017 (92.9 %) | 0 / – |
| K, new | 12,007,848 | 1.0075 | 1.159 (gridsing .01) | 991,825 of 1,067,313 (92.9 %) | 162 / 2,928 |
| KX, 49ee9a7 | 11,865,414 | | | – | – |
| KX, new constants only | 11,995,571 | 1.0027 | 1.108 (steep .003) | 991,609 of 1,066,420 (93.0 %) | 0 / – |
| KX, new | 12,009,183 | 1.0207 | 1.433 (holes .01) | 992,961 of 1,066,746 (93.1 %) | 789 / 2,186 |

Every clipped leaf left uncertified is `clipUnknown`: K null on its box. None is `clipInexact`.
The SARD_DELTA change at the leaf's centre (3.13) costs 1.1 % in total: steep .003 1.108×,
the rest within 1 %.

Where the extension's K is known, every accepted leaf is certified:

| Case (KX) | Evaluations, 49ee9a7 → new | Certified, constants only → new | Exact cuts |
|---|---|---|---|
| holes .01 | 7,485 → 10,729 | 188 / 434 → 434 / 434 | 272 |
| holes .003 | 12,970 → 15,836 | 752 / 1,010 → 1,010 / 1,010 | 272 |
| holes .001 | 13,432 → 18,047 | 764 / 1,034 → 1,142 / 1,142 | 330 |
| throws (each τ) | 328 → 382 | 12 / 16 → 16 / 16 | 5 |
| crack .01 | 1,919 → 1,785 | 32 / 82 → 64 / 64 | 50 |
| crack .003 | 2,220 → 1,785 | 32 / 94 → 64 / 64 | 50 |
| crack .001 | 4,406 → 4,415 | 192 / 280 → 256 / 256 | 98 |
| infinity .01 | 802 → 888 | 60 / 64 → 64 / 64 | 11 |
| infinity .003 | 1,022 → 888 | 60 / 73 → 64 / 64 | 11 |
| infinity .001 | 2,548 → 2,714 | 244 / 256 → 256 / 256 | 21 |

- **The extra probes are the exact cuts.** A bisected cut point where K is known takes
  4th-order stencils (3.13) in place of a forward difference: 1,130 cuts, 10,717 more
  gradient evaluations (9.5 per cut, against the forward difference's 2). They are most of the
  holes cost. Crack and infinity get cheaper: certified pieces need no split to follow the
  boundary.
- **Run time.** The run-time Sard bounds cost CPU: holes .01 builds in 4.2 s against 1.1 s.
- **gridsing .01 costs 1.16× under K and KX for nothing certified.** Leaves whose parent has
  chords near the singular points were accepted on prediction. They now fail their clipped
  bound (K grows as 1/d⁵) and split until K is null (8).

**K plus curves.** trip:target and PEIRCE>3857 (KX: the extension past the 3857 world's edge):

| Case | Evaluations | Accepted | Certified | Clipped certified / K null | Curve leaves | Over |
|---|---|---|---|---|---|---|
| trip:target, 49ee9a7 | 47,586 | 1,948 | – | – | 143 | 0 |
| trip:target, new | 48,523 | 1,990 | 137 | 40 / 176 | 160 | 0 |
| PEIRCE>3857, 49ee9a7 | 52,342 | 2,023 | – | – | 214 | 0 |
| PEIRCE>3857, new | 52,342 | 2,023 | 141 | 0 / 340 | 214 | 0 |

K is null on most of both cases, not only on the curves. The survey's 64 × 64 tiles are null
along the interruption seams, at the poles, where the field blows up and the spacings disagree,
and on the extent's frame. A leaf's box of 10 sides meets one of them almost everywhere
(7.10's K left 84 and 141 leaves certified there). Every accepted clipped leaf whose box avoids
them is certified (40 on trip:target). A derived K (8) is what these cases need.

**The unit test** (`tests/core/surface_builder_clip_smooth_node.mjs`) is a disc with its circle
supplied and a bump 2.7 τ high, 1/400 of the extent wide, 0.028 inside the circle, with its
true K. Without K the bump is missed (error 0.0078 against τ = .003, 6,305 evaluations). It is
also missed under K with clipped leaves decided as before (13,369 evaluations, 887 of 1,127
leaves certified). With them certified it is found (error 2e−5, 24,058 evaluations). All 1,906
accepted leaves are certified, 178 of them clipped.

**One-axis splits under K** (a prototype, not built). With the anisotropic hint forced on,
every one-axis leaf is accepted only where its clipped bound under K passes. On bumps .003:
52 + 13 one-axis splits, 223 such leaves all certified, 0 over, 57,372 → 57,684 evaluations.
osc2 .003 takes none. steep .003 did not finish in 15 minutes. The cause, and a fix, are in
3.13 (*K per partial*): the axis choice kept splitting tall leaves in x, which K·h⁵
fails whatever their width, down to the grid floor. With the remainder-aware choice every case
finishes, all leaves certified and 0 over, but at 1.00 to 1.065× the square build's
evaluations:

| Case (K, hint on) | Squares | One-axis, certified at run time | One-axis splits | Leaves certified at run time |
|---|---|---|---|---|
| steep .01 | 509,111 | 531,863 (1.045) | 1,110 | 2,608 |
| steep .003 | 1,139,732 | 1,213,519 (1.065) | 3,386 | 7,372 |
| ridge .001 | 525,840 | 548,243 (1.043) | 588 | 1,299 |
| steepdiag .001 | 1,472,746 | 1,485,003 (1.008) | 636 | 1,895 |
| bumps .003 | 57,372 | 57,324 (0.999) | 7 | 24 |
| osc2 .003 | 2,363,545 | 2,362,655 (1.000) | 0 | 0 |
| wave1d .001 | 588,613 | 588,613 | 0 | 0 |
| kinky .001 | 23,947 | 23,964 | 0 | 0 |

(The few evaluations gained or lost without a one-axis split are the axis fit's samples.)
Without K, the same fields with the hint take 37,075 (steep .01), 48,910 (steep .003),
47,015 (ridge .001) and 99,588 (wave1d .001): 6 to 23 times fewer, uncertified. With K per
partial the same fronts are certified with fewer evaluations than either (7.15).

### 7.14 DistortionField's fourth-order stencil refinement against 9bdd2a7

`areaScale()` takes fourth-order differences where the error model says the second-order
area's error may exceed 1e-8 (`docs/proofs/stencil/`). It reuses the stencil's centre, which at()
has already evaluated. DistortionSmoothness's caps are now derived from the same model.

- **at() against the closed forms** (5,000 seeded points per case, before → after):
  - 3035>3857@source: p99 3.2e-8 → 2.8e-9, max 2.0e-5 → 5.7e-8.
  - 3031>4326@source: p99 1.7e-7 → 3.7e-9. The max, 2.9e-4, is unchanged: it lies in the shrink
    zone within 0.09° of the pole.
  - 3857>ground: p99 7.2e-9 → 6.0e-9.
  - Other cases: unchanged.
  - Near the antipode: 1.5e-3 → 5.2e-6 at 1°, and 2.0e-5 → 2.4e-7 at the new cap's 2.92°.
- **Cost per at()** (5,000 points per case, the best of 5 runs):
  - Transforms per at(): one fewer on most cases, e.g. trip:source 12 → 10, 3857>ground 7 → 6.11.
  - Time over the 12 cases: 37.8 → 35.3 µs (−6.8%).
  - Per case, the changes lie within the run-to-run spread of about 10%.
- **Caps**: 8° → 2.92° about 3035's antipode, and 1° → 0.125° about 3031's north pole.
- **70-case suite** (KMODE none):
  - Over (19), lost (22,093), spurious (0) and the max error are unchanged in every case.
  - 7 digests change; their stats are identical. 3035>3857@source keeps its digest at
    1,363 → 1,272 evaluations.
- **Provable-K mode** (the 12 projection cases):
  - Over 0, lost and max unchanged, and the certified area is unchanged.
  - Evaluations: 1,786,272 → 1,786,181 (3035>3857@source 1,190 → 1,099).
  - In the K-mode build of 3035>3857@source, samples off by more than 1e-6 drop from 39 (up to
    1.7e-3) to 1 (2.7e-6, 0.8° from the antipode). As before, none lies in a box with a non-null
    K.
- **200k-point band checks** (9 cases): identical.
- **Contour atlas digests**: two cases change, 3857>ground and Triptychial>3857.
  - Paths and points are the same per level and stage.
  - Coordinates shift by at most 1e-9 and 8.4e-8 of the extent.

### 7.15 K per partial (3.13) against 565d257

565d257 is the base with 7.14 merged. Builds go two at a time on a shared 4-core machine, and
each case's base and new builds run back to back, so their times see the same load. The K
tables are the stress fields' formula K. Each one is derived; none is scanned or asserted. The
tanh⁽⁵⁾ supremum is exact over its interval: its critical points in t = tanh u, evaluated
through sech²u. The scan it replaces had 1 % slack, so steep's and steepdiag's single-K builds
now take fewer evaluations than in 7.13: steep .003 1,139,732 → 1,042,546.

- **Without K**, all 70 cases are identical: digests, evaluations and stats.
- **With a single K** (the stress fields), 58 of 58 cases are identical. The 12 projection
  cases take DistortionField's provable K. On its 1-D planes that K is per partial, so 2 of
  those cases change. Over the 70 cases: 0 over, and lost unchanged. The 12 projection cases go
  1,786,181 → 1,784,649 evaluations.

  | Case (provable K) | 565d257 | Per partial | Leaves certified | Max error | Recovered contours' worst |
  |---|---|---|---|---|---|
  | 3857>ground | 2,208 | 1,396 (0.63) | 256/256 → 53/53 | 1.5e-4 → 3.1e-4 | .00053 → .00034 |
  | 3031>3857@source | 1,480 | 760 (0.51) | 112/112 → 32/32 | 3.7e-6 → 1.4e-5 | .00045 → .00045 |
  | 3031>4326@source | 1,520,130 | 1,520,130 | 0/24,583 | unchanged | unchanged |
  | the other 9 | unchanged, bit for bit | | | | |

  The 1-D planes start at depth 2 instead of 4 and split in y: 37 and 16 y splits. In
  3031>4326@source K is null on almost every leaf (the pole's cap and its surroundings: none
  certified in either build).
- **Sard bounds kept by their bits** also speed up single-K builds with clipped leaves, at the
  same evaluations and digests: 3031>4326@source 95 → 41 s, trip:source 5.5 → 2.6 s.
- **The anisotropic stress fields** (the 7.9 set, K from the formulas; `smoothness` per partial
  as six numbers per box against the single K):

  | Field, τ | Single K | Per partial | Ratio | Without K, hint on | CPU, single → per partial |
  |---|---|---|---|---|---|
  | steep .01 | 509,111 | 8,010 | 0.016 | 37,075 | 16.7 → 1.1 s |
  | steep .003 | 1,042,546 | 8,767 | 0.008 | 48,910 | 32.9 → 2.3 s |
  | steep .001 | 1,302,349 | 10,321 | 0.008 | 62,911 | 38.9 → 3.0 s |
  | ridge .003 | 257,939 | 6,696 | 0.026 | 28,873 | 8.8 → 2.1 s |
  | ridge .001 | 525,840 | 7,524 | 0.014 | 47,015 | 15.4 → 2.5 s |
  | wave1d .003 | 411,982 | 14,092 | 0.034 | 80,729 | 19.1 → 2.5 s |
  | wave1d .001 | 588,613 | 18,222 | 0.031 | 99,588 | 17.1 → 2.0 s |
  | periodic .01 / .003 / .001 | 8,928 | 1,624 / 3,024 / 3,320 | 0.18 to 0.37 | | 0.5 to 0.7 → 0.5 to 1.1 s |
  | steepdiag .003 | 1,293,470 | 585,068 | 0.452 | 379,150 | 39.8 → 61.2 s |
  | steepdiag .001 | 1,472,279 | 965,890 | 0.656 | 702,921 | 42.3 → 101.8 s |
  | osc2 .01 / .003 / .001 | 905,642 / 2,363,545 / 2,363,545 | 892,667 / 2,362,655 / 2,362,655 | 0.986 to 1.000 | | 1.03 to 1.18× |
  | holes .01 / .003 / .001 | 8,124 / 9,918 / 11,969 | 8,124 / 9,918 / 11,609 | 1.00 to 0.97 | | |
  | kinky .001, bumps .003 | 23,947, 57,372 | unchanged | 1.000 | | |

  0 over in every case, and every accepted leaf is certified wherever K is known. Times for
  steepdiag, osc2 .003, kinky, steep .01 and wave1d .001 are of the final tree (0769627); the
  rest are of 86392da, whose Sard bounds were kept by their decimal strings (a little slower).
  - **Fronts in one axis** (steep, ridge, wave1d, periodic: K_ab = 0 for b > 0) take 0.8 to
    3.4 % of the single-K build's evaluations, 0.16 to 0.23 times the uncertified build with
    the hint, and less CPU than either K build.
  - **steepdiag** (a front at 17° to y, K_ab = K·.3^b) takes 0.45 to 0.66× the evaluations at
    1.5 to 2.4× the CPU. Its narrow leaves along the front are 1:4, and every one is certified
    at run time (the clipped LP and Sard kernels), not on the tables. It also stays above the
    uncertified build (1.4 to 1.5×).
  - **Near-isotropic bounds** (osc2: K_ab = 200^a·150^b; kinky's 3^a·2^b) gain nothing. The
    axis fit's samples move osc2 by −0.04 to −1.4 %, at up to 18 % more CPU.
- **Unit test** (`tests/core/surface_builder_partials_node.mjs`): sin 30x + .2y with [30⁵, 0,
  0, 0, 0, 0] splits in x only, every leaf certified, at under a quarter of the single K's
  evaluations, and the array and function forms build the same surface. A Gaussian bump
  (height 6.7 τ, ρ = .004) hidden between the stretched leaves' samples is resolved when its
  K_ab are in the bound (error 3e-5). A bound without them, claiming ∂y⁵ = 0, misses it by
  its full height.

### 7.16 The tables' layout and δ_T (3.13) against 018b02d

The fix of section 8's two gaps: a square is decided on the tables only where its data is
their layout (`#tabled()`), else at run time (the fit with the model tail first, then the
clipped certificate); δ_T is proved over each piece, .0043. Builds go through a shared queue
of 3 slots on a 4-core machine; each case's builds run back to back.

- **With K** (the 70 cases: the stress fields' formula K, the 12 projection cases
  DistortionField's provable K): 0 over but spike .001's 2, as before (its strip 1e-5 wide,
  uncertified in both). 49 cases are identical, bit for bit. The 21 others take
  11,627,160 → 10,196,300 evaluations in all (0.877, geomean 0.846): the run-time bounds
  accept squares the tables' τ_L (less (D + δ_T)·r on every leaf) rejected. tiny .01 0.34,
  bumps .01 0.43, 3035>3857 0.46, steep .01 0.58, osc2 .01 0.70, PEIRCE@source 0.93.
  Three cases take more, at the same output:

  | Case | 018b02d | Now | |
  |---|---|---|---|
  | osc2 .003 | 2,363,545 | 2,403,970 | +1.7 % |
  | osc2 .001 | 2,363,545 | 2,384,254 | +0.9 % |
  | 3031>3857@source | 632 | 638 | +6 |

  On osc2 .003, 40,466 squares that are split fail their run-time certificate on its
  remainder alone (#ownRemainder() over τ), after the measured checks (with their noise
  probes) passed. On the tables their τ_L was negative, so they failed with no probe. Deciding
  that failure before the checks gives 2,363,545 at the same output. It is not done here
  because it also skips the noise test that marks such a leaf unresolved.
- **The 12 projection cases** (provable K): 1,784,259 → 1,773,316 evaluations, 0 over; 3 of 12
  differ (3035>3857 6,222 → 2,835, 3857>3035@source the same, 3857>PEIRCE@source 58,012 →
  53,837).
- **K per partial** (the anisotropic set, 7.15's), 0 over in every case:

  | Field, τ | 018b02d | Now | Ratio |
  |---|---|---|---|
  | bumps .003 | 57,372 | 27,078 | 0.47 |
  | osc2 .01 | 892,667 | 595,399 | 0.67 |
  | holes .003 / .001 | 9,918 / 11,609 | 8,604 / 9,891 | 0.87 / 0.85 |
  | steepdiag .01 / .003 / .001 | 181,935 / 341,324 / 503,654 | 176,500 / 335,774 / 498,084 | 0.97 / 0.98 / 0.99 |
  | ridge .003 / .001 | 4,836 / 5,619 | 4,742 / 5,525 | 0.98 |
  | steep .003 / .001, wave1d .003 / .001, periodic .003, kinky .001 | | unchanged, bit for bit | 1.000 |
  | steep .01 | 5,888 | 5,891 | +3, same output |
  | osc2 .003 / .001 | 2,362,655 | 2,402,633 / 2,382,776 | +1.7 % / +0.9 %, same output |
- **CPU.** The fix alone (every non-model square at run time, nothing kept) costs 2 to 5 times
  018b02d's CPU. Keeping the run-time bounds per layout (3.13, *Kept per layout*) gives the
  same builds, bit for bit (14 cases, both K modes, and 4 projection cases with
  `#surelyFails()`), at 3 to 4 times less CPU. One run of each, back to back:

  | Case, K | 018b02d | The fix alone | Kept per layout |
  |---|---|---|---|
  | steepdiag .01, single | 9.5 s | 27.1 s | 7.4 s |
  | steepdiag .01, per partial | 7.6 s | 16.4 s | 5.2 s |
  | steepdiag .003, single | 21.7 s | 59.1 s | 15.3 s |
  | steepdiag .003, per partial | 15.4 s | 35.0 s | 9.2 s |
  | osc2 .01, single | 16.5 s | 46.1 s | 11.7 s |
  | osc2 .01, per partial | 16.6 s | 43.9 s | 11.1 s |
  | osc2 .003, single | 36.8 s | 183.9 s | 47.6 s |
  | osc2 .003, per partial | 39.9 s | 198.5 s | 55.6 s |

  With `#surelyFails()` as well, two paired runs each against 018b02d: steepdiag .01 8.6 →
  6.6 s, osc2 .01 16.5 → 11.1 s, osc2 .003 34.8 → 43.4 s single (1.25) and 41.0 → 49.5 s
  per partial (1.21). Most of osc2 .003's squares are not in the tables' layout, and only
  the tables made 018b02d cheap on them (section 8). The rest of its cost: `#tabled()`, the
  layout keys, the fit's tail lookups and the run-time squares that fail after their
  measured checks (their noise probes are kept, so a leaf is marked noisy as before: the
  extra 40,466 evaluations).

### 7.17 Format v5: Float64 data (3.15) against fdbbf56

Three layouts against fdbbf56 (v4, Float32 uncharged): (a) the charged Float32 layout (3.15,
with its barycentric term at 2⁻⁴⁸); (c) Float64, as committed. Build CPU and `at()` are medians of
3 interleaved runs on the queue's machine. `at()` is timed on 400k random points (best of 7
sweeps) and on a 640² grid swept row-major. Error is over the same 400k points; over = points
> τ; lost = field defined, surface null. Trip cases have no K and use ContourVisibility's metric,
and their evaluations count the domain hook's too.

| Field | τ | build s v4 / a / c | at() ns v4 / a / c | grid ns v4 / a / c | bytes v4 / a / c | evaluations v4 / a / c | max/τ v4 / c | over v4 / c |
|---|---|---|---|---|---|---|---|---|
| waves | 1e-4 | 0.93 / 0.95 / 0.83 | 125 / 128 / 127 | 68 / 69 / 69 | 62,182 / 72,486 / 112,910 | 11,442 all | 0.161 / 0.161 | 0 / 0 |
| waves | 1e-5 | 1.43 / 1.63 / 1.41 | 144 / 147 / 147 | 76 / 79 / 77 | 203,616 / 236,900 / 369,004 | 36,425 all | 0.091 / 0.093 | 0 / 0 |
| sine45 | 1e-3 | 1.44 / 1.68 / 1.53 | 141 / 145 / 148 | 76 / 78 / 77 | 203,616 / 236,900 / 369,004 | 36,713 all | 0.026 / 0.026 | 0 / 0 |
| projx | 0.1 m | 1.30 / 1.47 / 1.34 | 143 / 148 / 156 | 76 / 78 / 78 | 203,616 / 236,900 / 369,004 | 36,461 all | **1.17** / 0.009 | **1,070** / 0 |
| projx | 0.01 m | 3.60 / 3.90 / 3.77 | 143 / 162 / 163 | 77 / 79 / 79 | 231,624 / 345,086 / 420,052 | 57,731 all | **11.7** / 0.072 | **216,731** / 0 |
| trip:target | .003 | 2.59 / 3.02 / 2.69 | 120 / 123 / 125 | 66 / 70 / 67 | 268,866 / 294,591 / 369,618 | 448,015 all | 0.462 / 0.462 | 0 / 0 |
| trip:source | .003 | 2.49 / 1.85 / 2.30 | 131 / 145 / 130 | 76 / 89 / 75 | 161,032 / 126,075 / 292,424 | 454,963 / **432,673** / 454,963 | 0.204 / 0.204 | 0 / 0 |
| waves + 10⁴ | 1e-4 | 0.86 / 1.03 / 0.98 | 126 / 128 / 129 | 68 / 70 / 69 | 62,182 / 72,486 / 112,910 | 11,442 all | **4.87** / 0.161 | **267,953** / 0 |
| waves + 10⁶ | 1e-4 | 0.84 / 0.91 / 0.90 | 126 / 130 / 129 | 68 / 70 / 69 | 62,182 / 72,486 / 112,910 | 11,442 all | **310** / 0.161 | **398,091** / 0 |

- (a) on trip:source: 1,089 fewer leaves, 9,780 of 400k points lost (0 over). (c) loses none.
- The offsets were single runs.
- Held at run time (`byteLength`): waves 1e-4 273 KB (v4), 345 KB (a, with its decoded Float64
  copies), 522 KB (c).

### 7.18 Order-4 acceptance (3.16) against ec9a2e9

Triptychial, τ = .003 (tear: target coordinates on the sub-extent [.52, .53, .64, .77] of the
extent's fractions, about the tear), DistortionField's own K (`{smoothness: true}`), ContourVisibility's metric;
error over the compared points (99,758; tear 95,714), 0 over in every row. CPU is one run on the shared
queue's machine (4 cores, load about 5), K included. Certified share = the certified leaves'
area over the accepted leaves' area.

| case | build | evaluations | leaves | CPU s | certified share | max error | hash |
|---|---|---|---|---|---|---|---|
| target | no K | 48,015 | 2,191 | 2.96 | - | .00142 | 074cd7c2 |
| target | ec9a2e9, K | 47,922 | 2,191 | 3.43 | 77 of 2,090 leaves | .00142 | 4e280988 |
| target | K5 only (runtime default) | 234,174 | 21,037 | 13.44 | .905 | .00142 | 449e39eb |
| target | order 4 | 84,117 | 6,436 | 8.5 | .904 | .00142 | b89f845a |
| source | no K | 54,963 | 2,905 | 2.58 | - | .000814 | 939bef7c |
| source | ec9a2e9, K | 55,215 | 2,905 | 2.72 | 14 of 2,798 leaves | .000767 | 8ebb7b99 |
| source | K5 only (runtime default) | 110,031 | 8,524 | 6.79 | .966 | .000267 | 2589a268 |
| source | order 4 | 76,527 | 5,446 | 5.60 | .958 | .000397 | 9f17cbdd |
| tear | no K | 8,917 | 445 | 1.35 | - | .000395 | c1825c0b |
| tear | ec9a2e9, K | 8,915 | 445 | 1.46 | 94 of 445 leaves | .000395 | 740fdddc |
| tear | K5 only (runtime default) | 17,939 | 1,255 | 2.57 | .442 | .000395 | b4feba15 |
| tear | order 4 | 8,820 | 451 | 2.14 | .548 | .000395 | 35fefb21 |

- **ec9a2e9 with K certified almost nothing** on target and source: their squares' tables' K5
  (5 sides about the centre) is null near the singular points, and such a square was decided
  without K. Its evaluations are the no-K build's. The runtime default (3.16) certifies them.
- **Order 4 per case** (accepted of asked, layouts bounded, K4 time): target 5,371 of 8,447,
  424 layouts, 1.8 s; source 3,940 of 7,223, 490, 0.12 s; tear 145 of 272, 47 layouts.
  Layouts without a key: 77, 80, 0.
- **Against the scratch prototype.** The hashes are those of the prototype with K4 supplied by
  the caller (k4hook_s, the same refinement), so the port changed no decision. Its K4 jets are
  faster (the theta series and log parts on plain numbers, the same interval operations):
  target 11.1 → 9.6 s, source 6.9 → 5.6 s, same runner and evaluations.
- **Timing.** Target's CPU is the median of 3 runs (8.3 to 9.6 s). Interleaved on the same
  machine, the 7044b9a prototype (65,953 evaluations, 5,014 leaves) took 7.6 and 9.1 s; profiled,
  its build 7.33 s against this one's 7.24 s (K4 1.53 s against 1.72 s, K5 0.95 against 0.92):
  the same cost with 28 % more leaves. Its earlier 5.5 s was on a quieter machine.
- **The leaves order 4 does not take** are mostly where the 4th partials are provably large (a
  point enclosure above need: no K4 can pass there). The 7044b9a prototype's figures (65,953
  evaluations against no K's 36,947) are of that tree's evaluations; ec9a2e9 returns to
  fdbbf56's (48,015 no K).

### 7.19 "K known" on aligned boxes (3.13, Stencils) against 7b1460f

Triptychial, τ = .003, as 7.18; 0 over in every row. K5 is the K5 model's time; build is the
profiled build (two runs each, interleaved); CPU is three interleaved runs.

| case | evaluations before / after | K5 s before / after | build s before / after | CPU s before / after | hash after |
|---|---|---|---|---|---|
| target | 84,117 / 84,122 | 0.81–0.87 / 0.40–0.45 | 7.19, 7.31 / 7.20, 6.54 | 9.3–9.9 / 9.2–10.1 | 75fb6447 |
| source | 76,527 / 76,532 | 0.09–0.12 / 0.06–0.07 | | 5.2–6.4 / 5.2–6.0 | 333ba9ce |
| tear | 8,820 / 8,820 | 0.10 / 0.09 | | 2.0 / 2.0 | 35fefb21 (unchanged) |

- Certified shares and max errors are unchanged (target .904, .00142; source .958, .000397).
- Of target's 57k queries, 36k are answered on an aligned box (3.3k such boxes bounded). The
  rest, near the singular points where the larger box is not bounded, are asked as before.
- The gain (about 0.45 s, 5 % of the build) is within the machine's run-to-run noise in total
  CPU; the profiles' K5 share shows it.

## 8. Known limits

- **Memory against the atlas.** On Triptychial target the compact build takes **83 to 85 MB**
  true total against the atlas's **74 to 75 MB** (1.12×; 46071a5 took 101 to 104, and the final
  build of 7.5 took 120.6). Triptychial source and PEIRCE@source are below the atlas (59 against
  69.7; 78 against 132.7); osc at .01 takes 644 MB for a 226 MB output (931 at 46071a5). The rest
  of the gap is state the atlas does not have: records, the cutter's tables and line samples, and
  the output pool (7.5).
  The value cache is kept until refinement ends (`dropCaches()` runs before packing): only 21 % of
  its entries are read after pass 1 on Triptychial target (29 % on osc2), but evicting the others
  costs evaluations. An LRU window of 1e3 entries re-evaluates 80,770 points; 1e4, 62k; 1e5,
  47.9k (still holding 139k entries); 3e5, 18.4k (304k entries): +4 to +17 %. `partial()` also
  reads whether a point is cached, so eviction without a presence mark would change the surface.
  Dropping the output pool and re-surfacing at the end is not exact either: some jump verdicts
  that took no samples depend on line brackets made later.
- **Anisotropy: opt-in, axis-aligned only, and the K5 term on long leaves.** Since b55be19 a
  field with the anisotropic hint may have its leaves split in one axis (3.12): steep .001 takes 62,911 evaluations (766,044 with squares), ridge and
  wave1d 0.28 to 0.30×. Limits:
  - **Orientation.** Kd cells stretch along the axes only. A rotated front gains little
    (steepdiag .001 0.93×, ring 0.94×): kd stays at ~ε^(−1/2) where an aligned triangulation gets
    ~ε^(−1/4) (5.7 c). Rotated or sheared configurations are outside the certified set.
  - **The K5 term follows the long side** (4.2, 5.7): on steep .001 a 57 τ bump within the
    field's own K5 goes unseen (8.6e−4 τ with squares); on ridge and wave1d at most 2 % of τ. A
    K5-estimated cap on the long side was measured and not adopted (5.7).
  - **Untrusted leaves.** The axis choice on an untrusted rate (the field test, the chain) is
    argued, not proved, to save evaluations; acceptance is certified whatever it chooses.
  - **Cost.** The axis fit's work runs on every qualifying failing leaf: up to about 1.1× the
    build time on osc2 for 1.009× the evaluations.
  - The two earlier prototypes (`exp/aniso2`, v1 and v2) reached similar gains on the 1-D fields
    but broke near singular corners (v2: 15 over in the dense corner scan, max 3.4e−3; a variant
    46 over): their one-axis children were accepted on paths certified for squares only. The
    measured acceptance of 3.12 is what closes that: 0 over on every set.
- **Tiny features.** A feature that no start-grid data point sees is missed with no flag, however
  far above the resolution it is (`tiny`, r = .004: error .075 = 75 τ at τ = .001). No
  evaluation-only method can do better without a denser prior (5.1). Below the resolution nothing
  is promised: a failing leaf there is unresolved. The spike strip (+.0013, 1e-5 wide) is under τ
  at .01 and .003; at .001 it costs 637,402 evaluations and 5,935 unresolved leaves, and 2 points
  are still over.
- **Clipped-bound runtime.** `clippedBound()` builds and inverts a 5 × 5 normal system and evaluates
  Bernstein bounds on 16 subtriangles per piece for every clipped leaf it decides (22,126 checks on
  Triptychial target in the fix2 prototype). At e9105a0 the profile put about 60 of the 70 s
  Triptychial target build there (array reductions in the Bernstein loop). bf508ff rewrote it with
  plain loops in the same summation order, flat degree-4 tables, a whole-leaf upper estimate from
  the piece's own Bernstein coefficients that skips the exact bound when it already passes, and
  per-coefficient pruning; results are bit-identical (70/70 cases, digests and evaluation counts).
  Build times (ms, one build at a time, heap 3 GB):

  | Build | before e9105a0 (margins only) | e9105a0 | bf508ff |
  |---|---|---|---|
  | Triptychial target | 7,467 | 69,681 | 10,457 |
  | 3031>3857@source | 6,024 | 117,788 | 12,641 |
  | 3035>3857@source | 3,758 | 81,172 | 8,323 |
  | PEIRCE>3857 | 4,766 | 59,202 | 8,077 |
  | 3857>PEIRCE@source | 88,157 | 153,837 | 85,623 |

  The remaining 1.4 to 2.2× over the margins-only build is the clipped bound and the sliver
  samples. Step E (c16871b) needs the full N on every coefficient, so it no longer stops at the
  first failing one. Its port builds Triptychial target in 11.7 s, 3031>3857@source in 15.3 s,
  3035>3857@source in 9.6 s, PEIRCE>3857 in 10.0 s and PEIRCE@source in 135.3 s (rule E's margin:
  7.7). The section 7 tables count evaluations, which bf508ff leaves unchanged; step E's changes
  are in 7.7.
- **Noise-limited area near singular corners.** Triptychial's corners carry sub-grid roughness
  σ ≈ 3e-4 to 1e-3 (`exp/ruleE/proof.md` §4). In the v3f prototype the dense scan reported
  153.9k px² noise-limited, and 927k of 1.45M dense-scan points were lost (null, not wrong; r7:
  47.9k px², 681k). The bound is about 2× pessimistic: observed max 1.4 to 2.1e-3 at τ = 3e-3.
- **Rule E** rests on an assumption for the r^α class (Lemma 2). Its quartic part is certified
  (≤ 0.9943 τ since c16871b; 1.987 τ before, on inner-split fans). The margin costs 10 % of the
  evaluations over the 70 cases (7.7); on PEIRCE@source most of its first cost was the noise-limit
  mismatch, fixed since (7.8).
- **The smoothness given (3.13).**
  - **Projection K is now derived, for the supported projections only.** DistortionField
    proves K from the formulas on request (3.13, `docs/proofs/projk/`) for 3857, 4326, 3031,
    3035, ground, PEIRCE and Triptychial, in the pairs of `docs/proofs/projk/` 6. That covers
    all 12 projection cases of the suite. Every other definition, two Peirce-type projections
    against each other, and target coordinates whose source is a planar projection other than
    3857 get null: their builds are unchanged by the flag. The 7.10 table still used the
    survey (an estimate).
  - **Projection K's limits.**
    - Its tightness is 0.02 to 0.5 of the survey's on the latitude planes, and about 2.4×
      (4.2× on Triptychial target) on the Peirce planes, where the theta jets' interval
      wrapping costs a factor of 2 to 4.
    - Its cost is not free: interval jets at 10 to 120 µs per cell after warm-up, and several
      times that within a build (cold JIT, GC); 3.13 has the per-build numbers.
    - The remainder support (5 leaf sides around a leaf) reaches a singular point on most
      leaves of the Peirce planes and Triptychial at the depths they are accepted. So those
      builds certify almost no leaf, as the survey's did. Their evaluations move by the
      stencil choice alone (3.13).
    - It bounds the exact field: `at()`'s own error is A1's (4.2), and K is null where that
      error is smooth and large (near the target's singular point, in source coordinates).
      Those caps are as small as the stencil allows from map evaluations alone (2.92° about
      3035's antipode, where proj's own rounding sets the floor, `docs/proofs/stencil/` 4);
      smaller ones would need an analytic area scale per projection.
  - **Certification costs more on most refined fields** (1.33× in total, 7.10). It buys a proof,
    not speed.
  - **One-axis leaves need a K per partial.** Under a single K they stay off: K bounds every
    5th partial alike, so a leaf's remainder carries K·h⁵ for its long side h and a one-axis
    leaf passes only where a square of side h would (prototyped, 7.13: 1.00 to 1.065× the
    square build's evaluations). Given per partial (3.13), they are on and certified at run
    time.
    - **A K per partial must come from the field.** Only DistortionField supplies one, on its
      1-D planes (3857, 4326: [0, 0, 0, 0, 0, K], the field varies in y only). Its interval jets
      hold every c_ab on the 2-D planes too (a!·b!·|c_ab| per partial). But the fields on the
      3035, 3031 and theta planes vary in both axes, and the Mercator–Peirce form is harmonic,
      with every partial the same |G⁽⁵⁾|. Six numbers there would buy little, so this is not
      built.
    - **Run-time bounds cost CPU.** A stretched leaf takes the clipped certificate's LP and
      Sard kernels instead of a table: on the fronts in one axis the build is still faster
      than the single-K build (fewer leaves), but per leaf it is dearer, and a field with
      six near-equal K_ab (osc2) gains nothing (7.15).
    - **No tables for one-axis fans.** Their Sard constants (2:1 parents, the cheap set, the
      24 points) are not tabled; the run-time bound replaces them.
  - **The certificate needs a known K, and exact data.** Leaves where K is null are decided as
    without K. A clipped leaf is certified only where every piece's data is exact on quartics
    and K is known on the box of its functionals' nodes (3.13). Otherwise it is accepted as
    without K and counted in `clipUncertified`: `clipInexact` (a forward difference, copied or
    steadied data, an undefined interior value) or `clipUnknown`. On the 70 cases every such
    leaf is `clipUnknown` (7.13).
  - **K across the boundary is the extension's.** A clipped leaf's K covers boxes past the
    domain's boundary (3.13), so the input must bound a smooth extension there. The projection
    survey's extension (7.13) widens the 3857 source to ±89°. Near the poles its 5th differences
    disagree, so K stays null on the curve leaves of trip:target and PEIRCE>3857.
  - **Certification near K's edge costs.** A leaf whose parent has chords, K known, was accepted
    on its prediction before. It must now pass its clipped bound, and near a singular point it
    may fail and split down to where K is unknown, certifying nothing: gridsing .01 costs
    1.16× (7.13).
  - **The remainder tables are for one layout, and δ_T was sampled** (fixed in 7.16). Until
    then the tables certified every square under K. Two gaps:
    - They are derived for every vertex estimated by one stencil at its own cell's spacing
      (`sard_fixed.py`). Vertices shared with finer cells, one-sided stencils near the domain's
      end and halved stencils give other functionals, whose Sard bounds exceed the tables (δ_T
      up to 1.848 times on squares, `unit_fit.py` (b)). No field is known to reach the excess:
      the 1-D extremal fields stay within 0.130 of δ_T.
    - δ_T, a sup over each piece, was the largest of 15 points per piece. Between them the
      bound reaches .00415 (o1's plain fan), above .0038.
    Now a square is decided by the tables only where its data is their layout (`#tabled()`,
    about 4 % of steepdiag's squares); the others take the run-time path. δ_T and the per-stencil
    MODEL_T are proved over each piece (`sard_t_sup.py`). The run-time fit's tail uses MODEL_T
    with a correction for the data's distance from the model (3.13).
    Still open:
    - The proof's Lipschitz step bounds the gradient of the error's remainder share from the
      data's Sard bounds, so a bound needs parts much finer than the sample's: MODEL_T and δ_T
      are 4 to 6 % above the largest sampled bound (.002215, .001711, .001696, .004144), a
      little above the sup.
    - A model has one stencil per axis at every vertex, central in both axes or one-sided in
      both; a leaf near the domain's end in one axis only uses the one-sided model or none.
    - A square whose K is unknown on the tables' box (5 sides around it) but known closer is
      still decided without K, as before, though the run-time path could certify it.
    - Most squares are not in the tables' layout (a parent's vertex shared with a finer cell
      is estimated at the finer spacing: 96 % of steepdiag's), so the run-time path's cost
      falls on nearly every square. Where it accepts little more than the tables did, that is
      CPU for nothing: osc2 .003 takes 1.2 to 1.3 times 018b02d's CPU (7.16). Tables derived
      for the mixed-spacing layouts the builder makes (each vertex's spacing a power of 2 of
      its cell's) would decide those squares as cheaply as before; not done.
- **Supplied boundary curves (3.14).**
  - **Fixed: corner slivers on PEIRCE>3857.** Near Peirce's singular points the field read
    null on slivers along the folded edge: `locate()` rejected points whose inverse was 5 m off
    or on the wrong sheet. The cause was PEIRCE's inverse, which lost half its digits there
    (`docs/proofs/curves/` §9). It is exact now, and the field is defined at every point of the
    dense corner scan beyond 10 m of a singular point (7.12).
  - **Fixed: a crease in the field along PEIRCE's and Triptychial's fold.** PEIRCE draws the
    southern hemisphere as the northern one mirrored about x = 0, and PROJ's polynomial puts
    the equator at K(1 + 2.1e−8), so the two sides' images of the equator lie 0.5 m apart. A
    stencil across the equator took that jump into its differences: up to 4e−3 in the field
    near the singular points, where it made one dense-scan point over τ once the field was
    defined there, and recovered paths up to .40 off at Triptychial source's singular points.
    The stencils now keep to their centre's side of the fold (`#fold()`, 7.12). The
    projection is left as PROJ has it: `tests/projections.html` holds it to PROJ within 2 cm,
    and scaling the polynomial to K (continuous, but 0.25 m from PROJ) fails that.
    - Within about 10 m of a singular point the source point lies within 1e−6 m of the fold,
      nearer than a one-sided stencil resolves, and the field reads null there (below any
      build's resolution: the innermost box of the corner scan is unresolved either way).
    - The field costs more per evaluation: one transform to lon/lat per stencil point, for
      these two targets only (5.2 → 7.8 µs on PEIRCE>3857, 7.9 → 12.0 µs on Triptychial
      target, single runs). Build times stay within the noise of two runs each, as fewer
      evaluations are needed.
  - **Recovered contours at Triptychial's singular points.** On trip:target three recovered
    paths miss their level by just over .005 (.00503 to .00506), all at path ends on the
    extent's edge 3.7 km from a polar singular point. The surface is within 2e−4 of the field
    there; the miss is ContourAtlas's own fit (its acceptance is .01), a 13 m position error
    where the field's gradient is 3.9e−4 per metre. At 49ee9a7 the field was null there.
  - **Black-box fields get nothing.** A field without `boundary()` is cut by the mesh as before.
    A tracer that follows an unknown boundary from the mesh's cuts is future work. It was
    prototyped, but its band is not certified and it needs ragged zones at the singular
    corners.
  - **Bounds for five pairs.** PEIRCE>3857 and Triptychial>3857 (Koebe), 3031>3857, 3857>3031
    and 3857>3035 (from the formulas; `docs/proofs/curves/` §10). PEIRCE>3031, PEIRCE>3035,
    Triptychial>3031 and Triptychial>3035 have curves inside the target extent but no bound
    (§10.5): the Triptychial>3031 curve jumps across a tear, the Triptychial>3035 one is not
    conformal and too near the tear band for the simple disk, and the PEIRCE ones would need
    the chain rule. Their curves are uncertified. Of the 70 cases, trip:target and PEIRCE>3857
    have curves; the bounds on the polar and LAEA pairs are measured on the 200,000-point
    checks (7.12).
  - **The code is assumed to follow the analytic map.** The bounds are theorems about the
    analytic maps. PROJ's Peirce code differs from the analytic one (its K is 1 + 2.1e−8 too
    large, 0.25 m); that the code stays well within an allowance of the analytic curve is
    measured (`koebe.mjs`, `bends.mjs`), not proved.
  - **Curve leaves cost at query time.** at() on a curve leaf finds the nearest polyline part
    (a cell grid per leaf, 3.14). On the contour atlas's own queries for Triptychial target,
    at() takes 44 ms against HEAD's 36 ms over 421,787 queries. The whole contour extraction is
    within noise (7.11). The cell grids add 240 KB to the surface held in memory (1.33 MB
    against HEAD's 3.95 MB).
  - **Fixed: ContourAtlas lost a path that ends within an ulp of the domain boundary on a
    periodic field.** `#snapInside()` stored the snapped end through `#wrap()`, and
    (x % 1 + 1) % 1 rounds x by one ulp, which could put the end just outside the boundary.
    Unwrapping along a path (x ± 1) rounds too. Validation then read NaN and dropped the path.
    - On Triptychial target with curves, this dropped the level-3.25 path along the N hole
      (195 paths against 196). That path is real: on the true field the level runs 10 to 30 km
      inside the domain and meets the hole's edge at the path's two end points.
    - HEAD hit the same bug on 3031>3857@source.
    - The fix: `#wrap()` is exact for x already in [0, 1), and `#snapInside()` keeps the vertex
      inside in all three forms, x and x ± 1. On 400 random holes in a periodic field, the
      dropped paths went from 41 to 0 (`tests/geo/contour_atlas_snap_node.mjs`).
- Also open: CapacityError aborts the build; the global noise
  probe counts undefined points as noiseless; eighth side splits are not in the LP enumeration.

## Appendix: inconsistencies among the sources

1. **Clipped-leaf bound "K ≤ 2τ".** `lp/constants.md` §8.1 read `within(K, 2, tol)` as K ≤ 2τ. In
   `within(v, c, limit)` the 2 is the roughness coefficient c: the test is K ≤ τ and K + 2B ≤ τ.
   The clipped path is bounded by τ like the others. Corrected in
   [bezier-surface-constants.md](bezier-surface-constants.md) §8.1. Since c16871b the coefficient
   is the leaf's own 1 + N (§8.4).
2. **LOOK_MARGIN's comment.** The code comment cites 1.15 for the quartic sup over the look-ahead's
   points (a random-search estimate); the LP gives 1.178 over 24 points and ∞ over the 8 vertices
   alone (constants §2).
3. **κ_pred.** An earlier draft gave 2.55 to 3.76 by random search; the exact sup without the fix
   is 6.714 (bare) and 1.563 with all checks (constants §2).
4. **Λ_min.** The code takes 2.38 (the linear bound at g = 1.5); the computed c0 own-size value is
   2.27. `exp/rough/proof.md` §3 says the line is "fit from below at c0 own"; it touches c0 half
   side (2.38). The verdict can call a leaf noise-limited whose own Λ = 2.27 would just pass.
5. **Step-rule share.** `exp/rough/proof.md` §7 gives ratio ≥ 4.2σ/τ (a full τ/5 share); §9 adopts
   half of it (8.4σ/τ). The code follows §9.
6. **noise/report.md vs rough/proof.md.** The noise report derives σ ≥ τ/12 and does not scale the
   noise reach by the margin; rough §2 shows that is optimistic (noise can mask smooth error) and
   derives k = 5, σ ≥ τ/33.8. The rough proof supersedes it.
7. **Lower-bound constant.** An earlier draft gave A/√2·√(M₄/(M_ψ·ε)), from the pair f = 0, f = cψ;
   the symmetric pair ±(c/2)ψ of 5.1 gives A·√(M₄/(M_ψ·ε)). Same order.
8. **Corner rules "A–F".** Only rule E is named in the sources; the others are named here by their
   ablation tag.
