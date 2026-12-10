# The distortion spline

The reprojection band planner approximates a `DistortionField`
(`geo/distortion_field.js`, the log2 ground-scale ratio of two projections) by
a `TriangularSpline` ([`spline/README.md`](../spline/README.md)) at
$\tau = 0.003$. It replaces `ContourAtlas` there. The spline module is
generic; everything specific to projections is in `geo/`:

| file | content |
|---|---|
| `geo/distortion_spline_field.js` | `distortionSplineField(field)`: a DistortionField as the spline's generic field |
| `geo/distortion_bounds.js` | the K model: proved bounds on the field's 4th partials per plane (every app plane) |

Tests: `tests/geo/distortion_spline_field_node.mjs` and `tests/geo/distortion_bounds_node.mjs`
(the 2-D latitude planes' K against a reference; OpenLayers loader).

## Usage

```js
import {TriangularSpline} from '../spline/index.js'
import {distortionSplineField} from '../geo/distortion_spline_field.js'

const s = TriangularSpline.build(distortionSplineField(field), {tolerance: .003})
const data = s.toData()                       // structured-cloneable, buffers transferable

// target coordinates (the app's default): the domain polygon is in the data
const copy = TriangularSpline.fromData(data)
// source coordinates: the domain is a predicate, passed again
const copy2 = TriangularSpline.fromData(data, {inside: distortionSplineField(field).domain.inside})
```

## What the adapter maps

`distortionSplineField` reads only the field's public API (`serialize()`,
`extent`, `at`, `unclipped`, `domainParts`, `boundary`) and returns
`{at, extent, evalErr, K4Box?, K4BoxRefine?, isotropic?, K5Box?, domain?}`:

- **Values.** Target coordinates: `field.at`. Source coordinates:
  `field.unclipped`, defined past the domain's edge, so stencils near the edge
  keep their samples.
- **Evaluation error** $\delta$ = `DISTORTION_EVAL_ERROR` = 5e-6: the stencil's
  truncation and the projections' rounding, measured at 2–5e-6 away from
  singular points.
- **Domain.** Target coordinates: `{curves: field.boundary()}`, the field's
  certified boundary curves with bend bounds; the spline turns them into a
  polygon within minLen/4 and carries it in its data. Source coordinates:
  `{inside}`, true where every one of `field.domainParts(p)` is ≤ 0 (a null
  answer counts as inside); not in the data. The clip matters there: for 3031
  and 3035 sources 100,578 and 153,184 of 160,801 grid points lie outside,
  while for Triptychial and 3857 sources none do.
- **K.** `K4Box` is the K model's `cell(box, 'both')` → `[lo, hi]` (the disc
  Taylor model `cellDT` first for the harmonic theta model, the plain interval
  cell where it throws). `K4BoxRefine: false` within the other projection's
  singular cap (each box's own enclosure only). `isotropic` for harmonic and
  1-D fields. `K5Box` (harmonic fields only) enables the hexagonal gradient
  stencil.

The K model is rebuilt from `field.serialize()` (codes and definitions), so
the adapter needs nothing from the field beyond its public API.

| plane / pair | K |
|---|---|
| Mercator plane against Peirce/Triptychial | harmonic: closed form ($\lvert\partial^4 f\rvert \le \lvert G^{(4)}\rvert/\ln 2$ in every direction) |
| Peirce/Triptychial plane against Mercator or lon/lat | theta-series Taylor model (harmonic part complex, rest real) |
| latitude plane against latitude projection, 1-D ($f = h(y)$) | ODE recurrences |
| 2-D latitude planes (3031, 3035), $f = h(t(x, y))$ | ODE recurrences in $t$, composed with $t$'s box jet to order 4 (Faà di Bruno) |

## The 3031 / 3035 planes

EPSG:3031 (polar stereographic) and 3035 (LAEA Europe) are 2-D latitude
planes: the field depends on the geographic latitude only, and the latitude
on both plane coordinates. Their K composes the 1-D latitude model with a box
jet of the plane's simple variable ("2-D latitude planes" below). Every leaf
is certified; until this K existed every leaf was measured (checked against
fresh samples, not proved).

- 3031: the domain has a hole about the pole ($|\varphi| > 85.05°$ is outside
  the Mercator source) and an outer boundary curve wholly outside the plane's
  extent; that curve's side comes from the extent's samples (`farSide` in
  `spline/domain.js`). K is not limited to the domain there (below).
- 3035: its extent lies inside the Mercator domain. No boundary bend is proved
  for the 3857 → 3035 pair, so its curves give no domain and the spline clips
  at null samples only (none occur): `clip` is `null`.

## 4th-derivative bounds

Interval arithmetic with every
operation rounded outward: one ulp for $+,-,\times,\div,\sqrt{}$, **4 ulps for
Math's elementary functions** (V8's are within 1.3). Composition through the
plane's inverse uses Taylor jets.

