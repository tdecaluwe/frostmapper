# Bézier surface: certified worst-case constants

> **Historical.** The margins certified here belong to the deleted `core/surface_builder.js`
> (commit `5b41fa1`); nothing in the current code uses them. Kept as the companion of
> [bezier-surface.md](bezier-surface.md), whose sections 4 and 5 cite it. The current spline's
> own constants (Hermite tables, margins) are derived in [`spline/README.md`](../spline/README.md).

The margins of `core/surface_builder.js` (PRED_MARGIN, SPOKE_MARGIN, VERTEX_MARGIN,
SPLIT_LOOK_MARGIN, the plain-parent gauge, rule E's drop gate, the clipped-leaf bound, its
sliver samples and its noise term) are certified here by linear programming. Code comments cite
it as docs/bezier-surface-constants.md, with its section numbers as §n. The design and the proofs that
use these constants are in [bezier-surface.md](bezier-surface.md).

The constants were computed on the prototype `exp/rough/bezier_surface_rough_v2.js` (v3f): section 2
on it as it was, sections 3 to 8 with the fixes they describe (`fix.diff`, `fix2.diff`, `fix3.diff`, step E). The fixes are in the
repository as commits 8056154 (section 3), e9105a0 (sections 8.1 and 8.3) and c16871b (sections 3.6 and 8.4). Each port was checked
against a reference build of the prototype carrying the same fixes (and the repository's metric and
probe-step changes): identical digests and evaluation counts on all 70 cases.

All numbers are in tolerance units, with noise 0 (limit = τ). The scripts named below are in the
development notes' `lp/` directory, not in the repository. To reproduce, run
`python3 run_uniform.py 4 4 exact`, `sweep.py`, `sweep2.py unsplit`, `margin24.py`, `fixes.py`,
`fixes2.py`, `rate_check.py pred_B veto_V1`, `higher.py`, `remainder.py` and `clipped.py`, then
`analyze.py <jsonl>`; for §3.6, `lp2/ruleE_margin.py all 2 5.3` (and `unsplit 2 4 5.3`).

## 0. Method

- **Model (`model.py`).** It reimplements `BezierTriangle.controls/through/evaluate` and `fan`, `patch`,
  `surface`, `valueOf`, `errors`, `residual`, `spokes` and `lookahead` for a leaf L = [0,1]² in the
  lower-left quadrant of its parent [0,2]².
  - Every quantity a decision samples has the form (f − patch)(x), which is a linear functional of the
    field's coefficients q.
  - `validate.py` / `validate.mjs` compare the model with the prototype's own `surface()`/`valueOf()` for
    leaf and parent. The difference is 1e-14 on quartics, and also on quintics with c0 stencils.
- **Field class.** Homogeneous quartics, a 5-dimensional space. Cubics give zero error everywhere,
  because the 4th-order stencils are exact on quartics and the patches reproduce cubics.
- **Scale and translation invariance.** The quartic space modulo cubics is invariant under translation
  and under dilation. Dilation by h scales every functional by h⁴. So a ratio or sup computed on the
  reference square cell holds for every power-of-two cell in grid coordinates. The extent's affine map to
  grid coordinates is diagonal, so it maps quartics to quartics.
  - The constants depend only on the neighbour configuration: where finer vertices sit on the leaf's
    sides, and on the parent's sides at its decision.
  - `sweep.py` covers all 171 configurations up to the diagonal mirror. Each leaf side is unsplit, split
    at 1/2, or split at 1/4, 1/2 and 3/4. The parent's bottom and left sides are unsplit or split at the
    leaf's corner.
- **The sup.** A leaf passing its checks satisfies |a_i·q| ≤ b_i, which defines a symmetric polytope K.
  The constant is sup over K and over x in L of |e_q(x)|.
  1. `certify.py` enumerates the vertices of K with qhull, and verifies them against HiGHS LPs (20 random
     objectives per polytope).
  2. It then runs a branch and bound on each fan triangle with Bernstein-coefficient upper bounds. These
     bound the polynomial rigorously between sample points, in place of the Markov/Lipschitz step. The
     relative gap is 1e-9 (1e-7 in the sweeps).
  3. Independently, a direct LP at every point of a barycentric grid gives a lower bound that matches to
     about 1 %, the grid's resolution.
  4. Unboundedness is detected by LP and reported as ∞: some quartic is invisible to every check.
