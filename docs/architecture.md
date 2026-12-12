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
  (`TriangularSpline` → `triangular_spline.js`) and exports it by name.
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

- Each projection pair's spline lives in a dedicated worker (`spline-worker.js`, whose
  logic is `SplineHost` in `spline-host.js`): it reads the spline from IndexedDB
  (`frostmapper-reprojection/splines`, a record of exactly this field at this tolerance)
  or builds it there (`TriangularSpline.build(distortionSplineField(field), {tolerance})`,
  the projections loaded only for a build) and stores it, so the worker that built the
  spline keeps it and its arrays exist once. The page holds a `RemoteSpline`
  (`remote-spline.js`), not the spline; debugging views ask it for a copy (`copy()`).
  `spline-preparer.js` (`SplinePreparer`) creates the worker and resolves once it holds
  the spline. A dedicated worker rather than the shared pool: the spline is state that
  cannot move, and a pinned pool worker would queue mask requests behind terrain, route
  and sun jobs.
- `src/map/reprojection/band-mask.js` walks a spline's leaves through its accessors
  (`leafCount`, `leafEntries`, `leafCorners`) and reads its run-time arrays `ct`
  (controls) and `aff` (barycentric maps) directly, as `at()` does, to plan each
  tile's band mask (see `spline/README.md`, "Leaves and entries"). It runs in the
  spline's worker only.
- The worker caches the plans of expensive tiles (`isExpensive`: `candidateCount` ·
  height/256 ≥ `EXPENSIVE_WORK`, 10, about 57 µs at p10 and 137 µs at p50 of planning)
  in IndexedDB, encoded by `band-codec.js` (the stored form only): in the splines' store
  (`frostmapper-reprojection/splines`) under the prefix `band-tile:v1:<CACHE_PREFIX>`, at
  most 2048 records, keyed by the spline's key and fingerprint, `BAND_CODEC_VERSION` and
  the tile's extent, size and steps. It decodes a stored tile itself: the page always
  gets plain spans, transferred. Cheap tiles are planned every time and never cached;
  finished spans are kept in memory by the page's `BandPlanner` only.
- `src/map/reprojection/band-reprojection.js` (`BandReprojection`) owns the
  splines (through `zoom-level-supervisor.js`) and the band plans, and builds each
  reprojected tile band by band (`band-layers.js`, `warp-tile.js`).
- `band-spans.js` (`BandSpans`, a `TileGraph` data level) keeps the finished plans in an LRU on the page and
  asks the spline's worker for the others (`RemoteSpline.spans`, a transferred
  `Int32Array`). A band tile with a known plan is built at once; otherwise it is loading
  until its plan arrives (it asks when OpenLayers loads it). The `RemoteSpline` queues
  requests on the page and posts two at a time, the most needed first (`tile-demand.js`);
  a request every waiting tile has given up (released tiles) is dropped while queued.
  Compositing stays on the page. Precomputed, deflated masks of the coarsest levels
  were tried and dropped (see [distortion spline](distortion-spline.md), "Precomputed
  band masks").
- `tests/band-mask-node.mjs` runs `SplineHost` in process behind a `RemoteSpline`
  (messages cloned, buffers transferred) and checks its masks, the tile cache and the
  request queue against `bandSpans`; `tests/version-tags-node.mjs` checks that every
  module changed since a base ref is imported with a new `?v=` tag; `tests/band-worker-responsiveness-browser.cjs`
  compares responsiveness with a revision that plans on the page.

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
