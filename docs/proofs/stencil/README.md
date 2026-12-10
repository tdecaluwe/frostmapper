# DistortionField's stencil: its error and its limits

`DistortionField.at()` is ½·log2 of the area element of a proj4 map, computed from map
evaluations only (`DistortionField.areaScale()`). This note sets out the stencil's error model:

- where each error comes from and how large it is (sections 1 and 2);
- the fourth-order refinement the model leads to (section 3);
- how the stencil's thresholds and the K model's caps follow from the model and the
  target accuracy (sections 3 and 4; the caps were DistortionSmoothness's, and are now `capOf`
  and `SINGULAR` in `geo/distortion_bounds.js`);
- which constants are free, and how sensitive the results are to them (section 5);
- the results (section 6).

Measurements are against the closed forms of `docs/proofs/projk/` 1, on the 12 projection cases
of the 70-case suite. Each field is compared after removing its constant offset from the formula.

## 1. The stencil and its error terms

The stencil works at a point p with step h. Let u = f(p + h·e_x) − f(p − h·e_x), and v the same
along y. The area element is |u × v|/4h² (for the ground, in R³: the norm of the cross product).

- **Step.** h is 2.5e-6 of the plane's extent: 100 m in 3857, 9e-4° in 4326.
- **Bend.** c = |f(p + h) + f(p − h) − 2f(p)|/|u|, the larger of the two axes. While it exceeds
  STENCIL_CURVATURE = .02 the step halves.
- **Folds and cuts.** One-sided quadrants replace the central stencil.
- **Condition.** cond = |u||v|/|u × v|. It is 1 for a conformal map, and large where the map
  compresses one direction and stretches the other.
- **Units.** A relative area error e is a field error e/(2·ln2).

The error terms:

- **Truncation.** Take an analytic map near a singularity at distance d, with log-like
  derivatives f⁽ⁿ⁾/f′ ≈ (n − 1)!/dⁿ⁻¹. Its bend is c ≈ h·|f″|/2|f′| = h/2d.
  - Second-order differences are each off by h²f‴/6f′ = (4/3)·c². The area combines the two
    directions and multiplies by cond, so its relative error is at most K2·cond·c², with K2 = 8/3
    when both add in full.
  - Fourth-order differences, (8(f(h) − f(−h)) − (f(2h) − f(−2h)))/12h, are each off by
    h⁴f⁽⁵⁾/30f′ = 0.8·(h/d)⁴ = 12.8·c⁴. The area is then off by at most K4·cond·c⁴, with
    K4 = 25.6.
  - In a conformal map the two directions' second-order errors cancel in the area to first
    order: u = f′(1 + ε), v = i·f′(1 − ε), so |u × v| = |f′|²(1 − |ε|²). There the
    second-order area is already fourth order.
- **Rounding in the differences.** About ε·|q|/|Δq| relative, with ε = 2⁻⁵² and q the image.
- **Cancellation in ad − bc.** The cross product of two nearly parallel vectors.
- **The map's own error.** proj rounds badly where its formula cancels, and some projections are
  approximations. Map noise σ_q (in metres), differenced over the step, gives a relative area
  error of about cond·σ_q/(σmin·h), where σmin is the smaller singular value.
- **The step controller.** It watches only the bend, not cond.

## 2. Diagnosis