- **Where the code's condition is not convex.** The rate is max(1/16, S/local, parent.seen), and the drop
  test has the form S ≥ 8m. Here the LP uses only the consequences that are convex. For example, rate ≥
  1/16 gives S ≤ 16τ. This is an upper bound. `rate_check.py` then shows it is attained: the maximising
  quartic, placed in a grandparent and great-grandparent hierarchy, yields rate = 1/16 exactly (trusted)
  and predicted = 1.000τ. So the uniform values below are exact, not bounds.

## 1. What each path samples

Groups of functionals, all of the form (f − patch)(x). Coordinates are in leaf units.

| group | points | patch | code |
|---|---|---|---|
| S (surplus) | the leaf's data points: its piece interior points (½,¼,¼), plus vertices that are not parent data. Plain fan: (.5,.25) (.75,.5) (.5,.75) (.25,.5) (.5,.5) (1,0) (0,1) | **parent's** stored patches | `errors`, `surplus` |
| R (residual) | parent interior points in L; segment midpoints of the two inner sides that are not parent interior points. Plain fan: (1,.5) (.5,1). Each × EDGE_PEAK | own | `residual` |
| SP (spokes) | (.25,.25) (.75,.25) (.25,.75) (.75,.75) | own | `spokes`, read only when 16·predicted > τ |
| MV (look-ahead vertices) | the 4 quarter centres plus (.5,0) (0,.5) (1,.5) (.5,1) | own | `lookahead(…, false)` |
| MI (look-ahead interior) | quarter centre ± 1/8 on each axis (16 points) | own | `lookahead(…, true)` |

How each path accepts a leaf. Bounds are in units of τ.

| path | condition (LP set) |
|---|---|
| prediction, case A (16·pred ≤ τ) | S ≤ 1 (rate ≥ 1/16), R ≤ 1; spokes not read |
| prediction, case B (τ/16 < pred ≤ τ) | S ≤ 16, R ≤ 1, SP ≤ 1. If untrusted, rule E's measurement as well |
| look-ahead veto V1 (vertex-only; m_v ≥ S/32) | MV ≤ 1/1.25, S ≤ 32·m_v (relaxed to 25.6). It keeps leaves that fail their residual or spokes: neither is re-checked |
| look-ahead veto V2 (m_v < S/32) | MV and MI ≤ 1/1.25, m ≤ S/8 (non-convex, dropped) |
| rule E vertex-only (4·m_v ≤ limit) | MV ≤ 1/4, R ≤ 1, SP ≤ 1. No surplus bound in `untrustedAccepted` |
| rule E with interior | MV and MI ≤ 1/2, R ≤ 1, SP ≤ 1 |
| clipped leaves | prediction only. S, R and SP over the clipped pieces (`clipped.py`) |

## 2. Certified values (quartic, exact, τ = 1)

"Plain" means plain 4-triangle fans for both leaf and parent. "Max (45)" is the maximum over the 45
configurations with unsplit parent sides. "Max (171)" is the maximum over all configurations.