- *Disc Taylor model* (`cellDT`, harmonic theta model): point jets at the box
  centre, the remainder from box jets over the enclosing disc. It is ×1.0–1.2 of
  the sampled sup on leaf boxes.
- *Harmonic theta model*: in a Peirce plane, $f = \operatorname{Re} G/\ln 2$
  plus a non-harmonic part, so $|\partial^4 \operatorname{Re} G| \le |G^{(4)}|$
  in every direction. $G$ is evaluated through the theta series of
  $\operatorname{cn}$ with bounded tails.
- *Mercator against Peirce*: $G = \tfrac12\sum_k \log(e^{iz/a} - r_k)$ + linear.
  Then
  $$|G^{(4)}| = \tfrac12 a^{-4}\sum_k \frac{|q_k A_3(q_k)|}{|1-q_k|^4}, \qquad q_k = e^{iz/a}/r_k,$$
  with $A_3$ the Eulerian polynomial. This is bounded exactly over the box's
  polar sector.

### 2-D latitude planes (3031, 3035)

Write $u = x/A$, $v = y/A$ ($A$ = 6378137 m), $s = \sin\varphi$, and
$H(s) = \ln 2\cdot f$, the sum of the latitude terms $\sum_i w_i \log p_i(s)$
(the table at the top of `distortion_bounds.js`; for 3857 → 3031 and
3857 → 3035 it holds $\log(1\pm s)$, $\log(1 - e^2s^2)$ and, for 3031,
$\log\frac{1 - es}{1 + es}$). In both planes $f = h(t(u, v))$, with $t$ the
plane's simple variable and $h = H\circ s(t)/\ln 2$. A box
$[x_0, x_1]\times[y_0, y_1]$ gives:

1. a **box jet** of $t$: at every point $p$ of the box the Taylor
   coefficients $t_{ij}(p)$ of $t$ at $p$ up to degree 4, each enclosed by an
   interval valid for every $p$ (the jet arithmetic of the Peirce plane, every
   operation outward-rounded); its constant part is the box's range
   $T_0 \ni t(p)$;
2. a **univariate jet** of $h$ in $t$ over $T_0$: intervals
   $h_k \ni h^{(k)}(\tau)/k!$ for every $\tau \in T_0$, $k \le 4$;
3. their **composition** (`composeOrd`, Faà di Bruno in jet form): with
   $d = t(p + \delta) - t(p)$, a polynomial in $\delta$ with no constant term,
   $$[f]_4(p) = \sum_{k=1}^{4} h_k\,[d^k]_4,$$
   $[\cdot]_4$ the homogeneous degree-4 part in $\delta = (\delta u, \delta v)$.
   This is exact at every $p$ (the Taylor series of $h$ at $t(p)$, and $d^k$
   starts at degree $k$), so evaluating it in intervals encloses every point's
   coefficients $c_{ij}$, and
   $$\Bigl|\frac{\partial^4 f}{\partial x^i\,\partial y^j}\Bigr| \le K = \max_{i+j=4} \frac{i!\,j!\,\lvert c_{ij}\rvert}{A^4}.$$

**The latitude jet.** $s(t)$ is the inverse of an increasing function
$t(s)$. Its value enclosure $s_0 \supseteq s(T_0)$ comes from float bisection
and is then *verified* in interval arithmetic ($t(s_{lo}) \le \min T_0$,
$t(s_{hi}) \ge \max T_0$, widening the candidate by 1e-13 … 1e-4 until that
holds, else $\pm 1$). Its Taylor coefficients come from the ODE
$ds/dt = G(s)$:
$$s_k = \frac{g_{k-1}}{k}, \qquad g = G(s) \text{ as a jet,}$$
and $H$'s logs from $L = \log P$:
$L_k = \bigl(P_k - \tfrac1k\sum_{j=1}^{k-1} j\,L_j\,P_{k-j}\bigr)/P_0$.

