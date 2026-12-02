# Frostmapper

A static OpenLayers topographic map. Serve this directory with any static web server, for example `python3 -m http.server`, and open localhost:8000. ES modules and map tiles require network access. No build step is required.

The `src/map` directory separates layers, controls, view state, and projection code. `docs` records data sources and design decisions. GitHub Pages serves the repository root directly from the main branch.

The map uses CDN-hosted OpenLayers and proj4js modules. The URL stores latitude, longitude and a projection-independent, Web Mercator-equivalent zoom as `?loc=@latitude,longitude,zoomz`; rotation and projection are stored in the browser. The zoom reflects approximate viewport ground area and can change if the projection's extent forces the viewport to fit. Existing URLs created in another projection before this change used that projection's OpenLayers zoom and may open at a different scale. See [data notes](docs/data.md) for attribution and coverage.

The Peirce picker uses `+proj=peirce_q +lon_0=25 +shape=horizontal`. The registered proj4js extension accepts this horizontal shape with a central longitude; other named shapes are not yet supported. Open `tests/projections.html` on the local server to run the PROJ reference checks.

The Grieger Triptychial option uses the pipeline shown in the PROJ Peirce documentation. Web Mercator and Grieger wrap horizontally, including the national overlays. Their zoom-out limit keeps the viewport filled vertically; shared viewport URLs use the equivalent canonical longitude. Frostmapper accepts `o_type` and `o_scrollx` as aliases for `shape` and `scrollx` in this subset, reproducing the documented horizontal layout. Current PROJ releases accept the original names but ignore them; to reproduce this layout in current PROJ, use `+shape=horizontal +scrollx=-0.25` in the oblique step.

proj4js flattens repeated pipeline tokens, so register raw pipeline strings with `definePipeline(proj4, code, definition)` before passing the resulting named code to proj4js. The supported subset is a pipeline with an oblique Peirce horizontal step defined by `o_lat_p` and `o_lon_p`, and an affine step. This is not a general PROJ pipeline parser.

Reprojected tiles use a source-stitch budget of nine times the output tile area. Source imagery is downscaled while stitching when necessary, keeping OpenLayers’ preferred zoom for ordinary tiles. A separate limit of 32 times the output tile area bounds extreme source footprints; coarser source zooms are used if necessary, and a tile is left empty if none fits. These limits apply per tile, not to total browser memory or the tile caches. The budget hook reuses OpenLayers’ triangulation during synchronous tile construction and relies on the pinned OpenLayers internals; run `tests/reprojection-budget.html` on the local server after changing the OpenLayers version.

Reprojection uses Bézier contours of source/view area distortion, four per doubling of resolution. On first use of a projection, the app builds a contour atlas in target (view) coordinates from the registered projection definitions, through the highest supported source zoom (20), using only projection transforms. It is built in stages, each a complete atlas: tiles use the first stage as soon as it is ready and are redrawn as later stages refine it. The browser caches the final atlas in localStorage under a key containing the target and source PROJ strings, so later visits load it at once. Each reprojected tile is planned from the atlas (spans of pixels per distortion band) and assembled band by band: every band present is an ordinary OpenLayers reprojection at the source zoom it calls for, culled to the triangles it covers, and the bands are composited through softened masks. While no atlas or plan is available, OpenLayers' ordinary reprojection is used. Add `debugBands=1` to the URL to display the atlas contours, `atlasInfo=1` for a fingerprint of each atlas stage, and `rebuildAtlas=1` to ignore a cached atlas.