| constant | LP set | plain | max (45) | max (171) | code value / claim | safe? |
|---|---|---|---|---|---|---|
| κ_pred bare: true max / (S·rate) at rate 1/16 | S ≤ 16 | **6.714** | — | — | draft 2.55–3.76 (random search) | no |
| prediction, case A | S ≤ 1, R ≤ 1 | 0.420 | 0.420 | **∞** (parent sides split, leaf plain) | assumed ≤ 1 | no |
| **prediction, case B, all checks jointly** | S ≤ 16, R ≤ 1, SP ≤ 1 | **1.563** | 1.632 | **35.19** | assumed ≤ 1 | **no** |
| prediction, untrusted (with rule E) | + MV ≤ 1/4, S ≤ 8 | 0.658 | 0.687 | 2.47 | ≤ 1 | plain only |
| veto V1 (vertex-only keep) | MV ≤ .8, S ≤ 25.6 | **2.106** | 2.199 | 7.91 | ≤ 1 | **no** |
| ρ over 8 points | MV ≤ 1 | **∞** (kernel xy(x²−y²)) | | | draft ρ = 1.153 | no |
| ρ over 8 points, drop-gated | MV ≤ 1, S ≤ 32 | 2.633 | | | LOOK_MARGIN 1.25 | no |
| ρ over 24 points | MV, MI ≤ 1 | **1.178** | ∞ (all sides split) | ∞ | draft 1.15 / 1.228; LOOK_MARGIN 1.25 | yes on plain fans and outer-side splits; **no** when an inner (sibling) side is split |
| veto V2 | MV, MI ≤ .8 | 0.942 | ∞ | ∞ | ≤ 1 | as above |
| needed 24-point margin, with residual | MV, MI ≤ 1/c, R ≤ 1 | 1.25 | — | **5.27** (inner side split); 1.25 for every configuration without an inner split | 1.25 | as above |
| rule E vertex-only (quartic part) | MV ≤ 1/4, R, SP | **∞** | ∞ | ∞ | M = 2 | **no**: blind to xy(x²−y²) |
| rule E with interior (quartic part) | MV, MI ≤ 1/2, R, SP | 0.589 | 1.987 | 1.987 | M = 2 | **no** on fans with an inner side split; 0.589 on every other fan (§3.6) |
| rule E, inner-split fans at M = 5.3 | MV, MI ≤ 1/5.3, R, SP | 0.222 | 0.9943 | 0.9943 | SPLIT_LOOK_MARGIN 5.3 (§3.6) | yes (quartic part; Lemma 2 still holds for r^α) |
| clipped leaf, boundary x + y = d | S ≤ 16, R, SP | 1.75 (d = .05) … 8.16 (d = 1.3) … ∞ (d ≥ 1.6) | | | ≤ 1 | **no uniform constant** |

### The worst quartic for case B

In centred leaf coordinates the worst quartic is

    q = −13.5 x⁴ + 409.2 x³y + 187.7 x²y² − 477.5 xy³ + 13.5 y⁴

It has S = 16, R = 1, SP = 1 and MV = 1, and its true error is 1.563 at (0.86, 0.28). The 16 child
interior points read up to 1.53 there, but the prediction path never reads them.

The rate is computed for its hierarchy in `rate_check.py`. The grandparent is at (0,0) and the
great-grandparent at (0,0), (−4,0) or (0,−4). Then:
- local = 256, so seen = 1/16;
- parent.seen = 1/16, so the leaf is trusted;
- predicted = 1.000.

The leaf is accepted with error 1.563τ. Its direction is dominated by xy(x² − y²), which is the 1-D
kernel of the 8 child vertices.

**Conclusion: the unchanged checks are not sufficient.** The joint LP over every check the leaf passes is 1.563 > 1 in
the plain fan, and up to 35 when the parent's fan had finer neighbours. In the top-down passes that is
the common case: start-grid parents are kept after their neighbours split.

**So the margins must increase, and margins alone do not suffice:**
- Raising only PRED_MARGIN needs 6.70.
- Raising only the spokes margin never reaches 1.
- With the parent's fan split, no finite margin suffices in case A, and the needed margin is 5.3–6.8 in
  case B (`deg_margin.py` partial, `deg_alt.py`).

## 3. Fix (fix.diff, commit 8056154) and its certificate

### 3.1 Plain-parent gauge

Each kept cell also stores its plain fan (centre and corners). Its interior
points are the children's inner-side midpoints, which `residual()` samples anyway.
- The prediction, the veto's drop test and rule E's drop gate all use
  gauge = max(surplus on the real parent fan, surplus on the plain fan).
- The rate and the stored errors keep the real surplus.
- gauge ≥ S_plain, so every parent configuration satisfies the LP set of its unsplit-parent
  configuration. The residual's points are a superset of that configuration's.
- Measuring the surplus *only* on the plain fan was tried and rejected. On Triptychial source it made
  217 leaves unresolved and lost 835 of the 20k test points (the plain fan's larger surplus slows
  the rate, so leaves go untrusted and end up unresolved below the resolution). See
  `cost/old/`.

### 3.2 Prediction margins

PRED_MARGIN = 1.8 multiplies the predicted error, and SPOKE_MARGIN = 1.25
multiplies the spokes. Certified sup:
- case B: **0.9999** over the 45 configurations (0.982 plain);
- case A: 0.233.
- Uniform-config tradeoff (`fixes2.py`): with spokes ×1, ×1.25, ×1.5 or ×2, the needed PRED_MARGIN
  is 6.70, 1.75, 1.63 or 1.52.

### 3.3 Veto, vertex-only keep

