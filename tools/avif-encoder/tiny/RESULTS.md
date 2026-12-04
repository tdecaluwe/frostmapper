# Tiny AV1 tile encoder vs libaom (wasm)

Node/V8 wasm, decoded with libavif, 12 stratified tiles per provider, PSNR capped at 60 dB. `tiny` = best-compression tier, `tiny-fast` = fast tier; both interpolated to the libaom q75 file size.
`text_ssim` / `glyph_flip`: local SSIM and % of stroke pixels that flip dark/light/background, on stroke-dense regions (labels, numbers).

| provider | metric | libaom q75 | tiny | tiny-fast |
|---|---|---|---|---|
| kartverket | psnr | 45.5 | 46 | 45.7 |
| kartverket | ssim | 0.996 | 0.996 | 0.996 |
| kartverket | de_p99 | 2.95 | 2.72 | 2.81 |
| kartverket | line_de | 1.47 | 1.3 | 1.44 |
| kartverket | edge_ret | 0.989 | 0.991 | 0.993 |
| kartverket | ringing | 0.113 | 0.0615 | 0.065 |
| kartverket | stray | 0.0067 | 0.00242 | 0.00504 |
| kartverket | text_ssim | 0.997 | 0.998 | 0.998 |
| kartverket | glyph_flip | 3.47 | 3.52 | 3.33 |
| kartverket | ms_med | 44.2 | 61.4 | 35.1 |
| kartverket | size % at equal PSNR | 21.3 | 20.3 (-5.0%) | 20.9 (-1.9%) |
| swisstopo | psnr | 41.5 | 40.9 | 40.8 |
| swisstopo | ssim | 0.995 | 0.995 | 0.995 |
| swisstopo | de_p99 | 4.11 | 4.19 | 4.19 |
| swisstopo | line_de | 1.38 | 1.46 | 1.46 |
| swisstopo | edge_ret | 0.997 | 0.996 | 0.995 |
| swisstopo | ringing | -0.109 | 0.142 | 0.15 |
| swisstopo | stray | 0.00188 | 0.0394 | 0.0682 |
| swisstopo | text_ssim | 0.997 | 0.996 | 0.996 |
| swisstopo | glyph_flip | 1.69 | 1.9 | 1.93 |
| swisstopo | ms_med | 73.8 | 50 | 47.3 |
| swisstopo | size % at equal PSNR | 81.4 | 85.6 (+5.2%) | 85.8 (+5.4%) |
| ign | psnr | 44.6 | 44.3 | 43.6 |
| ign | ssim | 0.995 | 0.995 | 0.994 |
| ign | de_p99 | 3.7 | 3.84 | 4.12 |
| ign | line_de | 1.59 | 1.66 | 1.79 |
| ign | edge_ret | 0.993 | 0.99 | 0.99 |
| ign | ringing | 0.147 | 0.126 | 0.138 |
| ign | stray | 0.00504 | 0.00959 | 0.0266 |
| ign | text_ssim | 0.997 | 0.996 | 0.996 |
| ign | glyph_flip | 4.28 | 4.22 | 4.61 |
| ign | ms_med | 39.4 | 57.6 | 29.7 |
| ign | size % at equal PSNR | 24.7 | 25.2 (+1.9%) | 27.2 (+10.1%) |
| otm | psnr | 43.6 | 44 | 43.8 |
| otm | ssim | 0.996 | 0.997 | 0.996 |
| otm | de_p99 | 3.89 | 3.57 | 3.59 |
| otm | line_de | 1.2 | 1.14 | 1.16 |
| otm | edge_ret | 0.998 | 0.997 | 0.997 |
| otm | ringing | 0.255 | 0.124 | 0.136 |
| otm | stray | 0.00835 | 0.0112 | 0.024 |
| otm | text_ssim | 0.998 | 0.998 | 0.998 |
| otm | glyph_flip | 2.27 | 2.28 | 2.39 |
| otm | ms_med | 59.4 | 78.5 | 46.1 |
| otm | size % at equal PSNR | 114.2 | 112.2 (-1.8%) | 113.2 (-0.9%) |

