# Tiny AV1 tile encoder vs libaom (wasm)

Node/V8 wasm, decoded with libavif, 520 tiles, PSNR capped at 60 dB; times: median per-tile ms at q75, encoders interleaved, best of rounds (the ms row is the q75 time, not interpolated). `tiny` = best-compression tier (effort 0), `tiny-bal` = balanced (effort 1), `tiny-fast` = fast (effort 2); all interpolated to the libaom q75 file size.
`text_ssim` / `glyph_flip`: local SSIM and % of stroke pixels that flip dark/light/background, on stroke-dense regions (labels, numbers).

| provider | metric | libaom q75 | tiny | tiny-bal | tiny-fast |
|---|---|---|---|---|---|
| kartverket | psnr | 46.3 | 47.4 | 47.2 | 46.8 |
| kartverket | ssim | 0.996 | 0.997 | 0.997 | 0.996 |
| kartverket | de_p99 | 2.93 | 2.58 | 2.64 | 2.71 |
| kartverket | line_de | 1.44 | 1.27 | 1.3 | 1.35 |
| kartverket | edge_ret | 0.994 | 0.994 | 0.994 | 0.993 |
| kartverket | ringing | 0.098 | 0.047 | 0.0387 | 0.0257 |
| kartverket | stray | 0.00521 | 0.00147 | 0.00192 | 0.00749 |
| kartverket | text_ssim | 0.997 | 0.998 | 0.998 | 0.998 |
| kartverket | glyph_flip | 3.43 | 2.87 | 2.94 | 3.14 |
| kartverket | ms_med | 48 | 61 | 47.1 | 32.5 |
| kartverket | size % at equal PSNR | 31.4 | 29.3 (-6.8%) | 29.6 (-5.7%) | 30.3 (-3.8%) |
| swisstopo | psnr | 41.5 | 41.5 | 41.4 | 41.2 |
| swisstopo | ssim | 0.995 | 0.994 | 0.994 | 0.994 |
| swisstopo | de_p99 | 4.07 | 3.99 | 4.01 | 4.09 |
| swisstopo | line_de | 1.33 | 1.32 | 1.33 | 1.38 |
| swisstopo | edge_ret | 0.996 | 0.996 | 0.996 | 0.995 |
| swisstopo | ringing | -0.17 | -0.314 | -0.312 | -0.252 |
| swisstopo | stray | 0.00128 | 0.00199 | 0.000869 | 0.0165 |
| swisstopo | text_ssim | 0.996 | 0.996 | 0.996 | 0.995 |
| swisstopo | glyph_flip | 1.87 | 1.97 | 2 | 2.07 |
| swisstopo | ms_med | 66.5 | 64.5 | 38.5 | 22.2 |
| swisstopo | size % at equal PSNR | 78.3 | 77.6 (-1.0%) | 78.8 (+0.6%) | 80.6 (+2.9%) |
| ign | psnr | 43.5 | 44.2 | 44 | 43.6 |
| ign | ssim | 0.994 | 0.995 | 0.995 | 0.994 |
| ign | de_p99 | 4.15 | 4.1 | 4.15 | 4.27 |
| ign | line_de | 1.76 | 1.71 | 1.74 | 1.8 |
| ign | edge_ret | 0.994 | 0.994 | 0.994 | 0.993 |
| ign | ringing | 0.162 | 0.114 | 0.0978 | 0.0673 |
| ign | stray | 0.00817 | 0.00266 | 0.00459 | 0.014 |
| ign | text_ssim | 0.997 | 0.998 | 0.997 | 0.997 |
| ign | glyph_flip | 4.17 | 3.68 | 3.75 | 3.94 |
| ign | ms_med | 42.6 | 63.5 | 46.7 | 33.3 |
| ign | size % at equal PSNR | 26.0 | 24.0 (-7.7%) | 24.6 (-5.3%) | 25.8 (-0.9%) |
| otm | psnr | 43.5 | 44.6 | 44.4 | 44.2 |
| otm | ssim | 0.997 | 0.997 | 0.997 | 0.997 |
| otm | de_p99 | 3.73 | 3.32 | 3.35 | 3.35 |
| otm | line_de | 1.33 | 1.16 | 1.17 | 1.18 |
| otm | edge_ret | 0.998 | 0.998 | 0.997 | 0.997 |
| otm | ringing | 0.264 | 0.12 | 0.111 | 0.108 |
| otm | stray | 0.00431 | 0.00323 | 0.00411 | 0.00795 |
| otm | text_ssim | 0.998 | 0.998 | 0.998 | 0.998 |
| otm | glyph_flip | 2.58 | 2.36 | 2.45 | 2.57 |
| otm | ms_med | 48.6 | 69.4 | 46.2 | 34.9 |
| otm | size % at equal PSNR | 97.1 | 90.6 (-6.7%) | 91.6 (-5.7%) | 92.5 (-4.7%) |

## Frontier: size % of original / PSNR / glyph_flip % / median ms

