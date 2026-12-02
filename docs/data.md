# Map and border sources

The base map is OpenTopoMap, using OpenStreetMap and SRTM data. The overlays use swisstopo, IGN Géoplateforme, Kartverket and NGI (Belgium, CartoWeb.be `topo`) WMTS services. Availability, coverage, attribution and usage terms are controlled by those providers.

The French, Norwegian and Belgian clip paths include the territorial sea (12 nautical miles). All three come from [geo-maps](https://github.com/simonepri/geo-maps) 0.6.0, `@geo-maps/countries-maritime-10m` (features `FRA`, `NOR` and `BEL`), rounded to 4 decimals (about 10 m); the release also has a land-only variant, `countries-land-10m`. geo-maps is derived from OpenStreetMap: © OpenStreetMap contributors, ODbL 1.0. The French path, taken from the supplied demo, matches that file to within rounding; French overseas regions are not included. `tools/borders/build-border.py` rebuilds `data/no.geojson`: it keeps the source geometry as is, except for components the provider serves no tiles for. Kartverket's topographic cache is empty over Svalbard, Jan Mayen and Bouvet Island, so only mainland Norway is kept. The geo-maps territorial sea extends slightly beyond Kartverket's sea data in a few places, for example in the outer Varangerfjord east of Vardø; there the clipped layer shows nothing. `data/be.geojson` was built the same way with `--probe-zoom 10` (NGI's Web Mercator tiles start at zoom 7); every component is served, including the Baarle-Hertog enclaves and the Vennbahn strip. NGI's tiles are transparent outside Belgium and paint the Belgian sea area out to the EEZ, so the 12 nm clip lies inside its data. The Belgian layer has no offline download policy yet: NGI's published usage terms were not checked. The Swiss path comes from the supplied demo (landlocked, so there is no maritime variant). Borders are approximate and should not be treated as authoritative.

Peirce's approximation and affine/pipeline helpers were adapted from the supplied demo. The Grieger projection is deferred pending a verified oblique transformation and comparison with reference results.

## Norwegian cadastral overlay

Kartverket's **Matrikkelen – Eiendomskart Teig** is open under CC BY 4.0.
The app credits Kartverket in the map attribution and parcel details sheet.
Provider overview: https://www.kartverket.no/api-og-data/eiendomsdata/apent-tilgjengelige-data-og-tjenester

- Raster display: `https://wms.geonorge.no/skwms1/wms.matrikkelkart`, layers
  `eiendomsgrense,teig`, transparent PNG, EPSG:3857. Provider scale limits govern
  when boundaries and labels appear. OpenLayers handles tile caching and reprojection,
  with the existing source-stitch memory guard. The overlay is initially disabled.
- Selection: `https://wfs.geonorge.no/skwms1/wfs.matrikkelen-eiendomskart-teig`,
  WFS 2.0 `app:Teig`. An exact FES point-intersection filter names **app:område**
  explicitly, rather than the feature's separate representative-point geometry.
  The service returns full GML 3.2 polygons and public attributes in EPSG:25833
  (ETRS89 / UTM zone 33). OpenLayers parses GML; no additional dependency is used.
- `ParcelService` owns queries, parsing and a 24-entry session cache in native
  coordinates. No vector data is prefetched or persisted. `ParcelPanel` owns the
  details sheet; `CadastreLayer` owns visibility, cancellation, selection and
  projection-aware highlighting. Stale responses cannot replace a newer selection.
- Multiple intersecting parcels can be chosen from the sheet's selector. Empty
  results and errors are explicit; ownership records are not part of this layer.

Both endpoints were checked with a GitHub Pages Origin header and returned
`Access-Control-Allow-Origin: *`. A live EPSG:3857 GetMap returned a transparent
PNG; a live point query in Oslo returned parcel 208/898, registered area 4046.6 m².
The captured public response in `tests/fixtures/cadastre/oslo-parcel.gml` is
© Kartverket, CC BY 4.0. The provider currently sometimes reports numberReturned=0
while including members; the parser uses the actual members.

`tests/cadastre-browser.cjs` checks touch selection at 390×844, raster-only panning,
attribute parsing, cache reuse, four view projections (including Grieger), late
response cancellation, service errors and clearing the selection.

## Elevation

Steepness, the sun layers and route planning share one elevation source:
[Mapterhorn](https://mapterhorn.com) ([attribution](https://mapterhorn.com/attribution)),
lossless Terrarium-encoded 512×512 WebP tiles from `tiles.mapterhorn.com`. A
Copernicus GLO-30 base (30 m, to zoom 12) is overlaid with national bare-earth
terrain models where available, for example Finland (NLS 2 m, to Mapterhorn zoom 14),
Sweden (Lantmäteriet 1 m), Norway (Kartverket 1 m), Switzerland and much of
the rest of Europe. Each source is CC BY 4.0, CC0 or the Copernicus licence.
The server answers 404 where no finer tile exists. Frostmapper then uses the
nearest coarser tile and interpolates bilinearly between cell centres, and
stores the 404 so that it is not requested again. Sea is height 0; there is
no bathymetry.

Terrain code works on 256×256 elevation tiles: tile z/x/y is one quarter of
Mapterhorn tile z−1/⌊x/2⌋/⌊y/2⌋ (`src/map/terrain/elevation.js`).

Mapzen/AWS Terrain Tiles (Terrarium PNG) were used before. North of 60° they
are mostly ArcticDEM, a satellite surface model. It includes forest canopy,
uses ellipsoidal heights (about 27 m above sea level in Lapland) and has gaps
filled with coarser sea-level data. The canopy showed up as speckled shading
and the filled gaps as steps of tens of metres, which cast long, straight-edged
false shadows in the sun layers. Elevation tiles stored by earlier versions
(IndexedDB prefix `elevation`, and offline Steepness downloads) are deleted on
first use.

## Winter solstice sunshine

The **Winter solstice sunshine** data layer shows estimated hours of direct sun
on the local winter solstice (December in the Northern Hemisphere, June in the
Southern Hemisphere). It uses the same [elevation](#elevation) as Steepness.

A web worker traces the geometric sun at intervals of up to ten minutes of
local solar time. It follows great-circle paths through a shared XYZ tile grid,
with finer elevation samples nearby and progressively coarser samples up to
400 km away. Paths cross tile boundaries and wrap at the antimeridian. Earth
curvature is included in the terrain horizon. The layer uses a 64×64 sample
grid per tile and elevation tiles up to zoom 14. Distant or narrow ridges can
be lost at the available elevation resolution.

The estimate assumes clear skies and uses terrain only. It excludes atmospheric
refraction, vegetation and buildings. Elevations below sea level are treated
as zero. Polar night is shown
as zero hours, and pixels with missing elevation samples that could affect the
result are transparent. Coverage follows the Web Mercator latitude limits.

## Dark-season sun loss

The **Dark-season sun loss** layer estimates the percentage of geometric daylight
that terrain blocks from the local autumn equinox to the spring equinox. It
weights by daylight hours across the season. Polar-night days contribute zero
hours, and cloud cover and solar energy are outside the model.

The layer uses the same cross-tile elevation grid and Earth curvature as the
solstice layer. It requires a hardware WebGPU adapter and traces one terrain horizon per two-degree azimuth sector.
For each latitude, it integrates solar hour angle analytically within each
sector and integrates solar longitude numerically in 64 steps, weighted for
Earth's orbital speed. The lookup tables give cumulative daylight below each
half-degree elevation threshold. They are reused across tiles at the same
latitude. WebGPU plans terrain rays, finds the elevation tiles they cross, and
computes sunlight loss on a 128×128 grid per tile. The black overlay uses the
loss fraction as opacity, capped at 80%. Decoded elevation tiles are shared across adjacent
renders. Nearby elevations are interpolated between DEM cell centers, including
across tile boundaries. Tap the map to read the uncapped loss percentage at that
location in the shared map details panel. Terrain resolution and sector sampling
can miss narrow ridges.