## Frontier: size % of original / PSNR / glyph_flip % / median ms

| provider | q | libaom | tiny | tiny-fast |
|---|---|---|---|---|
| kartverket | 55 | 16.5 / 42.09 / 5.11 / 42 | 16.6 / 42.75 / 5.20 / 49 | 16.8 / 42.60 / 5.09 / 28 |
| kartverket | 65 | 19.0 / 44.02 / 4.15 / 41 | 18.8 / 44.44 / 3.76 / 56 | 19.0 / 44.27 / 3.94 / 33 |
| kartverket | 75 | 21.3 / 45.47 / 3.47 / 44 | 20.7 / 45.79 / 3.67 / 61 | 21.0 / 45.53 / 3.38 / 35 |
| kartverket | 85 | 25.3 / 47.37 / 2.49 / 47 | 25.2 / 47.59 / 2.53 / 66 | 25.8 / 47.38 / 2.69 / 43 |
| swisstopo | 55 | 57.6 / 37.38 / 3.17 / 64 | 60.6 / 37.24 / 3.32 / 44 | 61.1 / 37.25 / 3.29 / 43 |
| swisstopo | 65 | 70.1 / 39.63 / 2.23 / 67 | 73.3 / 39.58 / 2.29 / 49 | 73.5 / 39.59 / 2.33 / 45 |
| swisstopo | 75 | 81.4 / 41.49 / 1.69 / 74 | 84.5 / 41.34 / 1.75 / 51 | 84.6 / 41.33 / 1.77 / 48 |
| swisstopo | 85 | 103.4 / 44.34 / 1.06 / 85 | 106.9 / 44.16 / 1.12 / 56 | 106.9 / 44.15 / 1.14 / 49 |
| ign | 55 | 17.4 / 40.74 / 6.25 / 34 | 18.8 / 41.30 / 5.81 / 49 | 19.6 / 41.03 / 5.88 / 25 |
| ign | 65 | 21.2 / 42.92 / 5.28 / 40 | 22.9 / 43.52 / 4.45 / 55 | 23.9 / 43.25 / 4.74 / 29 |
| ign | 75 | 24.7 / 44.56 / 4.28 / 39 | 26.4 / 45.11 / 4.01 / 60 | 27.7 / 44.78 / 4.09 / 32 |
| ign | 85 | 31.8 / 47.15 / 3.06 / 49 | 34.0 / 47.47 / 2.92 / 71 | 35.8 / 47.18 / 3.00 / 40 |
| otm | 55 | 97.1 / 39.95 / 3.66 / 51 | 98.3 / 40.41 / 3.98 / 74 | 98.8 / 40.32 / 4.02 / 38 |
| otm | 65 | 106.4 / 41.99 / 2.74 / 55 | 107.2 / 42.52 / 2.98 / 71 | 107.7 / 42.45 / 3.06 / 39 |
| otm | 75 | 114.2 / 43.57 / 2.27 / 59 | 113.8 / 43.91 / 2.30 / 78 | 114.4 / 43.83 / 2.38 / 46 |
| otm | 85 | 129.5 / 45.90 / 1.55 / 72 | 128.3 / 45.98 / 1.72 / 89 | 129.0 / 45.90 / 1.67 / 58 |

## Operating points

* `dist/tiny.wasm` (best): full partition search. Smaller than libaom on Kartverket and OpenTopoMap, a few % larger on IGN and swisstopo, about 1.5-1.6x libaom time on the map layers.
* `dist/tiny-fast.wasm` (`-DTINY_FAST`): stops splitting blocks that are already good enough; same time as libaom wasm on the map layers, 1-7% larger than the best tier.
* swisstopo (photo tiles, detected by colour count; deblocking on, CDEF off): 1.4-1.5x faster than libaom wasm, about 5% larger at equal PSNR. ADST (mode default, ~0.5%) and an all-types search (-0.3%) do not explain the gap; libaom's shipped preset gives byte-identical files with rect/AB/1-to-4 partitions and rect transforms disabled, so those are not the cause either.
* Sub-20 ms per tile is not reached by either tier.