**3031** (south polar stereographic, $\varphi_c = -71°$, WGS84): $\rho = A\,m_c\,
t(\varphi)/t_c$ with the conformal $t(\varphi)$, so
$$t := k\,(u^2 + v^2) = \frac{1 + s}{1 - s}\,E(s), \qquad E(s) = \Bigl(\frac{1 - es}{1 + es}\Bigr)^{e}, \quad k = (t_c/m_c)^2,$$
$$\frac{ds}{dt} = \frac{(1 - s)^2\,(1 - e^2s^2)}{2(1 - e^2)\,E(s)}.$$
$t$ is a quadratic, $d = 2k(u\,\delta u + v\,\delta v) + k(\delta u^2 + \delta v^2)$,
and the composition is Faà di Bruno for $h(k\rho^2)$ in closed form:
$$[f]_4 = h_2\,k^2(\delta u^2 + \delta v^2)^2 + 12\,h_3\,k^3(u\,\delta u + v\,\delta v)^2(\delta u^2 + \delta v^2) + 16\,h_4\,k^4(u\,\delta u + v\,\delta v)^4,$$
e.g. $\partial_x^4 f = \tfrac{24}{A^4}\bigl(h_2k^2 + 12h_3k^3u^2 + 16h_4k^4u^4\bigr)$,
which is $h''''q_x^4 + 6h'''q_x^2q_{xx} + 3h''q_{xx}^2$ for $q = k\rho^2$. $T_0$
is $k(U^2 + V^2)$ with the squares as squares (not $U\cdot U$, which straddles
0 on a box across an axis). The same ODE in $w = \log t$ (rational in $s$), or
as $ds/dt = (1 - s^2)(1 - e^2s^2)/(2(1 - e^2)\,t)$, is equivalent, but its
intervals are wider: 6,212 and 9,097 leaves instead of 3,692.

**3035** (oblique LAEA, $\varphi_1 = 52°$, $\lambda_0 = 10°$, GRS80): the
inverse formulas, normalised by $R_q = A\,r_q$, $r_q = \sqrt{q_p/2}$:
$$X = \frac{x - x_0}{A\,D\,r_q},\quad Y = \frac{D\,(y - y_0)}{A\,r_q},\quad D = \frac{m_1}{r_q\cos\beta_1},\quad \rho^2 = X^2 + Y^2,$$
$$\sin\beta = \sin\beta_1\Bigl(1 - \frac{\rho^2}{2}\Bigr) + Y\cos\beta_1\sqrt{1 - \frac{\rho^2}{4}}$$
($\cos c = 1 - \rho^2/2$ and $\sin c/\rho = \sqrt{1 - \rho^2/4}$ for $c = 2\arcsin(\rho/2)$), then
$$t := Q = q_p\sin\beta = q(s) = (1 - e^2)\Bigl(\frac{s}{1 - e^2s^2} + \frac{\operatorname{atanh}(es)}{e}\Bigr), \qquad \frac{ds}{dQ} = \frac{(1 - e^2s^2)^2}{2(1 - e^2)}.$$
The box jet of $Q$ is built from $X$, $Y$ (exact linear jets), $\rho^2$ and
$\sqrt{w}$ by its recurrence $r_k = \bigl(w_k - \sum_{j=1}^{k-1} r_j r_{k-j}\bigr)/(2r_0)$,
then composed as above.

**No truncation, no tail.** The geodetic latitude is not taken from the
authalic series $\varphi = \beta + \sum_k c_k \sin 2k\beta$ (proj's inverse,
truncated): $s$ is the exact root of $q(s) = Q$, its value verified, its
derivatives from the ODE. Every coefficient is a finite recurrence over
closed forms ($\log$, $\exp$, $\sqrt{}$, polynomials), so nothing is
truncated and no tail needs a bound; what proj's series inverse differs by
is evaluation error ($\delta$). Nor is there a Taylor remainder: K bounds the
4th coefficient itself at every point (interval coefficients over the box),
not a Taylor model of $f$. The degree-$k$ part of every jet operation reads
only its operands' parts of degree $\le k$, so these jets stop at order 4
(`Jet.variable(…, ORD)`): the same K bit for bit as order-6 jets (checked on
69 boxes), at 0.4× the cost.