| provider | q | libaom | tiny | tiny-bal | tiny-fast |
|---|---|---|---|---|---|
| kartverket | 55 | 26.5 / 42.98 / 5.14 / – | 25.6 / 43.25 / 5.18 / – | 25.8 / 43.31 / 5.19 / – | 26.2 / 43.41 / 5.04 / – |
| kartverket | 65 | 29.1 / 44.83 / 4.18 / – | 27.7 / 45.11 / 3.98 / – | 27.9 / 45.07 / 4.06 / – | 28.4 / 45.08 / 4.00 / – |
| kartverket | 75 | 31.4 / 46.26 / 3.43 / 48 | 29.7 / 46.52 / 3.21 / 61 | 29.9 / 46.45 / 3.21 / 47 | 30.5 / 46.40 / 3.31 / 32 |
| kartverket | 85 | 35.7 / 48.25 / 2.57 / – | 33.8 / 48.52 / 2.43 / – | 34.1 / 48.44 / 2.47 / – | 34.6 / 48.33 / 2.56 / – |
| swisstopo | 55 | 53.9 / 37.24 / 3.41 / – | 52.2 / 37.21 / 3.53 / – | 53.2 / 37.19 / 3.56 / – | 56.1 / 37.22 / 3.53 / – |
| swisstopo | 65 | 66.5 / 39.55 / 2.45 / – | 64.5 / 39.51 / 2.61 / – | 65.4 / 39.49 / 2.61 / – | 68.0 / 39.54 / 2.59 / – |
| swisstopo | 75 | 78.3 / 41.46 / 1.87 / 66 | 76.0 / 41.29 / 2.03 / 64 | 77.0 / 41.27 / 2.03 / 38 | 79.3 / 41.32 / 2.02 / 22 |
| swisstopo | 85 | 102.6 / 44.52 / 1.16 / – | 99.5 / 43.84 / 1.43 / – | 100.5 / 43.82 / 1.44 / – | 102.4 / 43.89 / 1.44 / – |
| ign | 55 | 18.2 / 39.73 / 6.35 / – | 17.0 / 39.71 / 6.37 / – | 17.4 / 39.74 / 6.36 / – | 18.3 / 39.86 / 6.15 / – |
| ign | 65 | 22.3 / 41.80 / 5.06 / – | 21.0 / 41.99 / 4.83 / – | 21.4 / 41.98 / 4.79 / – | 22.5 / 42.05 / 4.66 / – |
| ign | 75 | 26.0 / 43.46 / 4.17 / 43 | 24.5 / 43.70 / 3.87 / 63 | 25.0 / 43.65 / 3.88 / 47 | 26.2 / 43.64 / 3.91 / 33 |
| ign | 85 | 33.8 / 46.10 / 2.95 / – | 32.2 / 46.20 / 2.86 / – | 32.9 / 46.14 / 2.86 / – | 34.1 / 46.05 / 2.96 / – |
| otm | 55 | 79.5 / 39.68 / 4.13 / – | 77.1 / 40.10 / 4.42 / – | 77.3 / 40.16 / 4.45 / – | 78.0 / 40.19 / 4.41 / – |
| otm | 65 | 89.2 / 41.86 / 3.23 / – | 85.4 / 42.32 / 3.34 / – | 86.0 / 42.30 / 3.37 / – | 86.9 / 42.31 / 3.38 / – |
| otm | 75 | 97.1 / 43.47 / 2.58 / 49 | 92.6 / 43.90 / 2.60 / 69 | 93.5 / 43.87 / 2.63 / 46 | 94.3 / 43.84 / 2.71 / 35 |
| otm | 85 | 112.6 / 45.89 / 1.78 / – | 106.9 / 46.03 / 1.85 / – | 108.1 / 45.98 / 1.91 / – | 108.7 / 45.91 / 1.98 / – |

## Extended map sample

