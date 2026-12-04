# Architecture

The new file tree is built at the top level (`core/`, `geo/`, `cache/`, …) alongside `src/`, which keeps running the
app unchanged until each part has been ported and verified. Each ported class is
checked against the module it replaces until that module is removed; tests of the
new tree are under `tests/core/` and `tests/geo/`.

## Packages

```
core   ←   geo   ←   cache   ←   data   ←   map  (ol, proj4)
                                   ↖
                                     view (lit)
app  →  map + view
```

| Package | May import | Owns |
|---|---|---|
| `core` | nothing outside `core` | Projection maths, data structures, algorithms. Runs unchanged in Node, workers and tests. No `ol`, `proj4`, `lit`, DOM, storage or network. |
| `geo` | `core` | Projections, distortion, contour atlases: the geographic domain on top of core. Still no `ol`, `proj4` or `lit`; projections and transforms are passed in. |
| `cache` | `core`, `geo` | Every browser storage API: IndexedDB, Cache Storage, localStorage, memory stores, derived tiles. |
| `data` | `core`, `cache` | Our sources, the network, the worker pool and jobs, GPU compute. |
| `map` | everything below, `ol`, `proj4` | OpenLayers layers, sources, tiles, interactions. Never imports `view`. |
| `view` | `core`, `cache`, `data`, `lit` | Lit components. Reaches the map only through objects `app` passes in. |
| `app` | everything | The composition root and the features that combine map and view. |

Packages are flat: no subfolders. A package that grows too large is split into
another package. Imports are relative paths, never import-map aliases: module workers and Node have
no import map.



## Conventions

- **One class per file.** The file is named after the class in snake_case
  (`BezierPath` → `bezier_path.js`) and exports it by name.
- **No stray helper functions.** A helper belongs to the class that owns its concern,
  as a static method if it needs no instance. Module-level functions that are not
  exported (private helpers) are fine.
- **Constants are statics** of the class they belong to (`DistortionField.GROUND`).
- **No module-level mutable state.** State lives on an instance, owned by whoever
  creates it.
- **No side effects on import.** Patches and registrations are explicit calls
  (`StepPreload.install()`).
- **Background work goes through an executor.** A class describes work as a task
  naming one of its static work methods (`{module: import.meta.url, name, method,
  payload}`) and hands it to the executor it was given. `core/inline_executor.js`
  runs tasks in-process and documents the interface; the temporary
  `src/workers/pool_executor.js` runs them on the current worker pool.
- **Dependencies are passed in.** In `core`, a projection is any object with
  `getExtent()`, `canWrapX()` and `getCode()` (an OpenLayers `Projection` qualifies),
  and transforms come from a `transforms(from, to)` function (OpenLayers'
  `getTransform` qualifies).

Exceptions:

- **Mixins.** `export const ZoomBandSource = Base => class extends Base {…}` counts
  as the file's class. One mixin per file, named after it.
- **Errors.** Each package keeps its error classes together in one `errors.js`.
- **Abstract classes** are named `Abstract…` (`AbstractField`) and refuse to be
  constructed themselves.
- **Plain data tables** used by several classes (palettes, band lists) may be frozen
  exports.
- **Private classes.** A file may hold classes it does not export, used only by its
  class: `geo/contour_atlas.js` exports `ContourAtlas`; its builder
  (`FieldContourBuilder`) is private, and its work methods are reached through
  `ContourAtlas.build` and `ContourAtlas.extractLevels`.
- **Data structures know nothing of what they hold.** `core` structures take
  callbacks or values, never a field, sampler or projection.

## Temporary bridges

Nothing in the new tree imports `src/`. While the port is in progress:

- `src/workers/pool_executor.js` and `pool_executor_job.js` adapt the executor
  interface to the current worker pool; the job module still exports the pool's
  `run(payload, ctx)` entry point.

## Core (`core/`)