It now also requires VERTEX_MARGIN·m_v ≤ limit, with VERTEX_MARGIN = 2.75;
otherwise the interior is read. Certified sup: **0.9996** over the 45 configurations.

### 3.4 Veto on fans with an inner side split

The interior is always read, the margin is
SPLIT_LOOK_MARGIN = 5.3 (the LP needs 5.27), and the residual must be ≤ τ. Every other fan keeps
LOOK_MARGIN 1.25, for which ρ = 1.178 and the needed margin is 1.25 in all configurations.

### 3.5 Rule E

`measured()` reads the interior when m_v < LOOK_DROP·surplus, the same drop gate the veto
uses. The quartic part is then 0.658 in the plain fan and ≤ 0.687 over the 45 configurations.
Before, it was ∞.

### 3.6 Rule E on fans with an inner side split

Rule E's second path (an untrusted leaf predicted to fail, `untrustedAccepted()`) accepts on
M·m + (M + 1)·B ≤ limit, m the error measured at the children's 8 vertices and 16 interior points,
with the residual and spokes checked. Its LP set is MV, MI ≤ 1/M, R ≤ 1, SP ≤ 1
(`lp2/ruleE_margin.py`, all 171 configurations):

| M | plain | max over fans without an inner split (55) | max over all (171) | worst configuration |
|---|---|---|---|---|
| 2 (UNTRUSTED_MARGIN) | 0.589 | **0.589** | 1.987 | leaf sides [1,1,2,1], [1,2,1,2]: two opposite sides split |
| 4 | | | 1.317 | as above |
| 5.3 (SPLIT_LOOK_MARGIN) | 0.222 | | **0.9943** | as above |

- Every configuration above 0.589 at M = 2 has two opposite sides split (the minimum among them is
  0.841), and every such fan has an inner (sibling) side split, since a quadrant child's two outer
  sides are adjacent. Over each adjacent pair of sides, whichever pair is the outer one, the M = 2
  maximum is 0.589.
- The side midpoints (RA, as for the veto) lower none of these maxima.
- **Rule.** `untrustedAccepted()` takes SPLIT_LOOK_MARGIN in place of UNTRUSTED_MARGIN when
  `innerSplit()`, the same test that selects it for the veto (§3.4). The quartic part of the path is
  then at most **0.9943** over the 171 configurations. The same margin gates the vertex-only reading
  in `measured()` (2·M·m_v ≤ limit). No new constant: the LP's needed margin is again the veto's.
- Rule E's other path (an untrusted leaf predicted to pass) is already bounded by the prediction's
  set (S ≤ 16/1.8, R, SP ≤ 0.8): 0.9999.
- Lemma 2 still holds: this certifies the quartic part only, not the r^α class.

The certificates are leading-order (quartic), trusted-rate and unclipped. Clipped leaves (§8) and
the r^α class of untrusted leaves (Lemma 2) are outside them.

Cost: see `cost/` and section 6.

## 4. Sandwich theorem, with certified constants

**Setting.** Leading order (quartic fields, exact stencil data), trusted rates (two generations within
1/8), no chords or noise, and the veto's gates passing. The fixed builder is used. T*(t) is the minimal
tree whose leaves have their own error e ≤ t, with e taken in the fan the leaf has.

- **Accept side.** Every leaf of T has e ≤ κ_acc·τ, where

      κ_acc = max(0.9999 [prediction], 0.9996 [vertex-only veto], 0.942 [24-point veto], ≤ 1 [split-fan veto])

  so κ_acc ≤ 1, and T ⊇ T*(τ): T is admissible.
  - Unfixed code: κ_acc = 2.11 in the plain fan (vertex-only veto) and up to 35 in other configurations.
- **Split side.** Take a leaf with e ≤ τ/1.8. Its residual is ≤ (32/27)·e < τ and its spokes are
  ≤ 1.25·e < τ, so it can fail only on its prediction. Then S > τ/(1.8·rate) ≥ 4.44τ. Since m ≤ e ≤
  S/8, the veto's drop test passes; 1.25·m ≤ τ; and 2.75·m_v ≤ τ or else the interior is read. So the
  leaf is kept. On a fan whose inner side is split, the same argument holds with e ≤ τ/5.3. Hence

      T*(τ) ⊆ T ⊆ T*(τ/1.8)      (inner-split fans: T*(τ/5.3))