**Domain.** In target coordinates the 1-D latitude model fails beyond the
Mercator domain ($|s| > \tanh\pi$). The 2-D model does not: its formula is
the field's analytic extension, finite up to the singular points, so K over
a box reaching into 3031's pole hole bounds that extension, which equals the
field wherever the field is defined. (With the limit, the gradient stencils'
boxes at the hole's edge had no K, and 960 leaves along it stayed unresolved.)

**Singular points** throw UNBOUNDED, as the other models' do: 3031's south
pole ($s = -1$: $\log(1 + s)$ divides by an interval holding 0; every box
holding the origin) and north pole ($s \to 1$, $\log(1 - s)$; reached in
floating point only at $|x| \gtrsim 10^{15}$ m); 3035's antipode ($\rho = 2$:
$\sqrt{1 - \rho^2/4}$ fails at 0 and beyond, so every box meeting the circle
$\rho = 2$ or lying outside it throws). Non-finite boxes throw.

**Lower end.** `cell(box, 'both')` returns $[\,lo, hi\,]$ with
$lo = \max_{i+j=4} i!\,j!\,\operatorname{mig}(c_{ij})/(A^4\ln 2)$ (mig: the
least $\lvert\cdot\rvert$ over the interval): every point of the box has a
4th partial at least $lo$, so every box meeting it has an enclosure at least
$lo$.

**Checks.** Scratch scripts against an independent reference: mpmath at
32–50 digits, $\varphi(x, y)$ by root finding on the *forward* projections,
the 3031 area element $\rho\,d\rho/d\varphi$ by numerical differentiation,
the partials by `mp.diff` (stable to all printed digits from 40 to 70
digits; the reference field agrees with `field.at` to 7e-10). The table gives
$hi$ over the largest reference partial at the box's sampled points (3×3; for
the largest boxes that undersamples the sup, so the ratio overstates the
overestimate):

| box side | 3031: boxes, min / median / max | 3035: boxes, min / median / max |
|---|---|---|
| 1 m (one point) | 149: 1.000001 / 1.000008 / 1.00008 | 100: 1.000003 / 1.00001 / 1.00008 |
| 50 m | 16: 1.0002 / 1.001 / 1.006 | 6: 1.0001 / 1.0003 / 1.004 |
| 1 km | 16: 1.005 / 1.04 / 1.12 | 6: 1.005 / 1.01 / 1.04 |
| 5 km | 15: 1.03 / 1.16 / 1.81 | 6: 1.01 / 1.07 / 1.50 |
| 30 km | 14: 1.16 / 2.9 / 5.0 | 6: 1.13 / 1.29 / 1.39 |
| 150 km | 8: 2.2 / 5.5 / 12.5 | 6: 2.1 / 3.1 / 9.3 |

No $hi$ is below a reference partial and no $lo$ above one (3031: 69 boxes,
30 of them along the 85.05° hole, and the 1 m boxes; 3035: 60 boxes and the
1 m boxes). `tests/geo/distortion_bounds_node.mjs` repeats this at 6 points
per plane (boxes of 1 m to 300 km) and checks the singular points.

**Leaf count.** The certified leaves are smaller than the measured ones were,
because the split certificate bounds the error well above the error the audit
finds. These planes' K is a bound per axis partial, not on every directional
derivative, so the a-priori Hermite part comes from the frames' Taylor scan,
4–9× above the isotropic rule. The certificate's isotropic yield (`spline/README.md`,
"The certificate as a generator") bounds the directional 4th derivative by
$K_{dir}$ from the axis partials and halves the leaves (3031: 3,692 → 1,882;
3035: 461 → 239); the audit's max err/τ is still only .011–.03.

The K cover (`spline/k_cover.js`) queries these cells; the `lo` end lets it
stop when no cover of a box could pass.

## Results

Node 22, one core of a 4-core machine. "CPU" is process CPU (all threads,
including JIT and GC); "main" is main-thread CPU. MB = 10⁶ bytes.

### Every app target projection (source EPSG:3857, target coordinates, full extent, τ = .003)

