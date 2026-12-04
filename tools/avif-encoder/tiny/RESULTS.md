# Tiny AV1 tile encoder vs libaom (wasm)

Node/V8 wasm, decoded with libavif, 12 stratified tiles per provider, PSNR capped at 60 dB. `tiny` = best-compression tier, `tiny-fast` = fast tier; both interpolated to the libaom q75 file size.
`text_ssim` / `glyph_flip`: local SSIM and % of stroke pixels that flip dark/light/background, on stroke-dense regions (labels, numbers).

| provider | metric | libaom q75 | tiny | tiny-fast |
|---|---|---|---|---|
| kartverket | psnr | 45.5 | 46.2 | 45.8 |
| kartverket | ssim | 0.996 | 0.996 | 0.996 |
| kartverket | de_p99 | 2.95 | 2.68 | 2.8 |
| kartverket | line_de | 1.47 | 1.29 | 1.44 |
| kartverket | edge_ret | 0.989 | 0.991 | 0.991 |
| kartverket | ringing | 0.113 | 0.0651 | 0.0665 |
| kartverket | stray | 0.0067 | 0.0042 | 0.00528 |
| kartverket | text_ssim | 0.997 | 0.998 | 0.998 |
| kartverket | glyph_flip | 3.47 | 3.31 | 3.17 |
| kartverket | ms_med | 43.7 | 62.3 | 22.9 |
| kartverket | size % at equal PSNR | 21.3 | 19.9 (-6.7%) | 20.7 (-3.0%) |
| swisstopo | psnr | 41.5 | 41.1 | 40.7 |
| swisstopo | ssim | 0.995 | 0.995 | 0.995 |
| swisstopo | de_p99 | 4.11 | 4.16 | 4.26 |
| swisstopo | line_de | 1.38 | 1.45 | 1.48 |
| swisstopo | edge_ret | 0.997 | 0.994 | 0.994 |
| swisstopo | ringing | -0.109 | -0.14 | -0.0359 |
| swisstopo | stray | 0.00188 | 0.0057 | 0.035 |
| swisstopo | text_ssim | 0.997 | 0.996 | 0.996 |
| swisstopo | glyph_flip | 1.69 | 1.81 | 1.98 |
| swisstopo | ms_med | 71.9 | 46.9 | 23.5 |
| swisstopo | size % at equal PSNR | 81.4 | 83.9 (+3.1%) | 86.5 (+6.3%) |
| ign | psnr | 44.6 | 44.5 | 43.6 |
| ign | ssim | 0.995 | 0.995 | 0.994 |
| ign | de_p99 | 3.7 | 3.76 | 4.15 |
| ign | line_de | 1.59 | 1.64 | 1.8 |
| ign | edge_ret | 0.993 | 0.99 | 0.991 |
| ign | ringing | 0.147 | 0.126 | 0.13 |
| ign | stray | 0.00504 | 0.00867 | 0.0285 |
| ign | text_ssim | 0.997 | 0.996 | 0.996 |
| ign | glyph_flip | 4.28 | 4.19 | 4.53 |
| ign | ms_med | 40.4 | 56.3 | 18.8 |
| ign | size % at equal PSNR | 24.7 | 24.8 (+0.6%) | 27.1 (+9.8%) |
| otm | psnr | 43.6 | 44.1 | 43.9 |
| otm | ssim | 0.996 | 0.997 | 0.996 |
| otm | de_p99 | 3.89 | 3.53 | 3.57 |
| otm | line_de | 1.2 | 1.12 | 1.14 |
| otm | edge_ret | 0.998 | 0.997 | 0.996 |
| otm | ringing | 0.255 | 0.13 | 0.144 |
| otm | stray | 0.00835 | 0.0153 | 0.0176 |
| otm | text_ssim | 0.998 | 0.998 | 0.998 |
| otm | glyph_flip | 2.27 | 2.22 | 2.43 |
| otm | ms_med | 62.1 | 73.8 | 25 |
| otm | size % at equal PSNR | 114.2 | 111.3 (-2.6%) | 112.6 (-1.4%) |