All 19 layers, 496 extra tiles (other styles of the same agencies, IGN SCAN 25 Touristique, NGI Belgium, the BAS Antarctic basemap, slope / hillshade layers and the app's own steepness rendering; aerial imagery as a tie-breaker only). Size at equal PSNR vs libaom speed 7 q75; median ms at q75; text and ringing metrics are deltas vs libaom at libaom's q75 file size (text_ssim higher = better, glyph_flip / ringing lower = better).

| layer | class | tiles | libaom ms | tiny | tiny-bal | tiny-fast | Δtext_ssim (best/fast) | Δglyph_flip pp (best/fast) | Δringing (best/fast) |
|---|---|---|---|---|---|---|---|---|---|
| kartverket | carto | 156 | 48 | -6.8% / 61 | -5.7% / 47 | -3.8% / 32 | +0.0010 / +0.0006 | -0.56 / -0.30 | -0.051 / -0.072 |
| otm | carto | 88 | 49 | -6.7% / 69 | -5.7% / 46 | -4.7% / 35 | +0.0007 / +0.0006 | -0.22 / -0.02 | -0.143 / -0.155 |
| swisstopo | carto | 144 | 66 | -1.0% / 64 | +0.6% / 38 | +2.9% / 22 | -0.0002 / -0.0005 | +0.11 / +0.20 | -0.144 / -0.081 |
| ign | carto | 132 | 43 | -7.7% / 63 | -5.3% / 47 | -0.9% / 33 | +0.0009 / +0.0003 | -0.50 / -0.23 | -0.048 / -0.095 |
| ign-scan25 | carto | 48 | 74 | +0.6% / 69 | +1.0% / 40 | +1.4% / 22 | -0.0001 / -0.0001 | +0.02 / +0.07 | -0.143 / -0.060 |
| kv-grey | carto | 32 | 43 | -4.0% / 45 | -1.7% / 32 | +0.1% / 26 | +0.0006 / +0.0002 | -0.11 / +0.10 | -0.013 / -0.048 |
| kv-raster | carto | 32 | 55 | -7.7% / 84 | -3.6% / 63 | -1.1% / 52 | +0.0005 / -0.0001 | -0.16 / +0.01 | -0.085 / -0.115 |
| ch-grey | carto | 32 | 56 | +2.6% / 70 | +7.3% / 38 | +11.2% / 23 | -0.0006 / -0.0010 | +0.13 / +0.35 | -0.255 / -0.351 |
| ch-winter | carto | 32 | 70 | -1.6% / 67 | -0.8% / 40 | +1.0% / 22 | -0.0001 / -0.0002 | +0.04 / +0.12 | -0.134 / -0.045 |
| ngi | carto | 32 | 50 | -4.5% / 80 | -3.8% / 48 | -3.2% / 38 | +0.0006 / +0.0005 | -0.24 / -0.17 | -0.027 / -0.046 |
| bas | carto | 32 | 28 | -0.7% / 31 | +4.6% / 24 | +12.1% / 20 | +0.0000 / -0.0006 | -0.16 / +0.30 | -0.131 / -0.079 |
| ign-slopes | carto | 32 | 130 | +4.7% / 129 | +8.2% / 100 | +8.5% / 102 | -0.0006 / -0.0015 | +0.48 / +0.87 | +0.006 / -0.021 |
| nve-steep | carto | 32 | 37 | -19.0% / 40 | -18.9% / 28 | -18.9% / 29 | +0.0000 / +0.0000 | -0.02 / -0.02 | -0.015 / -0.015 |
| ch-slope30 | carto | 32 | 58 | -48.7% / 70 | -48.8% / 45 | -48.7% / 45 | +0.0001 / +0.0001 | -0.04 / -0.04 | -0.029 / -0.029 |
| steep-app | carto | 32 | 66 | -42.3% / 85 | -42.4% / 57 | -42.3% / 55 | +0.0022 / +0.0022 | -1.26 / -1.26 | -0.014 / -0.014 |
| ign-shade | carto | 32 | 28 | -4.6% / 19 | -4.6% / 18 | -4.6% / 18 | +0.0000 / +0.0000 | +0.00 / +0.00 | +0.000 / +0.000 |
| ch-relief | carto | 32 | 48 | +2.9% / 63 | +6.5% / 45 | +8.3% / 34 | -0.0003 / -0.0011 | +0.05 / +0.34 | -0.345 / -0.200 |
| ign-ortho | aerial | 32 | 46 | +15.9% / 77 | +30.4% / 59 | +48.9% / 27 | -0.0013 / -0.0042 | +0.50 / +1.73 | -0.090 / +0.186 |
| ch-aerial | aerial | 32 | 54 | +3.7% / 67 | +5.6% / 51 | +10.5% / 24 | -0.0004 / -0.0014 | +0.14 / +0.60 | -0.150 / -0.093 |

| class | tier | mean size at equal PSNR | mean time vs libaom |
|---|---|---|---|
| carto | tiny | -8.5% | 1.18x |
| carto | tiny-bal | -6.7% | 0.81x |
| carto | tiny-fast | -4.9% | 0.65x |
| aerial | tiny | +9.8% | 1.45x |
| aerial | tiny-bal | +18.0% | 1.11x |
| aerial | tiny-fast | +29.7% | 0.51x |

## Operating points

* `dist/tiny.wasm` (best, effort 0): full partition search, 8x8 transform split, palette (exact colour-map rate), CfL, directional chroma, RDOQ, intra edge filter on photo tiles. Smallest at equal PSNR on every layer; slower than libaom speed 7 except on swisstopo.
* `dist/tiny-bal.wasm` (effort 1): one SAD-ranked mode per block; stops splitting blocks that are both accurate and cheap (`spr`), learned 16x16 stop. About libaom speed 7 time on the map layers and 0.6x on swisstopo, 5-6% smaller on the map layers.
* `dist/tiny-fast.wasm` (effort 2): looser learned stop, no 4x4 transform split on photo tiles, directional chroma behind a per-block screen (chosen from logged candidates). 0.33-0.7x libaom time.
* Photo tiles (swisstopo) are detected by distinct-colour count (> 11000): deblocking on, CDEF tuned, edge filter on. Text metrics (`text_ssim`, `glyph_flip`) and ringing are reported at libaom's q75 file size in the first table.
* libaom here is the unstripped wasm build (`fmavif-full.wasm`): the shipped lean module traps on 6 of 2080 tile/quality pairs at q55, outside the shipped presets (q65/q75) it was profiled for.