- **Size.** With |T*(t)| ∝ t^(−1/2), the tree has |T*(τ)| ≤ |T| ≤ √1.8·|T*(τ)| = 1.34·|T*(τ)| leaves,
  to leading order.
- **Unfixed code.** T*(2.11τ) ⊆ T ⊆ T*(τ/1.25) in the plain configuration. So
  |T*(τ)|/1.45 ≤ |T| ≤ 1.12·|T*(τ)|, and T is not admissible.

## 5. Higher-order remainder

- **No relative bound.** Over degrees 4..5 with the code's stencils (`higher.py`), the constants blow up:

  | stencil | case B | case A | 24-point ρ |
  |---|---|---|---|
  | c0 | 132.6 | ∞ | 2.13 |
  | c1 | 95.0 | ∞ | 4.40 |
  | c2 | 95.4 | ∞ | 5.33 |

  So the quartic certificate needs a remainder assumption.
- **Stated assumption.** On the stencil support (|x − c|₁ ≤ 5h around the leaf centre), every 5th
  partial satisfies |∂⁵f| ≤ K5, and η := K5·h⁵/τ.
- **Bound (`remainder.py`, plain fan, c0).** Each sampled functional moves by at most δ_j·K5 (S: 0.74;
  R, SP, MV, MI: ≤ 0.05), and the true error by δ_T·K5 (δ_T = 0.04). The LP with inflated bounds gives
  sup ≈ κ + 0.07·η. Concretely: fixed prediction 0.982 → 0.989, and 24-point veto 0.942 → 0.949, at
  η = 0.1. The guarantee is therefore κ·τ + 0.07·K5·h⁵.
- **The rate checks do not enforce η ≪ 1.**
  - A 5th-order-dominated leaf converges at 1/32, which is clamped to 1/16, so it is trusted.
  - The two-generation test only rejects decay slower than 1/8 per level.
  - η → 0 as h → 0 wherever the quartic part does not vanish. Where it does vanish, the fixed margins
    have no slack in their worst configurations (0.9999), so leaves that need that slack need η-slack.
    Recommended: certify against 1 − 0.07·η_max.

## 6. Cost of the fix

Setup:
- Stress run: `exp/merge/stress.mjs`, every field except osc, heap 2 GB, 20k test points.
- Triptychial run: `compare.mjs`, C=source, τ = .003, SKIP_ATLAS.
- Compared against the unchanged prototype.
- Files: `cost/stress_base.txt`, `cost/stress_bezier_surface_lpfix.txt` (the full fix),
  `cost/stress_fix_noRuleE.txt` (the fix without §3.5), `cost/trip_*.txt`.
- The full table is in `cost/summary.txt` (from `cost/summarize.py`).

| | unchanged | fix.diff (§3.1–3.5) | without the rule E gate (§3.1–3.4) |
|---|---|---|---|
| stress, total evaluations | 5,580,842 | 6,258,974 (**+12.2 %**) | 6,085,847 (**+9.0 %**) |
| bumps .01/.003/.001 | 4,974 / 6,887 / 10,348 | +15.5 / +17.3 / +16.4 % | +1.7 / +4.0 / +6.5 % |
| logsing | | +17.3 / +8.8 / +9.0 % | +7.3 / +4.3 / +8.4 % |
| steep | | +16.4 / +16.9 / +17.5 % | +13.0 / +10.0 / +13.6 % |
| osc2 | | +12.9 / −3.1 / +10.5 % | +11.1 / −4.2 / +10.0 % |
| kink | | +18.6 / +44.7 / +51.6 % | +5.3 / +16.1 / +21.3 % |
| spike .001 | 448,027 | +42.3 % | +25.9 % |
| stress overs | tiny 4/6/7, spike@.001 2 | unchanged | unchanged |
| stress lost | | spike@.001 +2; noisy4@.001 20000 (base 19615, noise-limited) | spike@.001 +2 |
| Triptychial source: evaluations | 46,239 | 49,646 (+7.4 %) | 47,763 (+3.3 %) |
| Triptychial source: unresolved / lost points | 58 / 0 | 97 / 0 | 97 / 0 |
| Triptychial source: paths, paths over .005 | 188, 1 | 189, **0** | 189, 0 |
| Triptychial source: max error | 9.5e-4 | 9.5e-4 | — |