| target | leaves | evaluations | unresolved | measured leaves | CPU cold (s) | output bytes |
|---|---|---|---|---|---|---|
| FROST:TRIPTYCHIAL | 3,395 | 24,481 | 89 | 153 | 1.8–2.1 | 1,386,076 |
| EPSG:3857 | 1,465 | 8,969 | 0 | 72 | 0.81 | 540,657 |
| EPSG:3031 | 1,882 | 9,971 | 0 | 0 | 1.4 | ×2.3 |
| EPSG:3035 | 239 | 1,269 | 0 | 0 | 0.35 | ×4.5 |

- **No failures.** Every build completes and `check()` is ok.
- **EPSG:3857 → 3857** is the identity, so the field is 0 up to rounding
  (|values| ≤ 1.2e-13). Its 1,465 leaves are set by the evaluation error, not by
  the field: with $\delta$ = 5e-6, the gradient stencils' error $\propto \delta/s$
  times the leaf size has to stay under τ. A constant-0 field with
  `evalErr: 5e-6` on the same extent gives 2,720 leaves; with `1e-12`, 18.
  This is the $\delta$ floor every DistortionField spline has
  (`DISTORTION_EVAL_ERROR` = 5e-6).
- **EPSG:3031 and 3035** are 2-D latitude planes, certified through the
  composed K (above). Before it every leaf was measured: 740 leaves (766
  entries), 20,496 evaluations, 1.0–1.15 s for 3031; 55 leaves, 1,398
  evaluations, 0.09–0.12 s for 3035. Certified, 3031 has 2.5× the leaves (and
  half the evaluations: no fresh check samples) and 1.3× the CPU; 3035 has 4.3×
  the leaves and 3× the CPU. At the domain's hole edge, leaves with no sampled
  corner that refinement cannot split (the resolution floor) and that lie outside
  the domain polygon are out (`spline/README.md`, "Where s is null"). Their output bytes are the ratio to the measured
  build in the same data format (the spline's data format changed after the
  other rows were measured).

Triptychial rows (target and source over the full extent; *tear* is the
sub-extent .52, .53, .64, .77 of the target extent, a blob where the sheet is
cut):

| row | leaves | evaluations | unresolved | CPU cold (s) | output bytes |
|---|---|---|---|---|---|
| target | 3,395 | 24,481 | 89 | 1.8 | 1,386,076 |
| source | 3,578 | 18,764 | 135 | 1.0–1.3 | 1,398,730 |
| tear | 352 | 3,795 | 0 | 0.6 | 142,330 |

Output bytes on target: patches (`aff`, `ct`, `nok`) 443 KB, the walk (`tv`,
`nb`, `id`, `seed`) 231 KB, the insertion DAG (`ks`, `kl`, `dv`, `leaf`, `npc`)
712 KB, the domain polygon 3 KB.

### Shared-vertex data (version 2) and builder memory