Background computation shares one pool of web workers (`src/workers/pool.js`), sized to the device (cores minus one, at most six): contour atlas builds, steepness and winter-sun tiles, route planning, snow-season collection and summaries, and the storage overview. Terrain jobs share one elevation tile level (`src/map/terrain/elevation-level.js`): each Mapterhorn elevation tile is downloaded once (see [elevation](docs/data.md#elevation)), kept in IndexedDB up to a limit, and counted by the storage overview under the layers that use it; workers decode and cache the heights for jobs of nearby tiles. Jobs have a priority (interactive before background) and optionally an affinity key that keeps related jobs on one worker and its caches; an idle worker takes over a key whose jobs have waited. A job waiting on the network releases its worker, and its continuation is queued again when the request settles.

The atlas files in `tests/fixtures/contours` are reference fixtures for diagnostics. The app generates its atlases at runtime; `tools/contour-atlas.html` remains available for manual export. `tests/distortion-field.html`, `tests/mask-probe.html` and `tests/contour-integration.html` check sampled field accuracy, band masks and OpenLayers composition respectively. These are diagnostic checks; contour planning runs in the worker and does not sample or validate masks during rendering.

The projection-aware `ProjectionViewport` coordinates switching: it validates the destination, estimates orientation using the inscribed viewport circle, matches approximate ground area, and applies the destination view's extent constraints. When the outer circle is unreliable it blends in smaller circles, eventually falling back to local north. It rechecks area after fitting the view, with a bounded number of passes. The configured projection extent bounds the rotated viewport; this does not guarantee that the underlying tile sources have imagery everywhere inside it. The extent constraint can require a center or area change near an edge. If the original center cannot be represented in the destination, the switch is rejected and the current view is retained. The pre-attachment viewport sizing uses an OpenLayers method tied to the pinned version.

An experimental bounded contour engine and reproducible Grieger comparisons are documented in [the contour ladder notes](docs/contour-ladder.md). The implementation provides global refinement passes, extremum discovery, smooth periodic curves, configurable log₂-step tolerance, and a measured intermediate-memory target below 4 MB. It is available through an opt-in adapter; the current map worker still uses the existing builder.

Snow-season estimates are calculated client-side from 20 completed September–August winters, with separate 95% onset and melt endpoints. Enable “Snow season · 95%” in the layer menu; choose duration/start/end and tap a cell for dates. Background pool jobs fetch one winter of a 111×111 km chunk at a time from the seNorge THREDDS archive, in September–December, January–April and May–August windows. Web Locks serialize downloads across tabs, and a shared cooldown in `localStorage` honors rate limits. Each collected winter is stored on its own and shown at once; until a chunk has all 20 winters its estimate is provisional, marked by diagonal opacity bands. The data are tile levels (`src/tiles/graph.js`) in IndexedDB: winters (packed bytes, deflate-compressed), statistics per chunk, depth and set of winters, and display tiles from 1 km to 16 km. A derived tile records the versions of its inputs, so it is recomputed exactly when they change, and tabs announce stored winters to each other. Collection continues when hidden, with chunks ranked by distance from the viewport centre and remaining winters. See [the snow-season method](docs/snow-season.md).

## Routes

The routes menu lists every route, by group, with its visibility, length and a menu to edit, rename (or double-click the name), reverse, duplicate, style (colour, width, solid/dashed/dotted), export as GPX or delete it. “New route” starts editing a new route: tap the map to add waypoints, tap a route leg to insert one, drag a waypoint to move it and tap it to remove it; undo and redo are per route. The cost panel (presets and the three sliders) holds the active costs: changing them changes no existing segment, and every segment a waypoint add creates gets them (a waypoint inserted into a segment gives both halves the active costs). Removing a waypoint joins two segments with the first one's costs; moving one keeps them. So a route can mix costs, for example crow fly across a frozen lake. Crow-fly segments are straight lines, with heights where elevation tiles are available. Routes are computed in the worker pool from Terrarium elevation; heights along the path give the details panel's ascent, descent and elevation profile (tap a route). Routes and their computed paths are kept in the browser, so stored results are drawn at once and only changed routes are computed again. Planner code: `src/map/planner/` (`routes.js` the data, `editor.js` the map and editing, `route-list.js` the menu).

The Tafjord ski trek routes start as ordinary, editable planner routes in their own group (“Add Tafjord ski trek routes” brings back deleted ones). They are fitted to the Kartverket 1 m tracks in `data/ski-trek` by `tools/route-fit/fit-ski-trek.mjs`, which runs the planner's own solver in Node: one set of cost weights for all tracks (the “Ski touring” preset), then per track the fewest waypoints that keep the planned route near the track. The result, with computed paths, is `data/ski-trek/planner-routes.json`; see [the fit notes](tools/route-fit/README.md).

Tiles fully hidden under a visible, opaque national layer are not requested or drawn; see [hidden tiles](docs/occlusion.md).

The target button below the zoom controls centres the map on your current location (the browser asks for permission on first use), zooms in and marks the position with its accuracy circle. If the current projection cannot show that location, the button turns red and its tooltip says so. `tests/geolocate-browser.cjs` checks it with a simulated position.

The disk button below the zoom controls opens a read-only IndexedDB usage overview by layer. It shows saved payload sizes and item counts, Refresh updates the figures; the separate browser estimate covers all storage on the origin, including database overhead and other caches.

Enable “Norway · Property boundaries” for Kartverket's prerendered cadastral overlay.
Tap a parcel to fetch its full polygon and public attributes, highlight it and open
a details sheet. Parcel geometry is fetched only on selection and cached for the
session. The selection survives projection changes; disabling the layer clears it.

“Property listings · FINN” loads a deployment-only GeoJSON feed with clustered,
clickable properties. Its own filters select minimum plot size (1–1000 ha on a
logarithmic slider), snow-season days and snow-depth threshold. Snow filtering reads the existing
snow-season layer’s loaded numeric tile pixels. The scheduled source →
`properties.d/` → merged feed → Pages artifact pipeline is described in
[the property-listing notes](docs/property-listings.md).

## Offline maps

The app starts offline through a service worker (`sw.js`) that keeps the app's own files and pinned library modules. Map tiles are stored only when you download them: the cache overview (disk button) shows, per layer, how much of the current view is available offline at every zoom, with a download button (a ring around it shows progress; pressed again it cancels) and a clear button that removes the layer's stored tiles of the current view. The percentage follows the view; the ring follows the job, which keeps the region it started with. The service worker answers tile requests from the per-layer caches (`frostmapper-tiles:<layer>`).

How it fits together (`src/offline/`, `src/map/storage/`):

- **Regions** (`tile-region.js`): the tiles a view uses, in any view and source projection. The view is triangulated into the source projection as OpenLayers reprojects, and tiles are classified as outside, on the edge or inside. National layers are restricted to their border (`layers/coverage.js`): a tile counts only where the view and the border meet.
- **Walks** (`tile-walk.js`): exact tile counts, the list of tiles for a download, and the stored tiles of a region. Only edge tiles are visited (an inside tile counts its whole subtree), so the work follows the region's outline. Large regions are counted exactly up to a budget and extrapolated beyond it.
- **Store** (`tile-store.js`, `tile-index.js`): tiles in Cache Storage, plus an index of stored tiles as 1-bit mask tiles (256×256 tiles of one zoom, 8 KiB each) and a meta record (bytes, count). Nothing else is persisted, and nothing is loaded at startup: the service worker serves tiles by URL.
- **Jobs** (`tile-jobs.js`): downloads and clears, with cancel. Downloads go through per-host token buckets, four requests at a time, pause for `Retry-After` on 429/503, and skip stored tiles. Tiles the map loaded this session are requested from the browser's HTTP cache for hosts that allow caching: no server request, and it works offline; a token is still charged. OpenLayers' own tile cache holds decoded images, not the files, so it is not used.
- **Overview** (`storage-model.js`, `controls/storage-panel.js`): Model–View–Intent. The Lit view renders plain state and emits intents (open, refresh, download, clear, cancel); effects run the work and report results; a pure reducer builds the next state. Stored bytes and percentages update live as tiles arrive and as the view moves.

There is no size or zoom limit; the overview shows the estimated download size (tile count × average tile size, measured from the layer's stored tiles once there are enough, otherwise a per-provider default). Policies per provider (`src/offline/tile-providers.js`):

| Provider | Rate | Default tile size | Notes |
| --- | --- | --- | --- |
| OpenTopoMap | 2/s | 32 KB (measured) | Volunteer-run; app use welcome, mass downloads not. |
| Kartverket | 5/s | 30 KB | CC BY 4.0, but tiles from zoom 12 contain Geovekst data that may not be copied without the rights holders' permission. |
| IGN Géoplateforme | 10/s | 40 KB | Etalab 2.0; no published WMTS limit. |
| swisstopo | 10/s | 30 KB | Fair use 1,200 WMTS requests/min; the capabilities document is stored too. |
| Mapterhorn (steepness) | 10/s | 50 KB | Elevation tiles with a one-tile border for slope shading; tiles the server lacks (404) are recorded so the coarser tile is used offline. |
| BAS / ArcGIS Online | 5/s | 25 KB | OGL 3.0. |

Tile counts grow about fourfold per zoom level, so wide views quickly become very large and slow downloads (at the OpenTopoMap rate, 100,000 tiles take about 14 hours). Downloaded tiles are not refreshed automatically.