The table covers 3035's antipode (−170°, −52°) in the 3857 plane (3035>3857@source), by angular
distance δ, over 100 directions each. These are base numbers, from before this work. The c2 and
c4 columns use a fixed step (the stencil's h, h/10 and 10h), not the adaptive one.

| δ | at() | c2, h/10 | c2, h | c2, 10h | c4, h | c4, 10h | cond | bend | proj noise (m) | ε·\|q\| (m) | det cancellation |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 0.25° | 0.52 | 4.4e-3 | 0.52 | 2.8 | 3.8e-4 | 1.8e-2 | 2.1e5 | 3.0e-3 | 9.1e-5 | 4.0e-9 | 8.6e-12 |
| 1° | 1.4e-3 | 4.3e-5 | 1.4e-3 | 0.16 | 5.8e-6 | 4.7e-6 | 6.6e3 | 6.1e-4 | 6.2e-6 | 4.0e-9 | 3.0e-13 |
| 2° | 9.1e-5 | 6.1e-6 | 9.1e-5 | 9.1e-3 | 5.7e-7 | 1.1e-7 | 1.7e3 | 8.1e-4 | 1.4e-6 | 4.0e-9 | 8.9e-14 |
| 4° | 5.6e-6 | 5.8e-7 | 5.6e-6 | 5.7e-4 | 8.9e-8 | 9.6e-9 | 4.2e2 | 3.9e-4 | 5.3e-7 | 4.0e-9 | 2.2e-14 |
| 8° | 3.6e-7 | 8.6e-8 | 3.6e-7 | 3.5e-5 | 1.1e-8 | 1.0e-9 | 1.1e2 | 1.3e-3 | 1.4e-7 | 4.0e-9 | 6.2e-15 |

How the columns are computed:
- **Proj noise:** the largest 4th difference of 41 points h/20 apart, divided by √70.
- **Det cancellation:** the double-precision cross product against an exact one, in field units.

What the table shows:

- **The error is truncation, amplified by cond.** c2's error scales as h² (×100 from h to 10h)
  down to h/10. The bend test passes easily (c ≈ 1e-3 against a limit of .02), but cond is 10³
  to 10⁵. The area is the cross product of two nearly parallel vectors, so their relative
  truncation error is multiplied by cond, which the step controller cannot see.
- **Rounding in the differences is negligible.** ε·|q| = 4e-9 m, against differences of metres.
- **Cancellation in ad − bc is negligible.** At most 8.6e-12 in the field.
- **proj's precision sets the floor.** proj's LAEA forward takes the radius from 1 + cos c, where
  c is the angular distance from the centre. That cancels at the antipode, so the map's noise is
  6e-6 m at 1°: 1,500× ε·|q|, and it grows as δ⁻². Two things follow at 1°:
  - below h/10, c2 gets worse again (h/100 gives 4.1e-4);
  - c4 at 10h is no better than at h.
  Both are limited by noise there.
- **The controller does not shrink into the noise here**, because the bend passes. Near the true
  singular points (Peirce's cones, the lon/lat poles) it does shrink, but there the map's own
  error dominates anyway (below).

The 12 cases at the base (|at() − formula| after the offset, 5,000 seeded points):

| Case | p50 | p99 | max | where the max is |
|---|---|---|---|---|
| trip:source | 2.5e-7 | 1.0e-6 | 2.5e-6 | Triptychial's sheets |
| trip:target | 3.5e-7 | 2.0e-6 | 4.0e-6 | singular point (−180°, 45°) |
| PEIRCE>3857 | 3.5e-7 | 2.0e-6 | 4.8e-5 | singular point (70°, 0°) |
| 3857>PEIRCE@source | 3.5e-7 | 2.0e-6 | 4.9e-5 | singular point (70°, 0°) |
| PEIRCE>ground | 3.5e-7 | 2.0e-6 | 4.8e-5 | singular point (70°, 0°) |
| 3857>ground | 2.9e-10 | 7.2e-9 | 7.6e-9 | 3857's edge (±85°) |
| 3035>3857@source | 8.4e-11 | 3.2e-8 | 2.0e-5 | the antipode |
| 3031>3857@source | 9.9e-12 | 9.4e-11 | 1.5e-10 | |
| 3031>4326@source | 4.5e-11 | 1.7e-7 | 2.9e-4 | the north pole |
| 3031>ground | 4.1e-12 | 1.9e-11 | 3.0e-11 | |
| 3035>3857 | 8.1e-11 | 4.9e-10 | 6.1e-10 | |
| 3857>3035@source | 4.2e-10 | 8.2e-10 | 9.1e-10 | |

- **The Peirce planes.** The p50 of 3.5e-7 is the map's own error (`docs/proofs/projk/` 7:
  PROJ's approximation of the elliptic integral), and fourth-order differences leave it
  unchanged. Near the singular points the error grows as about 0.5 m/d. Radially it is 0.11 at
  4.7 m, 1.1e-3 at 470 m and 9.6e-5 at 4.7 km, the same for the base and the new stencil.
- **3031's north pole in 4326.** 3031 goes to infinity there. The map is conformal and the error
  is truncation, c² ≈ (h/δ)²: 5.8e-5 at 0.1° and 2.3e-6 at 0.5°. Within about 0.09° the bend
  exceeds .02 and the stencil shrinks. The shrunk stencils' error (up to 2.9e-4) is left as it
  was.

## 3. The refinement

**The target.** STENCIL_ACCURACY = 1e-6: away from singular points, at() is to be within 1e-6 of
the field.
- DistortionSmoothness's caps promise it: its soundness test asserts it wherever K is non-null.
- It sits just above A1's measured p99 (2e-6 on the Peirce planes, `docs/proofs/projk/` 7).
- The second-order truncation may take a share of STENCIL_TRUNCATION_SHARE = 1/100 of it. At
  that size it stays invisible next to the maps' own errors.

**The bounds as used.**
- K2 = 2. The largest |c2 − c4|/(cond·c²) measured is 1.7, and the worst case is 8/3; 2 lies
  between them.
- K4 = 256. The largest measured is about 112, at Peirce's cones (7·(2c)⁴); the log model gives
  25.6. 256 leaves a margin of about 2 over the measurement.

**The rule** (`areaScale()`). It applies on the base step only, i.e. round 0. A shrunk stencil is
at a fold or a singular point, and is left as it was.

1. **Trigger.** Refine when K2·cond·c² > 2·ln2·STENCIL_ACCURACY·STENCIL_TRUNCATION_SHARE, i.e.
   cond·c² > 6.9e-9: the second-order area's bound then exceeds its share of the target.
2. **Wider points.** Evaluate f(p ± 2h·e_x) and f(p ± 2h·e_y): four more evaluations. The ±2h
   points must pass the same bend test; if not, the wider stencil is too wide for the map there.
3. **Acceptance window.** Take the fourth-order area if K4·cond·c⁴ < |a4 − a2|/a ≤ K2·cond·c².
   - **Below the window**, the two areas differ by less than the fourth-order area's own bound,
     so it cannot show the second-order area to be wrong. This is the conformal case, where the
     second-order area is already fourth order. It is also better there: at Peirce's cones the
     fourth-order area is the worse one.
   - **Above the window**, the second-order area cannot be off by that much on a smooth map, so
     the ±2h points must straddle something the bend does not show. On 3857>PEIRCE@source the
     mirrored equator is a crease whose sides lie 0.5 m apart. A prototype without the upper
     bound lost up to 6.5e-2 at points there.

This is Richardson extrapolation of the h and 2h central differences, applied to the derivatives.
Applied to the area instead, it gives NaN wherever the 2h area leaves the domain.

**Alternatives measured** at 1°, 2° and 4° from the antipode, with a fixed step h as in section 2:

| Stencil | error at 1° / 2° / 4° | evaluations |
|---|---|---|
| second order (the base) | 1.4e-3 / 9.1e-5 / 5.6e-6 | 5 |
| second order, error-balanced step h/10 | 4.3e-5 / 6.1e-6 / 5.8e-7 | 5 |
| along the first pass's principal directions | 5.2e-6 / 7.5e-7 / 6.7e-8 | 9 |
| Richardson on the area | 7.0e-6 / 6.5e-7 / 8.1e-8 | 9 |
| fourth order (taken) | 5.8e-6 / 5.7e-7 / 8.9e-8 | 9 (the 4 extra only where triggered) |

- **Error-balanced step.** It needs the map's noise level, which is map-specific (proj's LAEA is
  1,500× ε·|q| there), and it is still ten times worse.
- **Cancellation-free determinant.** It does nothing, because cancellation is not the error
  (section 2).
- **Principal directions.** About as good, but they always cost 9 evaluations. They also get
  worse with a larger step (2.8e-6 at 10h, 2° away), because misalignment mixes the stretched
  direction into the compressed one.
- **Another chart** (through lon/lat). It does not help: the antipode is singular in every chart
  of the sphere.

**Cost.** at() locates its point with one forward transform: the domain check in source
coordinates, the round trip in target and ground coordinates. areaScale() then evaluated the
stencil's centre a second time. Now the caller passes the centre in (`center`). That saves one
transform per at(), which pays for the refinement's four extra evaluations on the few stencils
that trigger. Section 6 has the numbers.

## 4. The caps (DistortionSmoothness)

K bounds the exact field. Near the other projection's singular point at() is not within
STENCIL_ACCURACY of the field (smoothly so), and K is null within a cap about the point.

The cap's radius is the least δ beyond which the error model of at() stays within
STENCIL_ACCURACY/CAP_MARGIN; as a relative area error, that is 2·ln2 times this value. The model
uses the base step in radians of ground at the point: hMax along the plane's longer ground axis,
hMin along the shorter. At angular distance δ the bend is c ≈ h/δ, and the model's error is:

- **Within 2·hMax/STENCIL_CURVATURE: unbounded.** There the ±2h points fail the bend test (their
  bend is 2h/δ), so the refinement is not taken; nearer still, the stencil shrinks.
- **Beyond it: K4·cond(δ)·(hMax/δ)⁴ + noise(δ, hMin).** The fourth-order truncation plus the
  projection's own rounding, differenced.

Per singular point (`SINGULAR` in `geo/distortion_bounds.js`, formerly `geo/distortion_smoothness.js`):

- **LAEA's antipode (3035).**
  - Radially ρ = 2R·cos(δ/2), compressed by δ/2; around, the map stretches by 2/δ. So cond = 4/δ².
  - proj computes ρ from 1 + cos c with c = π − δ. Its absolute rounding ε makes ρ off by ε/δ²
    relative, about 2Rε/δ² m. At 1° that is 9.3e-6 m; section 2 measured 6.2e-6.
  - Differenced over the radial step δh/2 (in units of R), that is a relative area error of
    4ε/(δ³·h).
- **The polar stereographic's far pole (3031's north pole).** Conformal, with ρ ∝ 1/δ, so
  cond = 1. There is no noise beyond the differences' rounding (ε·|q|/|Δq| = ε·δ/h).