| Class | Role |
|---|---|
| `QuadtreeMesh` | A conforming quadtree over an integer grid: splits, per-node value intervals, seed points, neighbour-aware edges, triangle fans. No field: the owner decides splits and supplies values. |
| `PolylineGraph` | A graph of degree ≤ 2 whose vertices are deduplicated by a key pair, walked into polylines (open paths and cycles). |
| `PriorityQueue` | A binary heap with a comparator; `PriorityQueue.numeric(priority)`. |
| `BezierPath` | A continuous chain of cubic Bézier curves, its points flat and shared at the joins (3n + 1 points); one cubic is a path of length 1. Closed when its last point is its first. |
| `Serializable` | Mixin: tagged plain data (`toData`, `fromData`, `TYPE`, `VERSION`, `READS`). |
| `AbstractField` | The base of scalar fields over a plane (`at`, `extent`, `periodicX`, `visibility`); its `toData()` names the derived class's module, so `AbstractField.revive(data, context)` rebuilds any field on another worker. |
| `KdMesh` | A conforming kd tree over an integer grid (children encoded `first << 2 \| split`; only splits in both axes so far, 4 children in quadtree order): refinement, leaf lookup, neighbour-aware sides. No field. `QuadtreeMesh` stays the atlas's mesh. |
| `BezierTriangle` | A cubic Bézier triangle from Hermite vertex data: controls, centre through an interior value, evaluation, barycentric coordinates. |
| `ResolutionMetric` | Resolution metrics (how long a plane step is, per point and value): the plain constant one, and `pointMap` (JᵀJ of a point map by finite differences). |
| `FieldSampler` | A black-box field on an integer grid: counted evaluations, their cache, 4th-order stencil gradients, vertex data, the field's noise; its local roughness (σ from the stencils' disagreement, probed by third differences, recorded by noise-limited cells) and the gradients' noise gains. |
| `FloatTable` | A hash table from keys of one or two doubles to a double, in typed arrays (no objects per entry; segments that grow on their own by a quarter, so about 20 bytes per entry and no transient doubling): the sampler's and the cutter's caches. |
| `EdgeCutter` | Bisection on triangle edges, shared by domain boundaries and two-sided jumps; the cut points' data; clipping a triangle into pieces and chords; the forward differences' step from the local σ. |
| `SurfaceBuilder` | The refinement that builds a `BezierSurface`: the split decision (surplus, local rate, residual, rough, corner rules, look-ahead veto, with margins certified to leading order by linear programming; the surplus also on the parent's plain fan; a leaf clipped by the boundary accepted on its own certified bound, from every error it measured as a linear function of the field's quartic part, a sliver sampled at the fewest interior points that make it see every quartic; every acceptance charged the local roughness, noise-limited leaves reported unresolved, the verdict probed again where the smooth part of third differences is provably below it), the metric's ruler per leaf, the output written as leaves are kept (a record per leaf, packed into the v2 data at the end). Its state is typed per node (flags, a fan signature hash, rulers, output ranges); a split cell keeps a packed record for its leaf children only while they are leaves (its corners' data and centre controls, and its plain fan's: the other controls are made again, bit for bit). Its caches are given back before the packing, the rest before the surface is decoded. |
| `BezierSurface` | An `AbstractField`: a continuous surface of cubic Bézier triangles fitted to any field to a tolerance and a resolution (in a metric's units), `at()` without the field; `fromField`. `Serializable` (format v2: vertex data once per grid vertex in Float32 and a centre control per piece; fans implied by the tree, off-grid cut and jump points stored; about 12–18 bytes per patch). |
| `TokenBucket` | A rate limiter. |
| `InlineExecutor` | Runs tasks in-process; documents the executor interface. |

## Geo (`geo/`)

| Class | Role |
|---|---|
| `ContourAtlas` | An atlas and its queries (format 4: each path's `points` a `BezierPath`; whether a loop wraps the seam is the atlas's `closed`/`periodic`); factory `fromField` (an async generator, one atlas per stage) of any field; an `AbstractField` is also built on a remote executor and spread over its workers. Knows nothing of projections. `Serializable`. |
| `FieldContourBuilder` (private) | The whole contouring algorithm: stages and budgets, field sampling and its cache, mesh refinement and extremum search, marching triangles into a `PolylineGraph`, curve fitting, validation, orientation, and spreading levels over an executor. |
| `ContourVisibility` | Whether a patch is large enough to see at its zoom; `ContourVisibility.metric(field)`: the resolution metric of a field seen as a map (what a `BezierSurface` of a `DistortionField` is built with). |
| `DistortionField` | An `AbstractField`: how many zoom levels a tile source is from a view at each point of the source, target or ground plane, from transforms only (`areaScale`: the finite-difference area scale of any map); its data is the projection codes and their definitions (geographic coordinates and `GROUND`, the ellipsoid as a source, are built in). |
| `Wgs84` | The ellipsoid. |

The builder is the configuration the app used of the engines it replaced (the adaptive
implicit curve fitter); their research options were not ported, and the engines are
removed. It was checked bit-identical to them, and `tests/geo/` keeps it so:
`contour_atlas_golden_node.mjs` (digests of every stage, recorded when it matched them,
on synthetic fields and projection pairs), `contour_atlas_pool_node.mjs` (spread over
worker threads, identical to in-process), `contour_atlas_query_node.mjs` (queries against
a scan), `contour_bands_node.mjs` (band masks against an independent field),
`contour_fold_loops_node.mjs`, `contour_visibility_node.mjs` and `distortion_field_node.mjs`
(against plain differences of the transforms; its data round trip).

The surface's tests are in `tests/core/`: `kd_mesh_node.mjs`, `field_sampler_node.mjs`
(stencils exact on quartics; local noise), `edge_cutter_node.mjs`, `float_table_node.mjs`,
`surface_builder_noise_node.mjs` (the noise-limited verdict on a synthetic noisy field),
`bezier_triangle_node.mjs` and `bezier_surface_golden_node.mjs` (digests of `at()` and
the evaluations on synthetic fields: the evaluations are the prototype's the port was
checked identical to, the values format v2's, checked against v1 within Float32
rounding); one
projection pair is `tests/geo/bezier_surface_projection_node.mjs`. The slow comparisons
are prototypes (`tests/prototypes/bezier_surface_*.mjs`).