**Reading.**
- No stress field changes its overs, so the fixes cost evaluations and buy no measured accuracy on
  these fields. The certified failures need adversarial quartic content: the xy(x² − y²) direction
  placed against the fan.
- Cost by subsection, from quick runs at .003 (bumps/logsing): §3.2 and §3.3 together cost about 1–2 %; §3.4
  about 1 %; §3.5 (the rule E gate) about 4–9 %. The kink and spike growth comes from §3.1 and §3.4.
- Cheaper option: §3.1–3.4 only, at +9 % stress and +3 % Triptychial. §3.5 closes an unbounded
  quartic blind spot in rule E, but rule E's class (r^α) is uncertifiable anyway (Lemma 2).

## 7. Open items

- **Clipped leaves.** No uniform constant exists: a small piece is ∞. Resolved in §8 (fix2) by a per-piece a-posteriori bound;
  without fix2 they are certified only by the boundary resolution.
- **Untrusted leaves (rule E).** Lemma 2 still applies; this work certifies only the quartic part,
  now at most 1 τ on both of its paths (0.9943 predicted to fail, §3.6; 0.9999 predicted to pass).
- **Noise charge on clipped leaves.** Resolved in §8.4: the charge is computed per leaf, (1 + N)·B.
- **Range of configurations.** It is limited to splits at 1/2 and at quarters. Deeper side splits (eighths)
  were not enumerated.
- **The `checked()` spoke test to a finer neighbour's vertex.** It was not modelled; it only adds
  constraints.
- **Dropped rule.** A 24-point rule for blind parents (`degenerate()`, `measuredWithin()` in
  fix.diff) was dropped for cost (+46–151 % on clean fields) and is not in the repository.

## 8. Clipped leaves and the remainder (fix2.diff and fix3.diff, commit e9105a0)

### 8.1 Clipped leaves: a per-piece a-posteriori certificate

**Rule.** A clipped leaf with no jump chord and a non-blind parent is accepted only if its bound K
(below) passes `within(K, 1 + N, tol)`: K ≤ τ and K + (1 + N)·B ≤ τ, where B is the Lemma R roughness
charge and N the leaf's own noise gain (§8.4; before it the coefficient was a fixed 2). Otherwise it
fails, so it is split, or reported unresolved below the resolution, or noise-limited (§8.4). (An
earlier version of this note read the call as "K ≤ 2τ"; the second argument is the noise
coefficient, and the error bound accepted is τ.) No tuned constants are involved: K and N are
computed from the leaf's own geometry and measurements.

**Bound.** Every check the leaf already makes is a linear functional of the quartic remainder q, which
spans u⁴, u³v, u²v², uv³ and v⁴ with u = (x−cx)/size:
- the surplus points;
- the residual samples;
- the spoke samples;
- the boundary bisection samples on the pieces' cut edges.

Write A for these rows, each scaled by its group's measured maximum (surplus, residual, spoke, edge miss),
so |Aq| ≤ 1. For any target functional c and any λ with c = λA, |c·q| ≤ ‖λ‖₁.

The targets c are the degree-4 Bernstein coefficients of the piece error on each piece, split into 16
subtriangles. By the convex-hull property, these bound the sup over the piece. The JS uses
λ = c(AᵀA)⁻¹Aᵀ (`clippedBound`, `invert`, `bernstein4`). If A has rank < 5, K = ∞: no data on the piece
determines the quartic, so no constant can exist (this is why there is no uniform constant).

**Certification.**
- `clip_cert.py`: the exact LP sup is never above K. The two compare as follows:

  | case | LP sup | K |
  |---|---|---|
  | plain | 0.98 | 1.27 |
  | d = .05 | 1.09 | 1.45 |
  | d = .2 | 1.88 | 2.86 |
  | d = 1.3 | 4.93 | 6.30 |
  | d = 1.6 | ∞ | ∞ |

- `clip_verify.py`: random quartics at the measured group bounds always satisfy true ≤ LP ≤ K. The median
  K/LP is 1.16–1.69.
- `validate_clip.mjs`: JS K = 1.2737 against Python 1.269 on a plain leaf. The difference comes from
  duplicate rows; both are valid upper bounds.

**Scope.**
- Jump leaves are excluded: no polynomial model applies across the jump.
- Cut-edge gradients are modelled in the h→0 limit (forward differences).
- A blind parent is already handled by fix.diff.

