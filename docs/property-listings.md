# Property listings

The map uses a deployment-only property dataset. No generated listing data,
embedded images, source state or temporary source files enter Git history.

## Pipeline

1. `tools/finn/collect.mjs` collects residential sales, holiday homes,
   residential plots, cabin plots, commercial plots and commercial properties
   across Norway, plus properties for sale abroad. The threshold is 10,000 m² of advertised plot area, with
   no upper limit. The commercial property search ignores the server's area
   parameter, so the collector checks its advertised plot areas locally.
   Listings without a positive advertised plot area are counted separately
   in the search metadata. FINN IDs are deduplicated across categories and
   listings retain their original detail-page URLs.
   Overseas listings use FINN's advertised pins. Norwegian registry lookup and
   parcel inspection apply only to domestic listings. Overseas prices shown
   in NOK use amounts that FINN quotes in NOK. The original advert carries
   the local-currency price.
   The standalone new-build and company-sale searches do not honor the plot
   area filter. The residential search includes projects that meet the
   threshold.
2. Each source writes a FeatureCollection into **`properties.d/`**, currently
   `properties.d/finn.geojson`. A future Hemnet adapter uses the same contract;
   Hemnet collection is not implemented in this first FINN version.
3. `tools/properties-merge.mjs` validates all source files, namespaces identifiers
   as `source:sourceId`, and writes **`_site/data/properties.geojson`** plus gzip.
   It deletes `properties.d/` only after both output files have been written.
4. GitHub Actions uploads `_site/` as the Pages deployment artifact. Source
   caches live separately in the Actions cache, not in the deployed site.
   If Pages is still configured to publish from a branch, the workflow waits for
   that automatic deployment before publishing its artifact, so the generated
   feed cannot be overwritten by the same push. Switching Pages Source to
   GitHub Actions avoids this double deployment but is not required.

Each source file has `metadata.source`, `generatedAt`, `inventoryComplete:true`,
counts/enrichment statistics and `features`. Features use WGS84 Point geometry,
`properties.source` and `sourceId`, and normalized facts such as `plotAreaM2`.
Unknown values remain null. The merger refuses incomplete/malformed sources or
colliding IDs; it never silently publishes an empty failed collection.

Run manually with Node 24, without npm dependencies:

```
FINN_DETAIL_LIMIT=250 node tools/finn/collect.mjs
node tools/properties-merge.mjs
```

## Collection and enrichment

The collector parses JSON reference tables embedded in FINN's public server-rendered
pages; it does not evaluate remote JavaScript, use private API credentials or
bypass authentication. This is an unofficial integration and page changes can
break extraction. Failed inventory refreshes retain the last complete cached
snapshot; failed detail/image requests are recorded and retried on later runs.
All network requests are serial with 900 ms minimum spacing and bounded retry /
Retry-After handling. FINN's 50-page cap is detected and searches are partitioned
into overlapping area bands if needed; results are deduplicated by source ID.

Every inventory refresh includes the full matching result set. Rich enrichment is
incremental: first deployment enriches 25 listings; scheduled runs every six hours
enrich up to 600 more, prioritizing missing details and larger plots. A manual
workflow run can override that batch size. Existing detail data is reused unless
an advert changes or a week passes. Ads absent from the next complete inventory
are removed. Actions caches are expendable: eviction triggers a fresh collection.
A cold collection may take a few minutes; complete enrichment can span several
scheduled runs. Code-only pushes reuse the previous complete source file when its inventory version matches.

The GeoJSON includes asking/total prices, advertised plot and floor area, property
and ownership types, rooms/bedrooms, construction year, broker, energy label,
facilities, cadastral IDs, fees/shared debt where available, source timestamps,
coordinate accuracy and links. Image previews are requested at 240 px with WebP
accepted, capped at 100 kB, and embedded as base64 data URLs in enriched entries.
Original full-resolution image URLs are also retained as links.

`description` is an **English summary generated from structured advertised facts**,
not a translation of the seller's complete marketing text. A short original excerpt
and the FINN link are retained. The detail panel links to translation of the
original listing. There is no translation API key, billed service or new runtime
dependency. Advertised land can be shared, particularly for apartments/sections;
this is flagged instead of automatically excluding those listings.

## Client filters

- Minimum advertised plot area: logarithmic slider, **1–1000 ha**. Larger plots
  remain eligible: 1000 ha is the largest selectable minimum, not a source cap.
- Minimum snow-season length in days, and independently selectable minimum depth
  **0, 5, 10, 15 or 20 cm** (0 means strictly positive depth).
- Unknown snow estimates are excluded from an active snow filter by default;
  an explicit checkbox includes them, shown in grey.

Filtering/reprojection runs on input or viewport changes, not in
OpenLayers style/render callbacks. Nearby markers are clustered. Selection shows
facts, embedded preview and English description, with links to FINN and cadastral
inspection. The feed is downloaded only when the layer is enabled.

Snow filtering simply samples the **existing snow-season layer's loaded tile
pixels**. It has no per-property fetching, worker RPC queue, series collector,
statistical estimator or separate snow cache. The raster renderer retains each
pixel's numeric season length alongside its colour (one Float32 plane, about
48 KiB per loaded tile). Season length therefore remains available when the map
is displaying onset/melt colours; no lossy RGB-to-days inversion is needed.

`SnowSeasonLayer.sampleSeasonLength()` transforms the listing coordinate to the
source projection and checks at most five tile-grid addresses, preferring the
finest loaded tile. Missing/unknown pixels remain unknown. The two snow-depth
controls are synchronized, and activating the property snow filter enables the
existing snow overlay. When its tile pixels update, property matches are refreshed.
All ordinary collection, computation and persistence remain with that layer.

The displayed pixel resolution is reported in the property panel: coarse pixels
are the existing layer's spatial aggregates, while native pixels are 1 km.
Coordinates may be approximate, and a sampled pixel does not describe every part
of a large property.

## Checks

`tests/properties-node.mjs` checks safe extraction, enrichment resume, embedded
previews, source merging/cleanup, namespaced IDs, filter boundaries, numeric tile pixels and buffer ownership. `tests/properties-browser.cjs` checks touch selection at
390×844, gzip loading, the logarithmic area range and independent snow filters.

## Location recovery

FINN search results sometimes contain `[0, 0]` placeholders or omit coordinates.
These are not real locations and are never shown as pins. Listings without
coordinates remain in the source inventory, so they can be enriched instead of
being silently discarded. Location work takes priority over ordinary previews.

The collector first checks the detail-page position. FINN area-level locations
(accuracy code 5 / `showPin=false`) are not treated as property pins. If necessary,
it tries an exact unique street/house-number/postcode match using Kartverket's
address service, then an exact cadastral-ID lookup through
`https://api.kartverket.no/eiendom/v1/geokoding`. A cadastral result must identify a
single parcel or an unambiguous registered main parcel; multiple candidate main
parcels and multiple unrelated property IDs are not averaged or guessed.

Registry-derived points are estimates, with source, evidence, boundary quality
and an explanatory note retained in GeoJSON. They use lighter dashed markers and
are labelled in the detail sheet. A parcel representative point is not necessarily
a building location. Unresolved entries have `geometry:null`, are omitted from the
map and counted explicitly. Failed/ambiguous locations are revisited when the ad
changes or its weekly detail refresh is due, rather than every collection run.

Audit on 2026-11-28: 23 published placeholders. Eight had proper FINN detail-page
pins, seven could be located by an unambiguous cadastral main-parcel lookup, and
eight had insufficient/ambiguous information and were left off the map. This
includes correcting the parser for property types without a floor-area field.