## Frontier: size % of original / PSNR / glyph_flip % / median ms

| provider | q | libaom | tiny | tiny-fast |
|---|---|---|---|---|
| kartverket | 55 | 16.5 / 42.09 / 5.11 / 38 | 16.2 / 42.75 / 4.85 / 49 | 16.7 / 42.63 / 5.06 / 18 |
| kartverket | 65 | 19.0 / 44.02 / 4.15 / 41 | 18.3 / 44.43 / 3.65 / 56 | 18.8 / 44.26 / 3.94 / 20 |
| kartverket | 75 | 21.3 / 45.47 / 3.47 / 44 | 20.4 / 45.79 / 3.52 / 61 | 20.9 / 45.57 / 3.23 / 22 |
| kartverket | 85 | 25.3 / 47.37 / 2.49 / 48 | 24.9 / 47.58 / 2.50 / 69 | 25.5 / 47.45 / 2.64 / 30 |
| swisstopo | 55 | 57.6 / 37.38 / 3.17 / 63 | 60.6 / 37.42 / 3.18 / 42 | 61.5 / 37.26 / 3.30 / 21 |
| swisstopo | 65 | 70.1 / 39.63 / 2.23 / 72 | 73.2 / 39.81 / 2.20 / 43 | 74.2 / 39.63 / 2.34 / 23 |
| swisstopo | 75 | 81.4 / 41.49 / 1.69 / 72 | 84.2 / 41.54 / 1.68 / 48 | 85.7 / 41.38 / 1.76 / 24 |
| swisstopo | 85 | 103.4 / 44.34 / 1.06 / 82 | 106.1 / 44.18 / 1.10 / 49 | 108.8 / 44.08 / 1.17 / 26 |
| ign | 55 | 17.4 / 40.74 / 6.25 / 39 | 18.4 / 41.32 / 5.59 / 47 | 19.5 / 41.11 / 5.85 / 16 |
| ign | 65 | 21.2 / 42.92 / 5.28 / 41 | 22.5 / 43.53 / 4.59 / 53 | 24.0 / 43.28 / 4.63 / 18 |
| ign | 75 | 24.7 / 44.56 / 4.28 / 40 | 26.1 / 45.09 / 3.94 / 58 | 27.7 / 44.81 / 4.13 / 22 |
| ign | 85 | 31.8 / 47.15 / 3.06 / 45 | 33.6 / 47.47 / 2.91 / 71 | 35.7 / 47.21 / 3.05 / 25 |
| otm | 55 | 97.1 / 39.95 / 3.66 / 50 | 97.0 / 40.39 / 4.08 / 59 | 98.4 / 40.42 / 4.38 / 20 |
| otm | 65 | 106.4 / 41.99 / 2.74 / 55 | 106.0 / 42.50 / 3.02 / 64 | 106.9 / 42.46 / 3.29 / 22 |
| otm | 75 | 114.2 / 43.57 / 2.27 / 62 | 112.9 / 43.90 / 2.27 / 73 | 114.0 / 43.85 / 2.44 / 25 |
| otm | 85 | 129.5 / 45.90 / 1.55 / 70 | 127.8 / 45.98 / 1.70 / 80 | 130.6 / 45.99 / 1.75 / 37 |

## Operating points

* `dist/tiny.wasm` (best): full partition search. Smaller than libaom on Kartverket and OpenTopoMap, a few % larger on IGN and swisstopo, about 1.5-1.6x libaom time on the map layers.
* `dist/tiny-fast.wasm` (`-DTINY_FAST`): stops splitting blocks that are already good enough; same time as libaom wasm on the map layers, 1-7% larger than the best tier.
* swisstopo (photo tiles, detected by colour count; deblocking on, CDEF off): 1.4-1.5x faster than libaom wasm, about 5% larger at equal PSNR. ADST (mode default, ~0.5%) and an all-types search (-0.3%) do not explain the gap; libaom's shipped preset gives byte-identical files with rect/AB/1-to-4 partitions and rect transforms disabled, so those are not the cause either.
* Sub-20 ms per tile is not reached by either tier.