**Cost.** Measured in `cost2/` (lpfix → lpfix2, evaluations):

| field | lpfix | lpfix2 | change |
|---|---|---|---|
| stress holes (3 τ) | 7787/8189/9353 | 9936/10443/11706 | +27 %, depth 7→13, 4 unresolved |
| stress jump | 5840 | 5840 | 0 |
| stress throws | 2574 | 2602 | +1 % |
| stress crack | 3590/3590/4293 | 3718/3718/4436 | +3.5 % |
| 3857>3035 @source | 2337 | 2337 | 0 (no cuts) |
| PEIRCE>ground | 29,792 (258 unres.) | 29,792 (262 unres.) | 0 |
| Triptychial target | 375,174 (237 unres.) | 606,599 (921 unres.) | +62 % |

In every field, overs and lost points are unchanged: zero overs, and Triptychial target max 2.1e-3 with 196
paths.

The Triptychial target row is the final build, with the edge samples. The other rows are from the build
just before the edge samples were added; the edge samples moved Triptychial target by only 0.3 %.

**Diagnosis (`tripstats.mjs`).**
- 22,126 clipped leaves were checked and 3,724 failed.
- Of those failures, 3,331 (89 %) are blind (rank < 5). These are slivers whose own points do not span
  the quartics.
- The cost is therefore the price of making the slivers honest, not looseness of K: K is at most 1.7× the
  exact LP, and only 393 failures are finite-K.

A cheaper variant would add ≥ 5 interior samples per sliver (about 3 evaluations each) in place of a split.
This is untested.

### 8.2 K5 remainder: can the rate history certify degree 5? No.

`k5_history.py` takes the max error over quintic-plus-quartic remainders subject to the leaf's checks plus
the observed two-generation history:
- the parent surplus and local checks are each ≤ ρ·s;
- the grandparent level is ≤ ρ²·s;
- s = 16/1.8.

| constraint set | sup |
|---|---|
| leaf checks only | 76.1 |
| with history, ρ = 16 | 1.55 |
| with history, ρ = 24 | 1.66 |
| with history, ρ = 32 | 1.74 |
| with history, ρ = 64 | 1.95 |

`k5_margin.py` gives the prediction margin needed to bring the sup to ≤ 1:
- 6.07 when the grandparent is at offset (0,0);
- > 16 when it is at (−2,−2), where the sup is 26.3 at margin 1.8.

So the history cannot certify degree 5 at any acceptable margin, for two reasons:
1. The history constrains coarse errors only from above, through the clamped rate (≥ 1/16). Quintic
   convergence (1/32) is indistinguishable from quartic convergence.
2. Quintic modes vanish on all the coarse-level samples.

**Minimal explicit assumption, for the doc.** On the stencil support |x − c|₁ ≤ 5h of every accepted leaf,
every 5th partial satisfies |∂⁵f| ≤ K5. With η = K5·h⁵/τ, the accepted error is
≤ (κ + 0.07·η)·τ in the plain fan with c0 stencils, where κ is the certified quartic constant of §4–5. The
builder does not check this assumption: it is a hypothesis on f, like the Lipschitz assumption already
stated in Lemma 2.

### 8.3 Sliver samples (fix3.diff, on top of fix2.diff)

**Rule.** Take a clipped leaf whose rows A from §8.1 have rank < 5, meaning blind quartic directions
remain. Before giving up, it evaluates the fewest interior points that make A full rank, then computes K and
accepts the leaf by the rule of §8.1; otherwise it splits.

**Choosing the points.** The choice is a greedy unisolvent set. The candidates are the leaf's interior
points of the children's lattice (step size/4), then of the grandchildren's lattice (step size/8), then the
interior degree-4 domain points (2,1,1), (1,2,1) and (1,1,2) of each piece. Only candidates inside a piece
and not near a vertex qualify. Each step evaluates the candidate whose normalised error functional
ℓ_p = mono(p) − fit(p) has the largest component orthogonal to the span already reached. A direction counts
only above 1e-3, so near-dependent rows do not count as rank. The greedy stops at rank 5 or after 8
evaluations.

The lattice points are on the children's grid, so the value cache hands them to a split for free. On
Triptychial target, 3,039 samples were taken for 2,149 leaves, and only 1,183 of them were new
evaluations: the others came from the cache.

