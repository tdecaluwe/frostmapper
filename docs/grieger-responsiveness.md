# Grieger Triptychial responsiveness

How reprojected tiles are produced and scheduled, what was measured, what
changed, and the design changes proposed next. Measurements come from the
benchmark in `tests/bench/` (a hosted page run on an iPhone, iOS 18.7, pixel
ratio 3; and headless Chromium, whose 2D canvas is rasterized in software on
the main thread, so its canvas costs are an upper bound).

## Pipeline

A Grieger view tile (a *target tile*) of a source in Web Mercator:

1. **Plan**: the distortion spline gives the tile a band plan (pixel spans per
   distortion band); each band calls for a source zoom (quarter-zoom steps).
2. **Band layers**: each source zoom present is one reprojection
   (`WarpTile`), culled to the triangles touching its pixels
   (`band-layers.js`, `warp-tile.js`, `reprojection-budget.js`).
3. **Source tiles**: each reprojection lists the source tiles under its
   triangles and loads them: images from a tile server, or computed tiles
   (steepness, sun) from worker jobs that need elevation tiles.
4. **Render**: one job for the tile, in the warp worker (`warp-tile.js`): a pass
   per source zoom, each warping its source tiles (one texture each, nothing
   stitched) through its triangles; the passes above the base are laid over it
   through feathered masks the worker builds from the plan's spans
   (`warp-mask.js`).
5. **Draw**: OpenLayers draws the target tiles into the layer canvas each frame.

## Baseline (main, iPhone)

- Map only: Grieger kept 60 fps and completed views in 20–280 ms at open ocean,
  Norway and near the fold along the top edge, close to Mercator.
- Near the singular point (90°W on the equator) a target tile held up to ten
  band layers (source zooms 8–16, the finest covering a few dozen pixels):
  single frames of 310–670 ms, stalls up to 650 ms.
- Canvas memory reached 300–365 MB (iOS Safari refuses canvases past its
  total canvas memory): each reprojected layer had its own 64 MB budget with a
  floor of 32 tiles (75 MB per layer at pixel ratio 3).
- With steepness and both sun layers: still no stalls, but views took
  4–10 s to complete (Mercator 0.2–1.3 s). Grieger requested 8–14× as many
  source tiles as Mercator: every reprojected tile loaded (and, for computed
  layers, computed in a worker) its own copy of each source tile.

## Changes

| Change | Picture | Effect |
| --- | --- | --- |
| Band layers above the base reprojected over their own pixel box (OpenLayers' `render()` on a cropped extent) | identical | small bands cost their size, not a 768² canvas |
| One triangulation per target tile, shared by its band layers and by all reprojected layers (a small cache in `reprojection-budget.js`) | identical | triangulation near the singular point 72–80 → 17–25 ms per gesture |
| Bands under 1% of a tile's pixels drawn at the next coarser layer's zoom | 0.01–0.05% of pixels in views centred on the singular point | 10 layers → 5 |
| One canvas budget (128 MB) shared by the reprojected layers | — | memory 365 → 170 MB peak |
| Source tiles shared by a source's reprojections, held by reference (`refreshable-tile-source.js`) | identical | iPhone, three data layers: 2.3–28× fewer source tiles; zoom-in 9.2 → 3.8 s, pinch-out 10.5 → 3.6 s |
| Preload in whole zoom levels on step grids (`step-preload.js`) | identical | a zoom-in no longer builds a second and third set of tiles a quarter-zoom coarser |
| Demand-ordered background work (`tile-demand.js`, below) | identical | work for what is on screen first |
| Reprojected tiles built from grid adapters (`reprojectTile`, below) | identical (max channel difference 1) | same source images and renders; no construction-time patches |

### Demand, one ordering through every queue

A computed source tile passes through four queues: OpenLayers' tile queue
(ordered by distance from the view centre), the worker pool (two priority
classes, first come first served), the elevation downloads (eight at once,
first come first served) and IndexedDB. Only the first knew what was on
screen, so work for tiles that had left the view, and preload, could run
before the tiles in view.

Now a tile's *demand* (how soon it is needed: in view by distance from the
centre, then coarser fallbacks, then out of view) is computed from the last
rendered frame. It is pulled, not pushed: each queue asks when it chooses the
next item, so queued work follows the view without being resubmitted.

- A target tile's demand comes from its extent; a reprojection inherits its
  target tile's; a shared source tile takes that of its most urgent holder.
- Worker jobs carry a rank (a number or a function); the pool orders by
  priority class, then rank, then age, and passes the rank to providers.
- The tile graph's loads take the lowest rank among their waiting callers;
  the elevation level starts waiting downloads by rank.
- A source tile nobody holds any more is released at once if still loading,
  which cancels its worker job.

### One factory for reprojected tiles

Every reprojected tile (band layers, overlays, Antarctica, cadastre) is
built by `reprojectTile` (`reprojection-budget.js`) as a `WarpTile` (`warp-tile.js`), an `ol/Tile` subclass planned from OpenLayers'
`Triangulation` (no `ReprojTile`, no grid adapters, no patches):

- the **source grid** answers with the chosen source zoom, and its stitch
  resolution is scaled for the screen's pixel ratio and the stitch budget;
- for a band layer, the **target grid** triangulates the whole tile (the same
  triangles as the other layers, from the shared triangulation) and then
  draws only the layer's box.

A band layer keeps only the triangles touching its pixels (a culling scope of
the shared triangulation) and loads only the source tiles under them.
`ZoomBandSource` overrides three methods (grid, key, `getTile`).

