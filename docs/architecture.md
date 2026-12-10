# Architecture

The new file tree is built at the top level (`core/`, `geo/`, `spline/`, `cache/`, …) alongside `src/`, which keeps
running the app unchanged until each part has been ported and verified. Each ported class is
checked against the module it replaces until that module is removed; tests of the
new tree are under `tests/geo/` and `tests/spline/`.

## Packages

```
core   ←   geo   ←   cache   ←   data   ←   map  (ol, proj4)
spline                             ↖
                                     view (lit)
app  →  map + view
```

| Package | May import | Owns |
|---|---|---|
| `core` | nothing outside `core` | Projection maths, data structures, algorithms. Runs unchanged in Node, workers and tests. No `ol`, `proj4`, `lit`, DOM, storage or network. |
| `geo` | `core` | Projections and distortion: the geographic domain on top of core. Still no `ol`, `proj4` or `lit`; projections and transforms are passed in. |
| `spline` | nothing outside `spline` | The certified triangular spline of a generic field (`TriangularSpline`): values, an error bound, 4th-derivative bounds and a domain. Nothing projection-specific: `geo/distortion_spline_field.js` presents a `DistortionField` in that form. |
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
- **Background work runs as pool jobs.** A job module exports `run(payload, ctx)`
  (`src/workers/runtime.js`) and is submitted to the worker pool (`src/workers/pool.js`).
  Classes of the new tree cross as plain data (`toData()` / `fromData()`); typed arrays
  are transferred (`TriangularSpline.transferables()`).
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
  class.
- **Data structures know nothing of what they hold.** `core` structures take
  callbacks or values, never a field, sampler or projection.

## Bridges to `src/`

Nothing in the new tree imports `src/`. The app reaches it through pool jobs and
their callers:

- `src/map/reprojection/spline-job.js` builds a projection pair's `TriangularSpline`
  (`TriangularSpline.build(distortionSplineField(field), {tolerance})`)
  on a pool worker from the `DistortionField`'s data and transfers its typed arrays;
  `spline-preparer.js` submits it and keeps the result in IndexedDB.
- `src/map/reprojection/band-mask.js` reads a spline's arrays (vertices, controls,
  clipped leaves) to plan each tile's band mask.
- The coarsest tile levels are the slowest to plan (a tile there holds most of the
  spline). `spline-job.js` plans their masks once, after the build, at the density
  tiles of a coarser level than the view are drawn at (`√2 ×` the device pixel
  ratio, at most 3). Each tile's spans are written as bytes (a varint width and a
  zigzag band per span) and deflated on their own (`CompressionStream('deflate-raw')`).
  Levels 0, 1, … are added in order while (a) all kept levels, compressed with their
  index, take no more memory than the spline itself (`spline.bytes`) and (b) the job,
  inflating every tile of the level as the page will, measures that to be faster
  than planning the level was; the first level that fails either is left out, with
  every later one. Each kept mask is checked equal to its plan once inflated. The
  masks stay compressed: in the transfer to the page, in memory and in IndexedDB.
  `band-planner.js` inflates a tile's mask (`inflate-raw.js`, a small synchronous
  raw-DEFLATE decoder: plans are synchronous) when the tile matches exactly (extent,
  size, steps). Any other tile is planned directly. Decoded masks are kept only in
  the planner's LRU of plans, like direct plans.

## Core (`core/`)

| Class | Role |
|---|---|
| `Serializable` | Mixin: tagged plain data (`toData`, `fromData`, `TYPE`, `VERSION`, `READS`). |
| `AbstractField` | The base of scalar fields over a plane (`at`, `extent`, `periodicX`); its `toData()` names the derived class's module, so `AbstractField.revive(data, context)` rebuilds any field on another worker. |

## Geo (`geo/`)

| Class | Role |
|---|---|
| `DistortionField` | An `AbstractField`: how many zoom levels a tile source is from a view at each point of the source, target or ground plane, from transforms only (`areaScale`: the finite-difference area scale of any map); its domain (`domainParts`, `unclipped`, `boundary`) where the other projection does not cover the plane; its data is the projection codes and their definitions (geographic coordinates and `GROUND`, the ellipsoid as a source, are built in). |
| `distortionSplineField` | `distortion_spline_field.js`: a `DistortionField` as the generic field `TriangularSpline.build` takes, with the proved 4th-derivative bounds of `distortion_bounds.js` (the K model) and its domain. See [distortion spline](distortion-spline.md). |
| `Wgs84` | The ellipsoid. |

`tests/geo/distortion_field_node.mjs` checks the field against plain differences of the
transforms, and its data round trip; `tests/geo/distortion_spline_field_node.mjs` checks the
distortion splines of the registered projections.

## Spline (`spline/`)

`TriangularSpline.build(field, {tolerance})`: a triangulation of the field's extent, one
cubic Bézier patch per triangle and a certificate per triangle that the patch is within
the tolerance of the field (see `spline/README.md`). `at([x, y])` evaluates it without the
field; `toData()` / `fromData()` move it between workers as typed arrays.

The app builds one spline per projection pair, in target coordinates (the domain travels
in the data, so `fromData(data)` needs no predicate; see [distortion spline](distortion-spline.md)), and plans every
reprojected tile from it: a pixel's band is `floor(steps·at(centre))`, which the mask
(`band-mask.js`) reproduces exactly, row by row, from the patches' Bézier controls.
`tests/band-mask-node.mjs` checks the mask against `at()` on every valued pixel and
against the field's own bands away from the levels.