Both terms decrease with δ, so the radius is found by bisection. At the default step:

| Cap | before | now | limited by | at() at the radius (100 directions) |
|---|---|---|---|---|
| 3035's antipode, 3857 or 4326 plane | 8° | 2.92° | the noise term | 2.4e-7 (base 2.0e-5) |
| 3031's north pole, 4326 plane | 1° | 0.125° | the fourth-order term (the bend limit is 0.09°) | 7.8e-9 (base 3.7e-5) |

Both stay below the 5e-7 the model allows at the radius:
- **Antipode: by a factor of 2.** The noise model is about 1.5× the measured noise, and the worst
  direction is not the one the model assumes.
- **Pole: by a factor of 60.** K4 is the bound at the cones, not at the pole, and the true edge
  is the bend limit, 0.09°.

In the 3857 plane the pole lies outside the extent. The step on the ground vanishes there, and so
does the cap. The radius follows the step: with a relativeStep of 1e-6 or 1e-5 instead of
2.5e-6, the antipode's cap is 3.96° or 2.43°, and the pole's 0.050° or 0.499°.

## 5. The constants: derived and free

| Constant | Value | Status | Effect |
|---|---|---|---|
| STENCIL_ACCURACY | 1e-6 | free: the target | the trigger and the caps |
| STENCIL_TRUNCATION_SHARE | 1/100 | free | the trigger |
| STENCIL_K2 | 2 | derived: 1.7 measured, 8/3 worst case | the trigger and the window's upper end |
| STENCIL_K4 | 256 | derived: 112 measured (25.6 in the log model), margin 2.3 | the window's lower end and the caps |
| CAP_MARGIN | 2 | free | the caps |
| STENCIL_CURVATURE | .02 | as before (the edge extrapolation's budget) | the shrink, the 2h test, the caps' inner limit |

How they combine:
- **Trigger:** cond·c² > 2·ln2·ACCURACY·SHARE/K2 = 6.9e-9.
- **Window:** (K4·cond·c⁴, K2·cond·c²].
- **Caps:** section 4.

**Sensitivity.** Each row changes one constant and leaves the rest at their defaults; the default
row is in bold. Errors are over 5,000 seeded points per case. The loss column compares 10,000
points per case pointwise against the base.

| Setting | transforms / at(), 3857>ground | p99 3857>ground | p99 3035>3857@source | max 3035>3857@source | p99 3031>4326@source | largest loss against the base outside the caps |
|---|---|---|---|---|---|---|
| SHARE 1/10 | 6.00 | 7.2e-9 | 8.3e-9 | 6.5e-8 | 2.2e-8 | 4.8e-9 |
| **SHARE 1/100** | 6.11 | 6.0e-9 | 2.8e-9 | 5.7e-8 | 3.7e-9 | 4.8e-9 |
| SHARE 1/1000 | 7.53 | 6.2e-10 | 2.0e-9 | 5.7e-8 | 4.3e-10 | 4.8e-9 |
| K2 1.5 | 6.00 | 7.2e-9 | 3.6e-9 | 1.2e-5 | 4.7e-9 | 4.8e-9 |
| K2 4 | 6.53 | 3.1e-9 | 2.2e-9 | 5.7e-8 | 2.0e-9 | 4.8e-9 |
| K4 64 | 6.11 | 6.0e-9 | 2.8e-9 | 5.7e-8 | 3.7e-9 | 9.4e-7 (Peirce's and Triptychial's cones) |
| K4 1024 | 6.11 | 6.0e-9 | 2.8e-9 | 5.7e-8 | 3.7e-9 | 4.8e-9 |

- **SHARE** trades accuracy for evaluations where the map is smooth (3857>ground, at 3857's
  edge). 1/1000 is ten times as accurate there for 23% more transforms. All three settings stay
  far below the target, so 1/100 is the cheap end of "invisible".
- **K2** below its measured 1.7 rejects refinements that are correct: the antipode's max stays at
  1.2e-5. Above it, the window's upper end widens and the trigger fires more often. 4 is still
  safe on the 12 cases.
- **K4** below the measured 112 accepts fourth-order areas at Peirce's cones where they are worse
  (losses up to 9.4e-7). From 256 up, nothing changes.
- **Losses at the default.** The largest, 4.8e-9 (5.5° from the antipode, base 1.1e-9), is at
  noise level. Inside the antipode's cap a few points lose: 6.7e-5 at 0.39° (base 2.5e-5, new
  9.2e-5) and 7.4e-8 at 2.7°. Most points there gain, by up to 2.8.
