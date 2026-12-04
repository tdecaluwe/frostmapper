# Tiny AV1 tile encoder vs libaom (wasm)

Node/V8 wasm, decoded with libavif, 12 stratified tiles per provider, PSNR capped at 60 dB. `tiny` = best-compression tier, `tiny-fast` = fast tier; both interpolated to the libaom q75 file size.
`text_ssim` / `glyph_flip`: local SSIM and % of stroke pixels that flip dark/light/background, on stroke-dense regions (labels, numbers).

| provider | metric | libaom q75 | tiny | tiny-fast |
|---|---|---|---|---|
| kartverket | psnr | 45.5 | 46 | 45.7 |
| kartverket | ssim | 0.996 | 0.996 | 0.996 |
| kartverket | de_p99 | 2.95 | 2.73 | 2.81 |
| kartverket | line_de | 1.47 | 1.3 | 1.44 |
| kartverket | edge_ret | 0.989 | 0.991 | 0.991 |
| kartverket | ringing | 0.113 | 0.0616 | 0.0634 |
| kartverket | stray | 0.0067 | 0.00242 | 0.00502 |
| kartverket | text_ssim | 0.997 | 0.998 | 0.998 |
| kartverket | glyph_flip | 3.47 | 3.49 | 3.37 |
| kartverket | ms_med | 43.8 | 70.7 | 43.1 |
| kartverket | size % at equal PSNR | 21.3 | 20.3 (-5.0%) | 20.9 (-2.1%) |
| swisstopo | psnr | 41.5 | 40.9 | 40.9 |
| swisstopo | ssim | 0.995 | 0.995 | 0.995 |
| swisstopo | de_p99 | 4.11 | 4.18 | 4.18 |
| swisstopo | line_de | 1.38 | 1.46 | 1.46 |
| swisstopo | edge_ret | 0.997 | 0.995 | 0.995 |
| swisstopo | ringing | -0.109 | 0.141 | 0.141 |
| swisstopo | stray | 0.00188 | 0.0536 | 0.0516 |
| swisstopo | text_ssim | 0.997 | 0.996 | 0.996 |
| swisstopo | glyph_flip | 1.69 | 1.89 | 1.9 |
| swisstopo | ms_med | 80.1 | 54.5 | 56.1 |
| swisstopo | size % at equal PSNR | 81.4 | 85.6 (+5.2%) | 85.5 (+5.1%) |
| ign | psnr | 44.6 | 44.4 | 43.6 |
| ign | ssim | 0.995 | 0.995 | 0.994 |
| ign | de_p99 | 3.7 | 3.82 | 4.1 |
| ign | line_de | 1.59 | 1.65 | 1.78 |
| ign | edge_ret | 0.993 | 0.991 | 0.99 |
| ign | ringing | 0.147 | 0.127 | 0.136 |
| ign | stray | 0.00504 | 0.00907 | 0.0268 |
| ign | text_ssim | 0.997 | 0.996 | 0.996 |
| ign | glyph_flip | 4.28 | 4.24 | 4.64 |
| ign | ms_med | 39.8 | 67.5 | 36 |
| ign | size % at equal PSNR | 24.7 | 25.1 (+1.8%) | 26.9 (+9.1%) |
| otm | psnr | 43.6 | 44 | 43.8 |
| otm | ssim | 0.996 | 0.997 | 0.996 |
| otm | de_p99 | 3.89 | 3.57 | 3.58 |
| otm | line_de | 1.2 | 1.14 | 1.15 |
| otm | edge_ret | 0.998 | 0.997 | 0.997 |
| otm | ringing | 0.255 | 0.119 | 0.127 |
| otm | stray | 0.00835 | 0.0115 | 0.0101 |
| otm | text_ssim | 0.998 | 0.998 | 0.998 |
| otm | glyph_flip | 2.27 | 2.23 | 2.39 |
| otm | ms_med | 58.7 | 94.9 | 59.5 |
| otm | size % at equal PSNR | 114.2 | 112.0 (-1.9%) | 113.0 (-1.1%) |