**Why the bound stays valid.**
- In the quartic model, the measured miss f(p) − own(p) equals ℓ_p·q exactly, so the row
  |ℓ_p·q| ≤ |f(p) − own(p)| holds (Lemma R charges the noise, as before). The bound
  |c·q| ≤ ‖λ‖₁ for any c = λA applies unchanged.
- When the weighted normal matrix fails the pivot test (rows with very unequal bounds), K is computed on
  the unit rows U_i = r_i/|r_i|. If c = μU, then |c·q| ≤ Σ|μ_i|/|r_i|, which is another exact
  representation. This also removes the rank-5-but-ill-conditioned cases (1,139 on Triptychial target).

**Check (`verify3.js` + `tripverify.mjs`).** On Triptychial target, for every finite-K clipped leaf, 30
random q were each scaled to touch the constraint set, |Aq| ≤ 1. Across 506,910 trials, max over the pieces
(a 16-step barycentric grid) of |error|/K = 0.9996 ≤ 1. For the unit-row leaves alone, the maximum was
0.012.

**Cost** (`cost3/`; evaluations; Triptychial target via compare.mjs C=target):

| field | fix | fix2 | fix3 |
|---|---|---|---|
| Triptychial target | 375,174 | 606,599 | 465,770 (+24 % on fix, −23 % on fix2) |
| — unresolved | 237 | 921 | 311 |
| — paths / over .005 | 196 / 0 | 196 / 0 | 196 / 0 |
| — max error at points | 2.1e-3 | 2.1e-3 | 2.1e-3 |
| holes (3 τ) | 7787/8189/9353, 0 unres. | 9936/10443/11706, 4 unres. | 8544/8957/10138 (+9 %), 2 unres. |
| throws | 2574 | 2602 | 2602 |
| crack | 3590/3590/4293 | 3718/3718/4436 | 3718/3718/4436 |
| 3857>3035 @source | 2337 | 2337 | 2337 (no cuts) |
| PEIRCE>ground | 29,792, 258 unres. | 29,792, 262 unres. | 29,792, 262 unres. |

No field has overs or lost points; throws keeps the single lost point it has in all three builds.

On Triptychial target, 434 leaves stay blind (from 3,331). These are slivers with no qualifying candidate,
or with non-finite samples; they are split, or unresolved below the resolution.

### 8.4 Noise on clipped leaves (step E)

**The term.** §8.1 is exact for noise 0. With noise, each row's measurement is off by at most B
(Lemma R): |ℓ_i·q| ≤ m_i + B, so the scaled row satisfies |r_i·q| ≤ 1 + B/b_i, b_i the row's bound
(its group's measured maximum, at least BOUND_FLOOR·τ). For c = λA,

    |c·q| ≤ Σ|λ_i| + B·Σ|λ_i|/b_i ≤ K + N·B,   N = max over the coefficients of Σ|λ_i|/b_i,

and the field's own noise at the point adds B: the error is at most K + (1 + N)·B. On the unit-row
path (§8.3) the same sum is taken with μ_i/|r_i| in place of λ_i.

**No fixed coefficient.** A bound "N ≤ 1" (so that the old charge 2·B covered it) cannot be shown: a
group measured near 0 (b_i at the floor) with a nonzero λ_i makes N as large as Σ|λ_i|/(10⁻³·τ). So
the charge is computed per leaf: `clippedBound()` returns [K, N], and the test is
`within(K, 1 + N, tol)`.

**Noise-limited verdict.** Splitting does not shrink B, and N need not shrink either. If K is finite,
the test fails, and (1 + N)·B ≥ τ by itself, then no smaller K can pass this leaf. It is then
reported noise-limited (UNRESOLVED | NOISY, null in `at()`, `stats.clipNoisy`), not split. This
prevents a runaway split driven by a large N. A blind leaf (K = ∞) is split as before.

**Speed.** The whole-leaf estimate that skips the exact bound (`surely()`) now tests
K̂ + (1 + N̂)·B against τ, with N̂ the convex-hull upper estimate of N. The per-coefficient pruning
skips a coefficient only when neither estimate can raise its maximum. There is no early stop, since
the verdict needs the full N.

**Cost** (evaluations, against e9105a0 + bf508ff; both margins of step E): see bezier-surface.md §7.7.

