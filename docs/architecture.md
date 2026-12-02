# Architecture

The new file tree is built at the top level (`core/`, `cache/`, …) alongside `src/`, which keeps running the
app unchanged until each part has been ported and verified. Each ported class is
checked against the module it replaces (`tests/core/`).

## Packages

```
core   ←   cache   ←   data   ←   map  (ol, proj4)
                         ↖
                           view (lit)
app  →  map + view
```

| Package | May import | Owns |
|---|---|---|
| `core` | nothing outside `core` | Projection maths, data structures, algorithms. Runs unchanged in Node, workers and tests. No `ol`, `proj4`, `lit`, DOM, storage or network. |
| `cache` | `core` | Every browser storage API: IndexedDB, Cache Storage, localStorage, memory stores, derived tiles. |
| `data` | `core`, `cache` | Our sources, the network, the worker pool and jobs, GPU compute. |
| `map` | everything below, `ol`, `proj4` | OpenLayers layers, sources, tiles, interactions. Never imports `view`. |
| `view` | `core`, `cache`, `data`, `lit` | Lit components. Reaches the map only through objects `app` passes in. |
| `app` | everything | The composition root and the features that combine map and view. |

Inside a package, folders group by domain (`core/contours/field/`, `core/structs/`).
Imports are relative paths, never import-map aliases: module workers and Node have
no import map.



## Conventions

- **One class per file.** The file is named after the class in snake_case
  (`CubicBezier` → `cubic_bezier.js`) and exports it by name.
- **No stray helper functions.** A helper belongs to the class that owns its concern,
  as a static method if it needs no instance. Module-level functions that are not
  exported (private helpers) are fine.
- **Constants are statics** of the class they belong to (`AtlasDefinition.VERSION`).
- **No module-level mutable state.** State lives on an instance, owned by whoever
  creates it.
- **No side effects on import.** Patches and registrations are explicit calls
  (`StepPreload.install()`).
- **Background work goes through an executor.** A class describes work as a task
  naming one of its static work methods (`{module: import.meta.url, name, method,
  payload}`) and hands it to the executor it was given. `core/work/inline_executor.js`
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
- **Plain data tables** used by several classes (palettes, band lists) may be frozen
  exports.
- **A class and its dedicated builder** may share a file: `contour_atlas.js` holds
  `ContourAtlas` and `FieldContourBuilder`.

## Temporary bridges

Nothing in the new tree imports `src/`. While the port is in progress:

- `src/workers/pool_executor.js` and `pool_executor_job.js` adapt the executor
  interface to the current worker pool; the job module still exports the pool's
  `run(payload, ctx)` entry point.

## Contours (`core/contours/`)

| Class | Role |
|---|---|
| `ContourAtlas` | An atlas and its queries; factories `fromField` and `fromDistortion` (async generators, one atlas per stage). |
| `FieldContourBuilder` | Runs the engine's stages and spreads expensive ones over an executor. |
| `ContourEngine` | Passes, budgets, visibility, and per-component fitting, validation and orientation. |
| `QuadtreeMesh` | The conforming quadtree: refinement, extremum seeds, neighbour edges, mesh state. |
| `ContourGraph` | One level's crossings of the mesh triangles: roots, boundary cuts, path walks. |
| `FieldSampler` | Field evaluation, the grid value cache, sample budgets. |
| `FieldCurveFitter` | Fits cubics to a traced component against the field. |
| `ContourVisibility` | Whether a patch is large enough to see at its zoom. |
| `ScaleField`, `AreaScale` | The projection distortion field and its finite-difference area scale. |

The engine is the configuration the app uses of `src/map/reprojection/compact-contours.js`
(the adaptive implicit curve fitter). The research options of the old engines (the hybrid
fitter with compression, the bounded engine's own polishing) were not ported; the old
modules stay in `src/` for the research tests. `tests/core/` checks the port against them.