A first version triangulated each band layer's box on its own. That changed
the picture by a pixel or two at the band edges, and for diagonal bands,
whose box covers most of the tile, it loaded up to 1.7× as many source tiles
and stitched them more coarsely. Culling the whole tile's triangulation
avoids both.

## Where Grieger still does more work

- **Tile edges**: target tiles do not line up with source tiles, so a target
  tile at the view edge needs source tiles outside the view. On a Norway
  zoom-in each layer loads 28 source tiles, 12 of them in view (Mercator: 8,
  all in view). A target tile is drawn only once all its source tiles are in.
- **Quarter-zoom levels**: the step grid has four levels per zoom with the
  same tile geometry, so a zoom gesture passes through more tile generations
  than in Mercator.
- **Near the singular point**: tiles with 200–300 triangles per layer are
  expensive to draw (clip and draw per triangle), and the frame that first
  draws them pays for it.

## Proposed design changes

1. **Own the reprojection of a target tile.** *(Done: `WarpTile`, see above.)* A band layer was an
   OpenLayers `ReprojTile` steered by patches: the guard replaces
   `getZForResolution` and `getTileInternal` during construction and captures
   the triangulation through a prototype patch; source tiles, smoothing and the
   cropped render are layered on through mixins mirroring OpenLayers' private
   fields. A small reprojection core would do the same steps explicitly with
   OpenLayers' public pieces (`Triangulation`, `render()`): plan → shared
   triangulation → source tile set from a registry → render per band → composite.
   It is the same picture with fewer moving parts, testable on its own, and
   independent of OpenLayers' private internals across upgrades.
2. **A source tile registry per source** (what the shared source tiles have
   become): it owns loading, demand, cancellation and the idle cache for every
   consumer, instead of each reprojection loading its own tiles.
3. **Progressive target tiles.** Draw a target tile as soon as the source
   tiles under its visible part are in, and redraw it as the rest arrive (the
   refresh queue already redraws tiles when a source changes). The view is
   covered as soon as it is in view, not when the slowest edge tile is.
4. **Computed tiles as bitmaps.** Steepness and sun jobs encode a PNG in the
   worker, which the page decodes again. Returning a transferred `ImageBitmap`
   skips both (the tiles are not stored).
5. **Spread the expensive first draw.** *(Addressed by the WebGL warp, below.)*

## WebGL drawing

Near the singular point a layer has 200–400 triangles, and OpenLayers' canvas
warp clips and draws once per triangle. Safari pays for these draws at the
next frame: on the iPhone a 768² tile cost about 13 ms with 2 triangles and
33 ms with 288 (4 tiles per frame: 51 and 134 ms frames). One WebGL draw of
all triangles kept 60 fps at every count.

`warp-manager.js` (the WebGL core, `gl-core.js`, in a worker) warps reprojected tiles this way:
- **Inputs:** the same as OpenLayers' `render()`. Positions come from the CPU
  triangulation, so no projection maths runs on the GPU.
- **Textures:** each source image is a texture of its own, cached (64 MB),
  so the target tiles sharing a source tile upload it once.
- **Drawing:** each source image is drawn through all triangles; a pixel takes
  it from the image under it. Sampling is mipmapped when smoothed, nearest
  for classified data (steepness).
- **Output:** the result is handed over as an `ImageBitmap` from an
  `OffscreenCanvas` (no copy), and a single-layer band tile uses it as its
  image.
- **Context:** one WebGL2 context serves every tile.

A tile the worker cannot draw (no WebGL2, an image larger than a texture, debug
edges) is an error tile; after a lost context the worker starts a new core.

The first versions stitched the source images into a 2D canvas, as OpenLayers
does, and copied the result into a 2D canvas. On the iPhone that cost 7–10 ms
of script per tile: Safari reads a canvas back from the GPU to upload it, and
waits for the GPU to copy from WebGL. Now a tile costs about 4 ms (pinch-out:
about 0.5 ms per texture upload, 1.5 ms per hand-over).

iPhone, Norway, steepness, sun and seasonal layers, frames dropped (during the
gesture + after it):

| Phase | Canvas warp | WebGL, stitched | WebGL, textures | Mercator |
| --- | --- | --- | --- | --- |
| jump | 3 | 8 | 4 | 0 |
| pan | 15 + 1 | 2 + 0 | 1 + 0 | 1 + 0 |
| fling | 0 | 0 | 1 + 0 | 1 + 0 |
| zoom-in | 0 + 1 | 2 + 10 | 1 + 3 | 0 + 6 |
| pinch-out | 2 + 1 | 17 + 6 | 2 + 0 | 1 + 0 |
| switch to Grieger | 4 | 16 | 2 | — |

Pictures differ from the canvas warp along triangle edges (the canvas warp
antialiases each clip) and along source tile seams (edge pixels are clamped,
not blended with the neighbouring tile). With the synthetic tiles, which draw
a 1-pixel line on every seam, 0.5–3% of pixels differ, 0.06–0.5% beyond a
pixel's shift. `tests/webgl-warp` checks real Grieger triangulations (up to
684 triangles), smoothed and unsmoothed.

Views still take longer to complete than in Mercator (zoom-in 3.2–3.8 s
against 1.1 s): the slowest band tiles wait for computed source tiles, and
Grieger requests 2.5–7× as many source images (tile edges, quarter-zoom
levels; see above).