- **CAP_MARGIN** 1, 2, 4 gives an antipode cap of 2.32°, 2.92°, 3.68° and a pole cap of 0.105°,
  0.125°, 0.148°.
- **ACCURACY** 1e-7 or 1e-5 gives 6.29° or 1.36° at the antipode and 0.222° or 0.090° at the
  pole.
- **K4** 64 or 1024 leaves the antipode's cap at 2.92° (it is noise-limited) and gives 0.090° or
  0.176° at the pole.

## 6. Results

Cost: 5,000 seeded points per case, the best of 5 runs (each run passes over the case list
twice, for the JIT), with base and new runs interleaved:

| Case | transforms / at(), before → after | µs / at(), before → after |
|---|---|---|
| trip:source | 12.00 → 10.00 | 4.73 → 4.10 |
| trip:target | 13.00 → 11.29 | 6.29 → 4.95 |
| PEIRCE>3857 | 12.98 → 11.34 | 4.28 → 3.68 |
| 3857>PEIRCE@source | 5.99 → 5.01 | 5.11 → 4.98 |
| PEIRCE>ground | 7.00 → 6.18 | 4.10 → 4.25 |
| 3857>ground | 7.00 → 6.11 | 1.32 → 1.43 |
| 3035>3857@source | 1.23 → 1.18 | 0.41 → 0.46 |
| 3031>3857@source | 2.91 → 2.53 | 1.20 → 1.26 |
| 3031>4326@source | 2.37 → 2.10 | 1.17 → 1.18 |
| 3031>ground | 7.00 → 6.00 | 4.34 → 4.47 |
| 3035>3857 | 7.00 → 6.00 | 2.42 → 2.29 |
| 3857>3035@source | 6.00 → 5.00 | 2.47 → 2.22 |
| total | | 37.8 → 35.3 (−6.8%) |