## Frontier: size % of original / PSNR / glyph_flip % / median ms

| provider | q | libaom | tiny | tiny-fast |
|---|---|---|---|---|
| kartverket | 55 | 16.5 / 42.09 / 5.11 / 38 | 16.6 / 42.75 / 5.20 / 57 | 16.8 / 42.61 / 5.08 / 38 |
| kartverket | 65 | 19.0 / 44.02 / 4.15 / 40 | 18.8 / 44.44 / 3.77 / 62 | 19.0 / 44.26 / 3.99 / 39 |
| kartverket | 75 | 21.3 / 45.47 / 3.47 / 44 | 20.7 / 45.79 / 3.66 / 70 | 21.0 / 45.57 / 3.44 / 42 |
| kartverket | 85 | 25.3 / 47.37 / 2.49 / 48 | 25.2 / 47.59 / 2.41 / 76 | 25.7 / 47.39 / 2.53 / 52 |
| swisstopo | 55 | 57.6 / 37.38 / 3.17 / 64 | 60.6 / 37.24 / 3.33 / 52 | 60.5 / 37.23 / 3.35 / 49 |
| swisstopo | 65 | 70.1 / 39.63 / 2.23 / 69 | 73.3 / 39.59 / 2.28 / 55 | 73.2 / 39.59 / 2.29 / 52 |
| swisstopo | 75 | 81.4 / 41.49 / 1.69 / 80 | 84.4 / 41.34 / 1.75 / 54 | 84.3 / 41.34 / 1.77 / 58 |
| swisstopo | 85 | 103.4 / 44.34 / 1.06 / 84 | 106.9 / 44.15 / 1.13 / 60 | 106.7 / 44.15 / 1.13 / 58 |
| ign | 55 | 17.4 / 40.74 / 6.25 / 34 | 18.8 / 41.28 / 5.85 / 64 | 19.4 / 40.98 / 5.83 / 32 |
| ign | 65 | 21.2 / 42.92 / 5.28 / 37 | 22.8 / 43.51 / 4.42 / 64 | 23.7 / 43.20 / 4.79 / 35 |
| ign | 75 | 24.7 / 44.56 / 4.28 / 40 | 26.3 / 45.10 / 4.08 / 71 | 27.5 / 44.80 / 4.22 / 39 |
| ign | 85 | 31.8 / 47.15 / 3.06 / 47 | 34.0 / 47.48 / 2.93 / 79 | 35.6 / 47.17 / 2.97 / 53 |
| otm | 55 | 97.1 / 39.95 / 3.66 / 55 | 98.1 / 40.42 / 4.10 / 83 | 98.6 / 40.33 / 4.12 / 47 |
| otm | 65 | 106.4 / 41.99 / 2.74 / 55 | 106.8 / 42.50 / 3.02 / 93 | 107.5 / 42.45 / 3.05 / 52 |
| otm | 75 | 114.2 / 43.57 / 2.27 / 59 | 113.8 / 43.95 / 2.25 / 94 | 114.4 / 43.86 / 2.38 / 60 |
| otm | 85 | 129.5 / 45.90 / 1.55 / 77 | 128.0 / 45.98 / 1.70 / 114 | 128.8 / 45.91 / 1.65 / 76 |

## Operating points

* `dist/tiny.wasm` (best): full partition search. Smaller than libaom on Kartverket and OpenTopoMap, a few % larger on IGN and swisstopo, about 1.5-1.6x libaom time on the map layers.
* `dist/tiny-fast.wasm` (`-DTINY_FAST`): stops splitting blocks that are already good enough; same time as libaom wasm on the map layers, 1-7% larger than the best tier.
* swisstopo (photo tiles, detected by colour count; deblocking on, CDEF off): 1.4-1.5x faster than libaom wasm, about 5% larger at equal PSNR. ADST (mode default, ~0.5%) and an all-types search (-0.3%) do not explain the gap; libaom's shipped preset gives byte-identical files with rect/AB/1-to-4 partitions and rect transforms disabled, so those are not the cause either.
* Sub-20 ms per tile is not reached by either tier.
