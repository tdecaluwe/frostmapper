# Cached national-border clipping

`BorderClip` builds one full-resolution `Path2D` when the view projection
changes. It preserves all rings, holes and polygon components. Each render
combines OpenLayers' coordinate-to-pixel and inverse-pixel transforms and
clips the cached path with the even-odd rule. The original drawing transform
is restored immediately; the clip remains active until layer postrender.

Paths use a local origin. World offsets are composed into the affine matrix
in JavaScript before passing it to canvas, avoiding precision loss from large
intermediate translations at close zooms. A single visible world reuses the
base path. Multiple visible worlds share a cached combined path, rebuilt only
when the first or last visible world changes. No border simplification is used.
Existing layer extents and source-tile coverage filtering are unchanged.

Run the browser checks with Playwright, Chromium and local OL 10.6.1 modules:

```
PLAYWRIGHT_MODULE=/path/to/playwright OL_NODE_MODULES=/path/to/node_modules node tests/border-clip-browser.cjs
PLAYWRIGHT_MODULE=/path/to/playwright OL_NODE_MODULES=/path/to/node_modules node tests/border-clip-performance.cjs
```

The mask regression compares the previous vertex-by-vertex implementation
with the cached implementation in 320 cases. It covers the three national
borders and synthetic polygon holes / multiple components, Web Mercator,
ETRS89 and Grieger, rotation, DPR 1/2, nearby world copies, multi-world views
and close-ups at 0.5 projected metres per CSS pixel. No differing classified
pixels were found more than one pixel from a reference boundary. Small
boundary differences arise from canvas path precision and antialiasing.
The test also checks transform restoration and coordinate-cache reuse.

The performance script compares with commit `df06d95`, using synthetic tiles
and Norway's full border at 1920×1080 CSS pixels, DPR 2, for 60 warm panning
frames. One Chromium run measured:

| Projection | Previous clip hook | Cached clip hook | Mean complete layer-render frame, before → after |
| --- | ---: | ---: | ---: |
| Web Mercator | 5.56 ms | 0.082 ms | 5.99 → 0.36 ms |
| Grieger | 3.09 ms | 0.078 ms | 3.39 → 0.28 ms |

These are synchronous JavaScript/canvas submission timings, not GPU completion
or whole-app frame timings. Timings vary with hardware and load. Cold tile
construction and reprojection costs remain; this optimization removes repeated
border preparation from otherwise warm frames in either projection.