Run to run, a case's time varies by about 10%. The cases that read slower above were rerun on
their own, 3 interleaved runs of 10 passes each. On the best of those, the new code is as fast or
faster:
- 3857>ground: 1.33 → 1.32 µs (1.25 with the refinement off);
- 3035>3857@source: 0.35 → 0.34;
- PEIRCE>ground: 3.90 → 3.47;
- 3031>3857@source: 1.17 → 1.03.

The refinement fires on few stencils. Its share is the transforms above 6 on 3857>ground: 0.11 of
4 extra evaluations, i.e. on 2.75% of at() calls.

Error (|at() − formula| after the offset, 5,000 seeded points), before → after:

| Case | p50 | p99 | max |
|---|---|---|---|
| 3857>ground | 2.9e-10 → 2.4e-10 | 7.2e-9 → 6.0e-9 | 7.6e-9 → 6.4e-9 |
| 3035>3857@source | 8.4e-11 → 8.2e-11 | 3.2e-8 → 2.8e-9 | 2.0e-5 → 5.7e-8 |
| 3031>4326@source | 4.5e-11 → 3.0e-11 | 1.7e-7 → 3.7e-9 | 2.9e-4 (the shrink zone, unchanged) |
| the Peirce planes, Triptychial | unchanged | unchanged | unchanged (the maps' own error) |
| 3031>3857@source, 3031>ground, 3035>3857, 3857>3035@source | unchanged | unchanged | unchanged |

By distance from the antipode (3035>3857@source, 100 directions), before → after:

| δ | 0.25° | 0.5° | 1° | 1.5° | 2° | 2.5° | 2.92° | 4° | 6° | 8° |
|---|---|---|---|---|---|---|---|---|---|---|
| before | 0.52 | 2.4e-2 | 1.5e-3 | 2.9e-4 | 9.1e-5 | 3.7e-5 | 2.0e-5 | 5.7e-6 | 1.1e-6 | 3.5e-7 |
| after | 3.8e-4 | 4.5e-5 | 5.2e-6 | 1.7e-6 | 7.1e-7 | 3.4e-7 | 2.4e-7 | 1.1e-7 | 2.8e-8 | 1.3e-8 |

By distance from the north pole (3031>4326@source):

| δ | 0.01° | 0.05° | 0.1° | 0.125° | 0.25° | 0.5° | 1° | 2° |
|---|---|---|---|---|---|---|---|---|
| before | 2.9e-4 | 2.3e-4 | 5.8e-5 | 3.7e-5 | 9.3e-6 | 2.3e-6 | 5.8e-7 | 1.5e-7 |
| after | 2.9e-4 | 2.3e-4 | 1.9e-8 | 7.8e-9 | 5.1e-10 | 4.1e-11 | 2.4e-11 | 1.0e-11 |

At Peirce's singular point (70°, 0°) and Triptychial's (−180°, 45°) the radial tables are
identical to the base's: the shrunk stencils are left alone.

Synthetic checks (`tests/geo/distortion_field_node.mjs`):
- A spherical LAEA in lon/lat radians near its antipode, against the exact ½·log2 cos φ, at
  1°, 2°, 4° and 8°: from 1.5e-3, 9.6e-5, 6.0e-6, 3.8e-7 to 4.8e-6, 7.3e-7, 8.5e-8, 7.3e-9.
- The conformal map z ↦ 1/z stays at 1.9e-8.

## 7. What is not addressed

- **The maps' own errors** (Peirce's 3.5e-7 p50, LAEA's rounding near the antipode) are not the
  stencil's, and no stencil of map evaluations removes them.
- **One-sided quadrants** (folds, cuts, edges) and shrunk stencils stay second order. Their error
  is within the fold's own and the edge extrapolation's budget, and the shrunk ones sit at
  singular points where the map's error dominates.
- **Inside the caps**, at() is better than before but not within STENCIL_ACCURACY. Closer to the
  antipode than about 1°, only an analytic area scale would be, and that is out of scope.
