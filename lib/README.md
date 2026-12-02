# lib/: the restructured Frostmapper

`lib/` is the new file tree. It is built alongside `src/`, which keeps running the
app unchanged until each part has been ported and verified. Each ported class is
checked against the module it replaces (`tests/lib/`).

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

`node tools/check-lib.mjs` checks the rules below and the import boundaries.

## Conventions

- **One class per file.** The file is named after the class in kebab-case
  (`CubicBezier` → `cubic-bezier.js`) and exports it by name.
- **No stray helper functions.** A helper belongs to the class that owns its concern,
  as a static method if it needs no instance. Module-level functions that are not
  exported (private helpers) are fine.
- **Constants are statics** of the class they belong to (`AtlasDefinition.VERSION`).
- **No module-level mutable state.** State lives on an instance, owned by whoever
  creates it.
- **No side effects on import.** Patches and registrations are explicit calls
  (`StepPreload.install()`).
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