The rows above are in data version 1 (corners per leaf, controls ×10 per entry,
the DAG by triangle id). Version 2 (layout: [`spline/README.md`](../spline/README.md#data-layout-todata-version-2))
stores each vertex once, refers to vertices by index in the narrowest unsigned
type, keeps corner controls once per vertex, and rebuilds `aff` and `ct` on
load. The meshes, `at`, `certified` and `locate` are bit for bit the same, and
so are `ct` and `aff` after a round trip. These were checked on the rows below,
the test fields and EPSG:3031/3035, with 0 differences over 0.1 M random points
plus every leaf's corners, centroid and 21 points per edge (nudged in and out
by 1e-9 and 1e-12).

| row | data v1 (B) | data v2 (B) | run-time v1 → v2 (B) | fromData (ms) v1 → v2 | `at` (µs) v1 → v2 |
|---|---|---|---|---|---|
| target | 1,389,164 | 421,775 | 1,386,076 → 711,178 | 0.31 → 1.15 | 0.150 → 0.124 |
| source | 1,398,730 | 422,442 | 1,398,730 → 729,612 | 0.01 → 0.79 | 0.555 → 0.539 |
| tear | 150,170 | 47,997 | 142,330 → 71,373 | 0.64 → 0.97 | 0.160 → 0.143 |
| EPSG:3031 | 1,484,211 | 471,305 | 1,457,683 → 762,037 | 0.81 → 1.90 | 0.318 → 0.308 |
| EPSG:3035 | 167,041 | 47,274 | 167,041 → 86,295 | 0.01 → 0.41 | 0.092 → 0.073 |

Target, v2 data by array: controls `cv` 188 KB and `vf` 17 KB, the DAG (`dv`,
`ks`, `kl`, `roots`) 139 KB, `vxy` 33 KB, the walk (`lv`, `id`, `seed`, `np`,
`pv`, `ek`) 42 KB, `nb` omitted (the edge rule reproduces it), clip 3 KB.

The builder uses the same shared-vertex form while it refines. Per vertex:
x, y and value in typed arrays, and the list of its triangles. Per triangle:
corner vertices, status and bound. It derives corner coordinates, controls, K
bounds over a triangle and the part sups when it needs them. The K cover keeps
its own boxes and quadtree cells in typed arrays (target: 7,311 boxes and
10,541 cells, 1.45 MB at capacity, down from 3.6 MB of objects). Builder live
peak (forced GC every 25 insertions): target 18.8 → 10.5 MB, source
17.7 → 9.4 MB, tear 4.2 → 3.1 MB. The meshes are unchanged and warm main-thread CPU does not
regress. Median of per-process medians, 4 processes per arm in both orders:
target 0.75 → 0.68 s, source 0.30 → 0.29 s, tear 0.126 → 0.115 s.

### Warm CPU against the prototype

Paired warm runs against the prototype the module was taken from: one process
alternates builds of both, 8 rounds, rounds 3–8 paired, 3 processes per order,
both orders. The estimate is the geometric mean of the two orders' median
ratios, which cancels the in-process position bias (3–12 % toward the second
arm in A/A runs). The spline's clock also covers setting up the K model and the
domain; the prototype's started after them. Meshes are identical in every pair.

| row | main thread (median s) prototype / spline | ratio: order AB, BA, symmetric | process CPU prototype / spline | symmetric |
|---|---|---|---|---|
| target | .952 / .890 | .986, .940 → **−3.7 %** | 1.193 / 1.002 | **−11.7 %** |
| source | .444 / .414 | .966, .855 → **−9.1 %** | .592 / .506 | **−16.1 %** |
| tear | .185 / .162 | .878, .861 → **−13.1 %** | .303 / .267 | **−17.0 %** |

No row regresses.

### Browser worker

Measured on the prototype, whose meshes and code paths this module keeps
(Chromium V8 15.8 worker vs Node 22, warm thread CPU): trip target 777 vs
975 ms, source 347 vs 435, tear 157 vs 180. That is about 20 % cheaper in the
worker; cold is 13 % cheaper. Synthetic rows are the same or cheaper. Browser
meshes can differ from Node's in the last bits on rows whose field calls
`exp`/`sin` (V8 15.8's libm is correctly rounded, Node's fdlibm is within
1.3 ulp). Both stay inside the K model's 4-ulp widening, and the browser meshes
audit at 0 over τ, 0 over bound, 0 structural.

### Precomputed band masks (tried, not adopted)

Deflated per-tile precomputed masks of the coarsest levels saved main-thread planning only on the first view of a coarse level after each load (Chromium, unthrottled: 29–42 ms at the whole-world view, z2.9, DPR 1–2; ≤ 7 ms at z6), which didn't justify ~260 lines, 450–650 ms of worker time and 0.5–0.7 MB.

### Memory

Triptychial target, Node:

- **Live heap peak during the build: 60.3 MB.** Of that, 38.4 MB is setup (the
  field, the K model, OL/proj4; **29.9 MB of it is OL's transform cache**) and
  21.9 MB is the builder's own. The builder's share peaks at the end of the
  build: K cover 3.6 MB, gradients 1.6 MB, triangle records ~3 MB, bound
  records 1.2 MB and so on.
- **After the build: only the spline's typed arrays, 1.39 MB.**
- In a browser worker (compressed pointers) the builder's live share is about
  0.7× Node's (~15.5 MB).
- The setup floor is OL's transform cache. `src/map/projections/worker-index.js`
  calls `register(proj4)` with proj4's 128 built-in definitions (120 of them UTM
  zones), and OL then caches all 17,424 transform pairs. Deleting the unused
  proj4 defaults before `register` lowers the worker's build peak from 72.7 to
  37.1 MB (target) with identical meshes. This is a recommendation for the
  worker's registry, not done here.

### Tolerance sweep (Triptychial target)

| τ | evaluations | leaves | unresolved | measured | CPU cold / warm (s) | output bytes | builder live peak (MB) | live heap peak (MB) |
|---|---|---|---|---|---|---|---|---|
| .003 | 24,481 | 3,395 | 89 | 153 | 2.08 / 0.91–1.42 | 1,386,076 | 21.9 | 60.3 |
| .01 | 18,053 | 2,282 | 63 | 105 | 0.88 / 0.63–0.71 | 947,805 | 16.4 | 54.8 |
| .03 | 14,111 | 1,634 | 44 | 102 | 0.46 / 0.46–0.63 | 682,812 | 12.5 | 50.9 |
| .1 | 10,581 | 1,095 | 32 | 48 | 0.35 / 0.33–0.41 | 465,821 | 9.2 | 47.6 |

- Warm is three more builds of the same field in the same process.
- The live-heap columns are the prototype's (same meshes), with a forced GC
  every 25 pops. The builder's live peak is about 0.87 KB per evaluation at
  every τ. The 38.4 MB setup is 64 % of the live peak at τ = .003 and 81 % at .1.
- Leaves fall 3.1× from .003 to .1, evaluations only 2.3×: the gradient
  stencils (about 7 samples per vertex) and the $\delta$ floor set an
  evaluation floor at loose τ.

### Continuity

Both leaves' patches at 9 points of every interior leaf edge, skipping points
where `at` is null (method: [`spline/README.md`](../spline/README.md#continuity-verified)).

| field | edges certified / measured / clipped | max gap | max gap, extrapolated points |
|---|---|---|---|
| Triptychial target | 4,589 / 92 / 101 | 7.9e-12 (values ≤ 9.6) | 6.5e-4 (22 points) |
| Triptychial source | 5,064 / 0 / 0 | 3.0e-13 | none |
| Triptychial tear | 399 / 47 / 51 | 2.6e-12 | none |
| EPSG:3031 target | 5,369 / 0 / 145 | 8.7e-15 | 3.4e-6 (46 points) |
| EPSG:3035 target | 672 / 0 / 0 | 2.1e-14 | none |


### Soundness audit

100k random points per field plus structural points (method:
[`spline/README.md`](../spline/README.md#soundness-audit)).

| field | leaves / measured / unresolved | random: over τ / over bound / max err/τ | structural: points / over τ / over bound / max err/τ | check() |
|---|---|---|---|---|
| Triptychial target | 3,395 / 153 / 89 | 0 / 0 / .227 | 157,114 / 0 / 0 / .389 | ok (3,268) |
| Triptychial source | 3,578 / 0 / 135 | 0 / 0 / .246 | 164,588 / 0 / 0 / .667 | ok (3,433) |
| Triptychial tear | 352 / 80 / 0 | 0 / 0 / .36 | 16,656 / 0 / 0 / .41 | ok (347) |
| EPSG:3857 target | 1,465 / 72 / 0 | 0 / 0 / 7.8e-9 | 67,390 / 0 / 0 / 6.8e-9 | ok (1,465) |
| EPSG:3031 target | 1,882 / 0 / 0 | 0 / 0 / .024 | 82,869 / 0 / 0 / .030 | ok (1,815) |
| EPSG:3035 target | 239 / 0 / 0 | 0 / 0 / .011 | 10,994 / 0 / 0 / .012 | ok (239) |

- "lost" points (null where the field is defined): 0 random on every row. The
  structural ones (4,940 target, 6,597 source) all lie in unresolved leaves.
- 3031 and 3035: every point in a certified triangle is within its own bound,
  also without the +δ for `field.at`'s error; the largest error over
  (bound + δ) is .025 (3031) and .017 (3035). Points in no certified triangle:
  6 random and 128 structural on 3031, in the slivers between the pieces and
  the hole's edge.
- 3031 structural "lost" points: 36 (0 random), all within 2.1 km (< minLen,
  2.39 km) inside the 85.05° edge, at or next to corners of `out` leaves (all
  corners but one null, the leaf judged outside the domain polygon): the domain
  clipping's resolution, not K. The measured build had none.
