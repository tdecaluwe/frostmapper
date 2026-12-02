# Tiles hidden under opaque layers

Where a national layer (Norway, France, Switzerland) is shown, fully opaque,
the OpenTopoMap tiles under it are neither requested, decoded nor drawn. The
rule is generic, and lives in the `Occludable` layer mixin
(`src/map/layers/occlusion.js`), in two roles:

- **below**: an Occludable layer renders with `OccludableTileLayerRenderer`,
  which asks the layers above how they cover each tile before creating it;
- **above**: an Occludable layer with a border coverage (`tileCoverage`, see
  `src/map/layers/coverage.js`) answers, for the map (`occlusionOf`) and for
  offline downloads (`offlineOccluder`).

Both answers go through the layer's `Occluder` (`src/map/layers/occluder.js`),
which holds what they share: the border test (the extent padded by 2 pixels
at the resolution it is drawn at, for the clip's antialiasing, in any
projection) and which of the layer's tiles, at the zoom OpenLayers picks for
that resolution, cover an extent. They differ only in how they know those
tiles are there: on the map, loaded, faded in and fully opaque in the
renderer's cache (or still loading: pending); offline, in the layer's
stored-tile index.

OpenTopoMap and the national layers are Occludable.

## On the map

`OccludableTileLayerRenderer` extends OpenLayers' `CanvasTileLayerRenderer`
and overrides `getTile`, which `renderFrame` calls for every tile of the
view (OpenLayers 10.6.1: a `null` tile is not created, queued or drawn).
For a tile of the lower layer, in the view's grid and projection, each
layer above is looked at. The tile is

- **covered** (skipped) when that layer is visible, at opacity 1 and in its
  zoom range; the tile's extent, plus 2 pixels for the clip's antialiasing,
  lies inside its border (`classify` INSIDE); and its tiles that this frame
  draws there are loaded, done fading in, and fully opaque. Opacity is
  checked once per tile image: an empty or partly transparent tile (as
  Kartverket serves beyond its own sea data) does not cover.
- **pending** while those tiles are still loading or not created yet, or
  while a layer that is about to be shown still loads its border
  (`coverageLoading`, at startup). A lower tile already loaded or in flight
  is kept and drawn, so the area never goes blank; a new one is not
  requested yet. When the upper tile settles the map renders again: loaded,
  the lower tile is skipped; failed (or transparent), it is requested.
- **open** otherwise: partly covered tiles along a border, tiles under a
  hidden or translucent layer, and tiles under failed ones are drawn as
  before. Hiding a layer or lowering its opacity brings the tiles below back
  at the next frame, from the renderer's cache where they are still there.

This holds in reprojected views too: the skipped tile is the view-grid (band)
tile, so its source tiles are never requested.

Add `?occlusion=0` to the URL to draw everything (for comparison).

## Offline downloads

A download leaves out the tiles that the map would not draw. Offline, the map
falls back to the lower layer wherever the upper layer's tile is missing, so a
lower tile counts as hidden only where the upper layer's own tiles are stored.
`Occluder#offline` decides this for any pair of grids and projections: the lower tile's extent is taken into the upper
layer's projection and tested against its border; the upper layer's zoom is
the one it draws at the lower level's resolution (as the map picks it); and
its tiles over that extent at that zoom must all be in its stored-tile index.
A lower tile's subtree is dropped when every zoom the upper layer draws from
there on is stored, including its zooms beyond the lower layer's last (whose
tiles the map scales up beneath them); a tile hidden at its own zoom only is
walked through without being counted (`HIDDEN`, see `tile-walk.js`).

Download the national layer first: the OpenTopoMap download then fetches only
what is not covered. Where a national tile failed to download (or was never
downloaded), the OpenTopoMap tile there is fetched.

The **offline here** percentage counts the same way: stored tiles of the
tiles the map needs for this view, with the current layer visibility and the
national tiles stored. Showing, hiding or fading a layer, or storing its
tiles, recounts the layers below. Clearing a view removes every stored tile
of the layer there, hidden or not.

## Measurements

`tests/occlusion-browser.cjs` serves synthetic tiles through `page.route`
(OpenTopoMap red, Kartverket blue) and compares `?occlusion=0` with the
default, inland Norway at zoom 11, 400×300 CSS pixels. One Chromium run:

| View | OTM tile requests, before → after | OTM tiles drawn in 24 panning frames | OTM render time in those frames |
| --- | ---: | ---: | ---: |
| Web Mercator | 8 → 0 | 144 → 0 | 3.0 → 3.4 ms |
| ETRS89 / LAEA (reprojected) | 34 → 0 | 144 → 0 | 4.2 → 2.9 ms |

The render times are of warm frames with synthetic one-colour tiles and vary
from run to run; at this size they are dominated by fixed per-frame costs.
The savings that matter are the requests, the image decodes and the tile
draws (each a full-tile `drawImage` with real imagery).

The test also checks: no blank pixel while Norway's tiles load (1.5 s delay)
after it is switched on over OpenTopoMap; OpenTopoMap back within a frame
when Norway is hidden; OpenTopoMap drawn under a half-transparent Norway;
OpenTopoMap loaded when Kartverket's requests fail (network error, HTTP 500)
or return transparent tiles; no OpenTopoMap request while Kartverket is slow
(4 s); both layers along the territorial sea limit; and an offline download
in which Norway's zoom-16 tiles fail, so that only those OpenTopoMap tiles
inside the border are fetched.
