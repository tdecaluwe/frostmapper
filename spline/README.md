# spline: certified cubic triangular splines

`TriangularSpline` approximates a scalar field $f$ over a rectangle by a
**cubic triangular spline** $s \in S_3(\Delta)$: a triangulation $\Delta$ of
the rectangle and one cubic Bernstein–Bézier patch per triangle. Each
triangle carries a bound on $|s - f|$, and the builder refines until every
bound is at most the tolerance $\tau$:

$$|s(p) - f(p)| \le \tau \quad \text{wherever } s(p) \text{ is defined and certified.}$$

Where the field's 4th derivatives have no proved bound, a triangle is
*measured* instead (checked against fresh samples, not proved); `certified(p)`
tells the two apart.

The module is generic: a field is plain data and callbacks (see **Fields**).
Its first use is the reprojection band planner, on a `DistortionField` through
the adapter `geo/distortion_spline_field.js`; the projection specifics (the K
model per plane, the per-projection results) are in
[`docs/distortion-spline.md`](../docs/distortion-spline.md).

The module is self-contained: plain ES modules, no Node-only imports, nothing
imported from outside `spline/`. It runs on the main thread and in a browser
module worker.

## Usage

```js
import {TriangularSpline} from './spline/index.js'

const s = TriangularSpline.build(field, {tolerance: .003})
s.at([x, y])          // s(p), or null (see "Where s is null")
s.certified([x, y])   // true: a proved patch; false: measured or extrapolated; null: s is null
s.locate(x, y)        // the leaf (triangle id) holding (x, y)
s.stats               // {leaves, entries, unresolved, evaluations, maxDepth, meanDepth, maxBound, measuredLeaves, measuredArea}
s.bytes               // bytes held by its typed arrays

const copy = TriangularSpline.fromData(s.toData())   // the same answers, bit for bit
```

**In a worker.** Build there and send the data. `toData()` is structured-cloneable,
and `transferables()` lists its buffers so they move instead of being copied:

```js
// worker
import {TriangularSpline} from '../spline/index.js'
const data = TriangularSpline.build(field, {tolerance: .003}).toData()
postMessage(data, TriangularSpline.transferables(data))

// main thread
const s = TriangularSpline.fromData(event.data)
```

A spline clipped by a domain of curves or polygons carries its domain polygon
in its data and needs nothing else. One clipped by a predicate
(`domain: {inside}`) does not: `fromData` then needs the predicate again,
`TriangularSpline.fromData(data, {inside})`, and throws without it.

**Options** of `build(field, options)`:

| option | default | meaning |
|---|---|---|
| `tolerance` | `.003` | $\tau$, in the field's units |
| `extent` | `field.extent` | `[x0, y0, x1, y1]`, any rectangle inside the field's plane |
| `certificates` | `false` | keep the builder: `s.certificates` (per leaf: corners, bound, kind) and `s.check()` |
| `maxYields` | `Infinity` | a test hook: the certificate's yields taken per leaf (`1`: the a-priori bound only) |

There are no other options (`maxYields` is for tests). Everything else is derived from the field.

**Fields.** Any object with these members (plain data and callbacks; the
builder reads nothing else):

| member | required | meaning |
|---|---|---|
| `at([x, y])` | yes | the value $\tilde f(p)$, or `null` (a throw counts as `null`) |
| `extent` | no | `[x0, y0, x1, y1]`, the plane; the default build extent and the K cover's root |
| `evalErr` | no | $\delta \ge |\tilde f(p) - f(p)|$; default `1e-12` |
| `K4({phi, a0, a1, b0, b1})` | no | bounds `[K40, K31, K22, K13, K04]` on the absolute 4th partials over the rectangle $[a_0, a_1] \times [b_0, b_1]$ of the frame rotated by `phi`, or `null` |
| `K4Box([x0, y0, x1, y1])` | no | one bound on every 4th partial over an axis box: `[lo, hi]` or `hi`, or `null`/a throw (unknown there). `lo` is a lower end that every box meeting this one exceeds (`0`: none known); it lets the K cover stop early. Queried through the dyadic K cover |
| `K4BoxRefine` | no | `false`: use each box's own `K4Box` only (no dyadic refinement) |
| `isotropic` | no | `true`: `K4Box` bounds every *directional* 4th derivative (harmonic and 1-D fields), so the tighter isotropic Hermite constant applies |
| `K5Box(box)` | no | a bound on every directional 5th derivative; with a harmonic field it enables the hexagonal gradient stencil |
| `domain` | no | where the field is defined, one of the three below |

Without `K4` or `K4Box` every leaf is measured. `domain`:

- `{curves: [c…]}`: closed curves `{at(t) → [x, y], t0, t1, closed: true,
  bend(ta, tb, pa, pb) → bound on |c''| over [ta, tb], breaks?: [t…],
  inside?: +1 | −1}`. Each becomes a polyline within `allow` = minLen/4 of
  the curve (sagitta bend·h²/8). The domain's side is `inside` (+1: left of
  increasing t) or, if absent, probed with `at` across the curve (or, for a
  curve wholly outside the extent, from any defined sample). A curve without a
  bend bound, or one whose side cannot be found, gives no domain: the builder
  then clips at null samples only.
- `{polygons: [{pts: [[x, y]…], interior}], band?}`: the polygons directly
  (`interior`: the domain is the polygon's inside), `band` their distance bound
  to the true boundary (default 0).
- `{inside(p) → boolean}`: a predicate. The builder samples `at` past it (`at`
  must be defined there, e.g. an unclipped extension) and `at`/`certified`
  return null where it is false. Not part of the data.

`build` checks no field type: any object of this shape works, e.g. the
synthetic fields of `tests/spline/fields.mjs`, or
`distortionSplineField(field)` for a `DistortionField`.

**Certificates.** With `certificates: true` the spline keeps the builder alive
(memory: the released build, about 14 MB on Triptychial target in Node, against 1.4 MB for the spline alone) and adds
`s.certificates` and `s.check()`. `check()` re-derives every leaf's bound from
the build's own data (no new sample, no K query) and returns
`{ok, failures, checked, byKind, ms}`. The mesh is the same with or without
the option. Without it, nothing refers back to the builder: the spline is a
handful of typed arrays.

### Where s is null

`at(p)` is `null`:

- outside the extent;
- in an **unresolved** leaf: one that the builder could not certify at the
  resolution floor (the extent's larger side / 4096), or that is noise-limited;
- outside the field's **domain**: by the domain polygon (`curves`, `polygons`), or
  where `inside(p)` is false;
- in a leaf with no sampled corner, outside the domain polygon but within its
  band, that refinement cannot split (the resolution floor): the domain's part
  in it, if any, is a sliver within the band (≤ minLen/4), the sliver a clipped
  leaf's pieces leave out at their cut too. Such a leaf is `out`, not unresolved;
- in the **band about a jump**: half a resolution unit around the cut through a
  leaf where the field jumps.

## How it works

### Pipeline

1. **Hooks** (`triangular_spline.js`): the field's members as builder hooks;
   `K4Box` wrapped in a `KCover`; the domain polygon (`Domain.fromCurves`, or
   the given polygons).
2. **Noise** (`noise.js`): the field's noise is estimated before any other
   sample. 4 locations of 16 collinear points at a step of $2^{-30}$ of the
   extent give residuals after a quadratic fit. $\delta$ is floored at $2\sigma$,
   where $\sigma$ is the 95 % upper confidence bound.
3. **Start grid**: $3 \times 3$ cells of two triangles each (the fewest with 4
   nodes per axis, so that cubics are unisolvent).
4. **Refinement loop** (`builder.js`): a max-heap of failing leaves by bound.
   The worst leaf gets a new vertex at its circumcentre in the local metric $M$.
   $M$ comes from K in the data's gradient frame, so that one metric step has
   about the same order-4 remainder in every direction. The vertex is inserted
   by Bowyer–Watson in $M$'s coordinates. A point outside the leaf moves toward
   the metric incentre, at dyadic steps $\lambda$ on $I \to q$. Every point
   keeps at least `minLen/2` from every vertex (`minLen` = larger side / 4096),
   so refinement terminates. A leaf that cannot be split further is unresolved.
5. **Per leaf**:
   - data: the corner samples, a gradient per corner (own finite-difference
     stencil, or a cubic-exact fit to nearby samples), the centroid value;
   - certificate: the split certificate, below;
   - where K is unknown: the measured rule;
   - where the domain boundary crosses the leaf: pieces (clipped triangles, each
     certified on its own);
   - jumps: `jump.js`.
6. **Final pass**: every leaf is re-certified with fresh functionals. Bounds
   taken with a provisional (deferred) centre are confirmed here. Leaves whose
   bound changed go back into the loop.
7. **Output**: `splineData()` writes the leaves and the DAG over the vertices they
   use (renumbered in creation order) and the patches' controls into typed
   arrays. The builder, its caches and the K cover are dropped (unless
   `certificates`).

### Data layout (`toData()`, version 2)

The mesh is shared-vertex: each vertex's coordinates are stored once, and
leaves, pieces and DAG cells refer to vertices by index. Index arrays are
stored in the narrowest unsigned type that holds them (Uint8, Uint16 or
Uint32). `fromData` refuses any other version; rebuild the spline.

| key | type | per | content |
|---|---|---|---|
| `version`, `extent`, `tolerance`, `n0`, `stats` | | | |
| `vxy` | Float64 ×2 | vertex | coordinates (only the vertices the leaves and the DAG use) |
| `lv` | uint ×3 | leaf | corner vertices, counter-clockwise |
| `nb` | Int32 ×3 | leaf | leaf across edge e (corners e, e+1), −1 on the hull; omitted when that is always the other leaf sharing the edge (so in every case measured) |
| `id` | uint | leaf | the leaf's triangle id |
| `np` | uint | leaf | piece count (0: unclipped, one entry) |
| `pv` | uint ×3 | piece | corner vertices of the pieces of clipped leaves, in leaf order |
| `seed` | uint | $G^2$ bucket | the walk's start leaf, $G = \lceil\sqrt{\text{leaves}}\rceil$ |
| `ek` | Uint8 | entry | bit 0: has controls; bit 1: measured, not certified; bit 2: all 10 controls in `cv` |
| `vf` | Float64 | vertex | the corner control at that vertex (NaN: none) |
| `cv` | Float64 | entry | the controls: 7 (no corners; those are `vf`) or 10 (bit 2), order 300 210 201 120 111 102 030 021 012 003 |
| `dv`, `ks`, `kl`, `roots` | uint | DAG cell | the insertion DAG: corner vertices, children (start, list), root cells; the fallback for `locate` |
| `band` | typed arrays | jump leaf | the null bands about jumps |
| `clip` | object | | `{kind: 'domain', domain}` (polygons as Float64Array), `{kind: 'inside'}` or `null` |

An *entry* is a leaf, or one piece of a clipped leaf. A corner control equals
the field value at that vertex, so it is the same bits in every entry around the
vertex. It is stored once in `vf`, and an entry where that fails keeps all 10. `fromData` rebuilds the controls (`ct`, Float64 ×10 per entry),
the barycentric maps (`aff`, Float64 ×6 per entry, the builder's expressions)
and each leaf's first entry (`lf`). These are the run-time arrays (`s.bytes`).
For the tests (golden hashes over `s.tv`), `s.tv` (corners, 6 per leaf), `s.leaf`
and `s.npc` (by triangle id) and `s.nok` (per entry) are built on first read.

`locate` walks straight across leaf edges from the seed of the point's bucket.
Where the walk is blocked (at the hull, or the came-from edge of a sliver), it
descends the DAG from the root cell instead (`locate.js`). That fallback gives
the exact v1 answer on shared edges, where neighbouring patches can differ in
the last bit. `at` then evaluates the entry's patch in Bernstein form, in
barycentrics.

### Leaves and entries

A renderer that walks the mesh (the band masks, `src/map/reprojection/band-mask.js`;
the debug overlay) reads it through these, so the vertex layout stays private:

```js
s.leafCount                 // leaf indices 0 … leafCount − 1 (the order of s.id)
s.leafCorners(i, out?, o?)  // its corners [x0, y0, x1, y1, x2, y2], counter-clockwise, into out (a new Float64Array(6))
s.leafEntries(i)            // {first, pieces}: entries first … first + max(1, pieces) − 1; first −1: no patch
s.entryMeasured(e)          // entry e's patch is measured, not certified
```

Entry `e`'s patch is `s.ct[10e … 10e + 10)` (Bernstein order 300 210 201 120 111
102 030 021 012 003) in the barycentrics $(l_0, l_1, l_2)$ with
$l_1 = $ `aff[6e] + aff[6e+1]·x + aff[6e+2]·y`, $l_2 = $ `aff[6e+3] + aff[6e+4]·x + aff[6e+5]·y`,
$l_0 = 1 - l_1 - l_2$. A caller that must reproduce `at()` bit for bit reads these two
arrays directly, with `at()`'s expressions.

### Continuity (verified)

**The spline is C⁰ across every edge between two leaves where it is defined.**
It is not C¹. An edge's cubic is fixed by its two end values and end gradients,
the controls $b_{300}, b_{210}, b_{120}, b_{030}$ on that edge. Both leaves read
the same per-vertex value and gradient, and the triangulation is conforming
(Delaunay insertion leaves no hanging vertex), so both leaves have the same edge
cubic. The cross-edge derivative depends on each side's $b_{111}$ and differs
(noise .1: the jump of the normal derivative at edge midpoints, times the edge
length, reaches .055 for values of order 1).

Measured by an audit run during the port (the test `spline_soundness_node.mjs` repeats it at 5
points per edge): both leaves' patches at 9 points of every
interior leaf edge, skipping points where `at` is null. The largest gap is in
units of the field.

| field | edges certified / measured / clipped | max gap | max gap, extrapolated points |
|---|---|---|---|
| jump (synthetic) | 232 / 95 / 161 | 4.3e-14 | none |
| noise .1 (synthetic) | 555 / 0 / 0 | 1.7e-15 | none |

On DistortionFields (Triptychial target, source and tear, EPSG:3031, 3035;
[`docs/distortion-spline.md`](../docs/distortion-spline.md)) the largest gap is
7.9e-12 for values ≤ 9.6. `spline_soundness_node.mjs` asserts gaps ≤ 1e-12
relative on steep, noise, jump and the three disc domains.

The gaps are rounding: at most ~1e-12 relative to the values.

**Clipped and torn regions.**

- A leaf that the domain boundary crosses is replaced by its *pieces*: triangles
  between its sampled corners and cut points on its edges. A cut point on an
  edge is shared by both leaves on that edge, so pieces stay C⁰ across leaf
  edges (max gap 1.2e-13 on the Triptychial target field).
- Between the pieces and the boundary there is a *sliver* inside the leaf. There,
  `at` extrapolates the nearest piece (the one with the largest least
  barycentric) and `certified` returns false. Only there are the two sides of a
  leaf edge two different patches, and the gap is at most 6.5e-4 (< τ) on
  the Triptychial target field.
- Beyond the domain `at` is null, whatever the extrapolation would give. The
  domain polygon follows the boundary curve within `allow` = minLen/4. A point
  within that band can get a value where the field has none: 4 in 100k random
  points on the Triptychial target field, all within ~1.25·allow of a defined
  point, all uncertified.
- **Tears** (thin blobs inside the extent where the field is undefined) are
  domain boundary like any other: pieces on each side, null between.
- **Jumps** (a field discontinuous across a curve): no K bounds a field across a
  jump, so jump leaves are cut along the jump into pieces on each side. Each side
  has its own cut vertices and one-sided gradients. Across the cut, the spline
  jumps with the field, and `at` is null in a band of half a resolution unit about
  it. Across the leaf edges each side stays C⁰.

### Soundness audit

The audit uses 100k random points per field, plus structural points: every leaf
corner, 7 points on and 7 points just inside each leaf edge, the centroid, and 16
random points in each clipped leaf. It compares `at` with `field.at`. "Over
bound" compares each certified point's error with its leaf's own certified bound.

| field | leaves / measured / unresolved | random: over τ / over bound / max err/τ | structural: points / over τ / over bound / max err/τ | check() |
|---|---|---|---|---|
| jump | 333 / 310 / 0 | 0 / 0 / .16 | 16,614 / 0 / 0 / .165 | ok (333) |
| noise .1 | 387 / 0 / 0 | 0 / 0 / .242 | 17,802 / 0 / 0 / .27 | ok (387) |

- On jump, 28 of 100k random points are null where the field is defined, all in
  the bands about the jump.
- The DistortionField rows (Triptychial, EPSG:3857, 3031, 3035) are in
  [`docs/distortion-spline.md`](../docs/distortion-spline.md): 0 over τ and 0
  over bound on each.

## Performance and memory

Node 22, one core of a 4-core machine. "CPU" is process CPU (all threads,
including JIT and GC); "main" is main-thread CPU. MB = 10⁶ bytes.

### Synthetic fields (τ = .003, unit square, `tests/spline/fields.mjs` and the prototype's audit fields)

| field | leaves | evaluations | unresolved | measured | CPU cold (s) | output bytes |
|---|---|---|---|---|---|---|
| bumps | 1,989 | 9,088 | 0 | 0 | 0.40 | 759,473 |
| bumps, sub-extent .42, .11, .62, .31 | 602 | 2,846 | 1 | 0 | 0.29 | 227,110 |
| steep | 247 | 1,620 | 0 | 0 | 0.12 | 97,135 |
| steepdiag | 150 | 1,173 | 0 | 0 | 0.06 | 57,554 |
| spikeOff7 | 280 | 1,373 | 0 | 0 | 0.11 | 103,736 |
| noise .01 | 84 | 807 | 0 | 0 | 0.04 | 28,328 |
| noise .1 | 387 | 2,507 | 0 | 0 | 0.12 | 138,227 |
| noise .3 / noise 1 | 18 | 272 / 80 | 18 (noise-limited) | 0 | < 0.01 | 4,762 |
| jump | 333 | 10,211 | 0 | 310 | 0.39 | 192,391 |

- noise .3 and 1: the noise floor $(1 + \Lambda)\delta \ge \tau$ holds on the
  start grid, so every leaf is unresolved (null), as it should be.
- Evaluations include about 7 samples per vertex for the gradient stencils.
  The evaluation error $\delta$ sets a floor on the leaf count whatever the
  field: a constant-0 field with `K4` = 0 and `evalErr: 5e-6` gives 1,860
  leaves on the unit square at τ = .003; with `1e-12`, 18.
- After the build only the spline's typed arrays stay alive (`s.bytes`).
- The builder keeps one shared-vertex form throughout: per vertex, typed arrays
  (x, y, value; grown by doubling) and the list of its triangles (adjacency); per
  triangle its corner vertices, status and bound. Corner coordinates, affine maps,
  controls, K bounds over a triangle and part sups are computed when needed, not
  stored. The K cover keeps its boxes and quadtree cells in typed arrays. Live
  peak on the Triptychial field, τ = .003: target 10.5 MB (24,481 evaluations),
  source 9.4 MB (18,764), the tear sub-extent 3.1 MB (3,795), i.e. 0.43–0.82 KB
  per evaluation.

DistortionField builds (every app target projection, warm CPU against the
prototype, browser worker, memory, the tolerance sweep):
[`docs/distortion-spline.md`](../docs/distortion-spline.md).

## Files

| file | content |
|---|---|
| `index.js` | the public export |
| `triangular_spline.js` | `TriangularSpline`: build, evaluation, data |
| `builder.js` | the refinement, the certificates, `splineData()`, `check()` |
| `certificate.js` | Hermite part (closed form, table, envelope, 16-part scan), fit part, part sups |
| `hermite_envelope.js`, `herm_table.js` | the envelope rows and the max-K table |
| `bezier.js` | Bernstein–Bézier controls as linear functionals, cubic-exact fits |
| `records.js` | builder records (`Tri`, `Done`, `Grad`) and the sample table |
| `locate.js` | the DAG descent, `locate`'s fallback |
| `noise.js`, `jump.js` | the noise estimate and floor; jump detection, cuts and bands |
| `domain.js` | the domain polygon from boundary curves or given polygons |
| `k_cover.js` | the dyadic K cover over a field's `K4Box` |

Tests (`tests/spline/`, synthetic fields in `fields.mjs`; plain Node, no loader needed):

- `spline_golden_node.mjs`: bit-identical meshes (corner hash, evaluations, leaves) on a steep front, a noisy field, a
  jump, and a disc domain given as curves, as a polygon and as a predicate;
- `spline_data_node.mjs`: `toData` / `fromData` through `structuredClone` and a transferring `MessagePort`; splines
  clipped by curves and polygons (domain in the data) and by a predicate (`fromData(data, {inside})`);
- `spline_certificates_node.mjs`: `certificates` and `check()`, the same mesh as without the option;
- `spline_soundness_node.mjs`: $|s - f| \le \tau$ at random and structural points, nulls only where expected, values
  outside a domain only within its polyline band, C⁰ across leaf edges.

The DistortionField adapter is tested in `tests/geo/distortion_spline_field_node.mjs` (Triptychial tear golden mesh and
`check()`, source-coordinate predicate clipping, EPSG:3031 and 3035), which needs the OpenLayers loader:

```
FROST_TEST_NODE_MODULES=tests/node-deps/node_modules \
  node --experimental-loader ./tests/node-real-ol-loader.mjs tests/geo/distortion_spline_field_node.mjs
```

## Mathematical results

Notation: $\Delta$ the triangulation; $T$ a leaf with corners $P_1, P_2, P_3$,
longest edge $L$, centroid $c$; $\tau$ the tolerance; $\delta$ the evaluation
error, $|\tilde f(p) - f(p)| \le \delta$; $K$ a bound on the 4th partials over a
box $\supseteq T$.

### (a) Results used

**Patch.** On each leaf, $s|_T = \Pi_T(\tilde f)$ is the cubic Bernstein–Bézier
interpolant of the corner values, the corner gradients and the centroid value.
Its 10 controls are linear in these 10 data. Edge controls are
$b_{i,i,j} = \tilde f_i + \tfrac13 g_i \cdot (P_j - P_i)$, and
$b_{111} = \tfrac{27}{6} \tilde f_c - \tfrac76\sum_i \tilde f_i - \tfrac16\sum_{i\ne j} g_i\cdot(P_j - P_i)$
(`certificate.js`). $\Pi_T$ reproduces cubics.

**Error decomposition (the split certificate).** Let $s_H = \Pi_T(f)$ be the
patch built from *exact* data. Then

$$s - f = \underbrace{(s_H - f)}_{\text{Hermite part } H} + \underbrace{\sum_{v} \varphi_{\nabla v}\cdot(g_v - \nabla f(v)) + \varphi_c\,(\tilde f_c - f_c) + \sum_v \varphi_v\,(\tilde f_v - f_v)}_{\text{fit part } F},$$

where $\varphi$ are the patch's cardinal functions. The bound is
$\sup_T |s - f| \le H + F + \text{rounding}$. Both suprema are taken over 16
sub-triangles (two uniform 4-splits). On each part, $|\varphi|$ is at most the
largest absolute restricted Bernstein control (convex hull property). The
Taylor remainders are convex in $p$, so their maximum over a part is at its
corners.

**Hermite remainder bounds.** Since $\Pi_T$ reproduces cubics,
$s_H(p) - f(p) = \Pi_T[R_p](p)$ with $R_p$ the order-4 Taylor remainder at $p$:

$$|R_p(z)| \le \frac{1}{24}\sum_{a+b=4}\binom{4}{a} K_{ab}\,|z_u - p_u|^a |z_v - p_v|^b$$

in any frame $(u, v)$, and likewise for the gradient remainders at order 3. The
builder takes the least of three bounds:

1. *Closed form*, in the longest-edge frame (edge $W$ along $u$, apex at
   $(uW, H)$, $m = \max(u, 1-u)$):
   $$|f - \Pi f| \le \frac{1.05}{384}\Big[K_{40}W^4 + 4\cdot 1.03\, g(m) K_{31} W^3 H + 6 K_{22} m^2 W^2 H^2 + 4 K_{13} m W H^3 + K_{04} H^4\Big],$$
   with $g(m) = \max(m^3, .185 + .2(m - \tfrac12))$. Each term is at least the
   per-partial Sard-kernel norm (minimum ratio ≥ .9998, covered by the margin
   1.05).
2. *Max-K table*: $C_H(A, B)\cdot 1.05 \cdot \max_j K_j \cdot L^4$. $C_H$ is
   tabulated in 1° bins of the angles $A \le B$ at the longest edge's ends, each
   bin the maximum over its 0.5° lattice. It equals $1/384$ for every shape
   with $A < 45°$, and at most $1.065/384$ above (`hermIso`).
3. *Envelope*: rows $C_i$ (offline LP duals of Taylor jets with an exact rational
   residual correction) bound the error over reference triangles with apex
   $v \in \{0, \tfrac18, \tfrac14, \tfrac38, \tfrac12\}$ by $C_i\cdot b'$. Here
   $b'_k = \sum_{j\le k}\binom kj |u - v|^{k-j} b_j$ and
   $b_k = K_k W^{4-k} H^k$. The coefficients are rounded upward, with a
   $1 + 2^{-40}$ factor for the evaluation.

Where K is isotropic (harmonic fields, 1-D fields: K bounds *every* directional
4th derivative), $H \le C_{\text{iso}}\cdot 1.05\cdot K L^4$ with
$C_{\text{iso}} = $ `hermIso`. Elsewhere $H$ = `hermFrame` = the minimum of 1–3.

**$K L^4$ scaling.** $H \propto K L^4$, so a split that halves $L$ divides the
Hermite part by about 16, and a bisection ($L/\sqrt2$) by about 4. Children land
at $q = \text{bound}/\tau \approx \rho/4$ of a marginal parent ($\rho$ = the
parent's $q$). This quantisation is why leaves end on average well below τ
(mean $q$ .34 on bumps).

**4th-derivative bounds.** The module takes K from the field (`K4`, `K4Box`)
and relies only on its soundness: every returned value bounds the partials over
the whole box. For DistortionFields the bounds are proved by
`geo/distortion_bounds.js` (outward-rounded interval arithmetic, a disc Taylor
model for the harmonic theta model, the closed form for Mercator against
Peirce); its mathematics is in
[`docs/distortion-spline.md`](../docs/distortion-spline.md#4th-derivative-bounds).

**Dyadic K cover** (`k_cover.js`). A query $(box, need)$ first takes the box's
own enclosure (`K4Box`). Above $need$, it covers the box by aligned dyadic cells (shared
by all queries) and refines best-first (largest enclosure first). The result is
$K = \min(\text{own}, \max_{\text{cover}})$, sound because the cover holds the
box. Stops:

- *pass*: top $\le need$;
- *fail*: the top cell's lower end exceeds $need$, or the cells reach `minLen`;
- *null near the domain*: cells with no enclosure are split adaptively;
- *EV budget*: at each doubling of new cells, continue iff
  $P(\text{pass}\mid k)\cdot R > E[\text{further cells}\mid 2^k]$, with
  $k = \lceil\log_2(top/need)\rceil$, $P = (\text{passes}+1)/(\text{reached}+2)$,
  $E$ the mean over earlier queries, and **$R = 19$** (CPU per vertex ÷ CPU per
  cell, a fixed performance figure, so that the spline is a function of its
  inputs).

$need = (\tau - F)(1 - 2^{-10})/(C\cdot 1.05\cdot L^4)$ is only a hint: any
returned K is sound.

**Gradient-error bounds.** Per vertex and axis there is an own stencil at a
power-of-two step $s$ that minimises truncation plus noise, with K over a square
holding the stencil:

| stencil | error bound |
|---|---|
| central, Richardson ($\pm s, \pm 2s$) | $K s^3/6 + 1.5\,\delta/s$, $s = 2^{\lfloor\log_2 (3\delta/K)^{1/4}\rfloor}$ |
| g6 (weights $(-\tfrac13, -\tfrac12, 1, -\tfrac16)/s$ at $-s, 0, s, 2s$; the default) | $K s^3/6 + 2\,\delta/s$; upgraded to the central stencil where a failing certificate would pass with it |
| one-sided cubic-exact ($0..3s$) | $2.25\,K s^3 + \tfrac{20}{3}\delta/s$ |
| hexagonal (harmonic fields, $K_5$) | $E_x = \tfrac43(K_5 s^4/120 + \delta/s)$, $E_y = \tfrac{2}{\sqrt3}(\ldots)$: the $s^2$ term cancels because $\sum_k e^{3i\theta_k} = 0$ |

Each bound adds rounding ($16\cdot 2^{-53}|f|\sum|w|$). A corner with no sample
(outside the domain) gets a cubic-exact least-$\rho$ fit to its ring's samples,
with the remainder of every node charged in K's frame.

**The certificate as a generator.** A leaf's certificate (`certify(t)`) yields
bound records, each sound; the builder keeps the least and stops at the first
within $\tau$, or when no further yield is offered. Yield 0 is the a-priori
bound above (split certificate, delta certificate, pieces, measured rule),
unchanged. A finite failing split bound offers yield 1 when K is not isotropic
(and the leaf is not next to a jump): the split certificate with the Hermite part
$C_H(A)\cdot 1.05\cdot K_{dir} L^4$ where that is less than yield 0's. $K_{dir}$
bounds every directional 4th derivative from the axis partials $K_j$ over the
leaf's box: $D_e^4 f = \sum_j \binom4j e_x^{4-j} e_y^j\,\partial_j f$, so
$$K_{dir} \le \min\Big(\sum_j \tbinom4j K_j\, m_j,\; 4\max_j K_j\Big),\quad m_j = \max_\theta |\cos\theta|^{4-j}|\sin\theta|^j = \big(\tfrac{4-j}4\big)^{\frac{4-j}2}\big(\tfrac j4\big)^{\frac j2}$$
($(|\cos| + |\sin|)^4 \le 4$). Yield 1 takes no sample. On the 2-D latitude planes
(per-axis K: yield 0 falls back to the frames' Taylor scan) it halves the leaves:
EPSG:3031 3,692 → 1,882, 3035 461 → 239; isotropic-K fields (Triptychial,
3857) never reach it and are unchanged. A pass at yield 1 does not set the leaf's
delta-certificate record, and `check()` replays each record to the yield the
build stopped at, so it reads the same state. Next to a jump only yield 0 is
taken: the jump module's state can change between the build and `check()`.
(`maxYields: 1`, a test hook, gives the build without yield 1, bit for bit.)

**Deferred / provisional certification.** During the loop a leaf's centre value
may be *deferred*. Its bound uses the centre's predicted error, and the leaf is
accepted *provisionally*. The final pass samples the centre, re-certifies the
leaf with fresh functionals and confirms it, or puts it back in the loop. Output
bounds are all confirmed ones.

**Edge selection.** Frame-K fields order edges by their measure in the local
metric (the remainder a step along the edge carries). Scalar-K fields use
Euclidean length. The refine goal is the metric circumcentre, else a midpoint.

**Measured rule (no K).** The patch is checked at the degree-4 lattice (the
vertices of two uniform refinement steps) against fresh samples, with margin
τ/2. It must also agree with its parent generation's patch (convergence). These
leaves are `nok`: `certified()` is false.

**Noise.** The global $\sigma$ is a 95 % upper confidence bound from quadratic
residuals at step $2^{-30}$; $\delta \ge 2\sigma$. Locally, a K-known central
stencil's 4th difference exceeding $K s^4 + 16\delta$ raises that vertex's
$\delta_v = 2(|D_4| - K s^4)/\sqrt{70}$. A leaf is noise-limited (unresolved,
not split) when $(1 + \Lambda)\delta \ge \tau$, $\Lambda$ the patch's Lebesgue
constant on its value samples.

### (b) Results tried and dropped

| idea | result | why dropped |
|---|---|---|
| **A-priori K planner**: size field $h_Q$ from $C K_Q h^4 + D(h) = \tau$ on a quadtree, Delaunay points, then certify | no row lowers total CPU beyond noise; trip −7.6 % / −4.9 % evals (11–22 ms) against 0.15–0.3 s of planning; synthetic rows +29 % to ×200 | the certificate is $\propto L^4$, so a planned point set's size/shape spread gives a $q$ spread (p10–p90 ×2–5) as wide as refinement's $\rho/4$; the bound is ≥ 93 % a priori, so nothing is learnt from a coarse run |
| **Frame scans** (Hermite part in several frames per triangle, gated by $\min_j K_j(\varphi)\cdot$`hermIsoUnit` $<$ H) | −0.6 to −13 % leaves on bumps, steep, steepdiag, spikeOff7; never helps on noise or jump | +17 % to +57 % build CPU on those rows: the frame-K queries themselves cost, and the hook gives upper bounds only, so no sound gate skips them. Kept only as the fallback when $H = \infty$ |
| **h12 vertex gradients** (12 samples, $O(s^4)$) | bumps 5,093 evals vs 9,088 (kd 8,516); bumps-sub 1,655 | +8 to +35 % CPU; pays only where an evaluation costs more than ~30 µs |
| **Taylor-model Hermite part** (`herm=tm`: $a_4, a_5$ from one point jet, $K_6$ by the disc model) | $K_6$ tight (×1.07–1.2), wins 7–14× more often than with interval cells; saves 0.6–4 % evals (1–12 ms) | its own CPU is 50–200 ms per trip row: total CPU rises on every row |
| **K cache eviction during the build** (`kevict=dead`) | ≤ 1 MB of peak | changes meshes (target 3,395 → 3,392 leaves); later triangles re-query the very same boxes |
| **kd-mesh** (`core/kd_mesh.js`, since deleted: quads fanned from their centres, the repo's old certified builder) | trip target 77,720 evals / 7.0 s (min CPU) vs this builder's 36,577 / 2.9 s at the time (now 24,481 / 1.8 s); steep 339,546 vs 1,620; kd certified only part of the area by bound (bumps 38 %) and had 51 / 8 points over τ on spikeOff7 / jump | the metric-Delaunay mesh needs fewer evaluations on every trip row and certifies the whole area |
| **$\tau^{-1/2}$ leaf count** (if every leaf sat at τ: leaves ∝ $\sum\sqrt{q_i}$ per area) | bumps would need ≈ 1,090 leaves instead of 1,978 | unreachable by refinement (children end at $q \lesssim \rho/4$), and τ sweeps show an eval floor: 3.1× fewer leaves from τ = .003 to .1 cost only 2.3× fewer evals, the gradient stencils and the $\delta$ floor setting the rest |
| **Residual tiers** (shape-dependent residual certificate, user's proof): as yields 2–7 after the isotropic one. $E \le \min(U,\, B + \rho(q)\,U)$, $q$ = (longest median / $W$)⁴, $W$ the longest edge, the frame from the triangle; tiers 3 (edge midpoints), 6 (+ median $1-d$), 9 (+ outer child centroids at 1/3), 12 (+ edge $\tfrac12 - d$), 15 (+ median $1 - 2d$), 18 (+ edge $\tfrac12 + d$), $d \in \{1/128 \ldots 1/8\}$, the uploaded $\rho$ table and recovery weights (exact on cubics); $B$ from the Bernstein coefficients of the reconstructed child cubics, $\delta$ per sample and the vertex-gradient errors charged; samples that become vertices reused | sound: 11,682 yield bounds against a dense sup of $\lvert f - s_T\rvert$ (quartics, exponential ridges, steep, bumps) 0 over, closest 0.94; `check()` and the audit clean. Taken freely: leaves −37 to −75 % (trip target 3,395 → 2,121, bumps 1,989 → 999, 3031 → 896) but evals +20 to +40 % and CPU +33 to +100 % on trip, 3857 and the synthetic rows | they never pay their samples: under a cost rule from the build's own counts (evaluations per vertex × inserts saved, pass rates learned per tier) they are almost never taken, and their setups alone cost trip ≈ 20 % CPU. The isotropic yield gives the 3031 / 3035 gain without a sample. Kept as `docs/residual-tiers.patch` |
| look-ahead certificate; vertex removal (coarsening) after the build; other insertion points (centroid, longest-edge midpoint, points nearer the incentre) | look-ahead: leaves .39–.84× but evals 1.04–2.6×; coarsening: −2.5 % leaves at +25 % CPU; no insertion point helps | children are subsets of the parent, so they land at $q \approx \rho/4$ whatever the point |

### The C⁰ statement

**Proposition.** Let $T, T'$ be leaves sharing the edge $e = [P_i, P_j]$. If both
patches are built from the same vertex data $(\tilde f_i, g_i), (\tilde f_j, g_j)$,
then $s|_T = s|_{T'}$ on $e$.

*Proof.* Restricted to $e$, a cubic Bernstein–Bézier patch is the univariate
cubic with controls $b_{300}, b_{210}, b_{120}, b_{030}$ (indices on $e$). These
are $\tilde f_i$, $\tilde f_i + \tfrac13 g_i\cdot(P_j - P_i)$,
$\tilde f_j + \tfrac13 g_j\cdot(P_i - P_j)$, $\tilde f_j$, and do not depend on
the third corner or the centroid. $\square$

The builder keeps one value and one gradient per vertex, the gradient cache shared
by every incident leaf, and the Delaunay triangulation is conforming, so the
hypothesis holds on every leaf edge. The same holds for pieces, whose cut points
are vertices shared across the edge. Measured gaps (table above) are ≤ 1e-12
relative, rounding. The exceptions are exactly where `certified()` is false
because the point is extrapolated (a sliver beyond a clipped leaf's pieces), and
the cut through a jump leaf, where the field itself is discontinuous and `at` is
null in the band.
