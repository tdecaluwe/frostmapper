# Tiny AV1 tile encoder vs libaom (wasm)

Node/V8 wasm, decoded with libavif, 12 stratified tiles per provider, PSNR capped at 60 dB. `tiny` = best-compression tier, `tiny-fast` = fast tier; both interpolated to the libaom q75 file size.
`text_ssim` / `glyph_flip`: local SSIM and % of stroke pixels that flip dark/light/background, on stroke-dense regions (labels, numbers).

| provider | metric | libaom q75 | tiny | tiny-fast |
|---|---|---|---|---|
| kartverket | psnr | 45.5 | 46 | 45.7 |
| kartverket | ssim | 0.996 | 0.996 | 0.996 |
| kartverket | de_p99 | 2.95 | 2.74 | 2.81 |
| kartverket | line_de | 1.47 | 1.31 | 1.44 |
| kartverket | edge_ret | 0.989 | 0.993 | 0.993 |
| kartverket | ringing | 0.113 | 0.0641 | 0.0648 |
| kartverket | stray | 0.0067 | 0.00417 | 0.00503 |
| kartverket | text_ssim | 0.997 | 0.998 | 0.998 |
| kartverket | glyph_flip | 3.47 | 3.33 | 3.33 |
| kartverket | ms_med | 42.6 | 69 | 43.2 |
| kartverket | size % at equal PSNR | 21.3 | 20.3 (-4.7%) | 20.9 (-1.9%) |
| swisstopo | psnr | 41.5 | 40.7 | 40.7 |
| swisstopo | ssim | 0.995 | 0.995 | 0.995 |
| swisstopo | de_p99 | 4.11 | 4.42 | 4.42 |
| swisstopo | line_de | 1.38 | 1.53 | 1.52 |
| swisstopo | edge_ret | 0.997 | 0.995 | 0.995 |
| swisstopo | ringing | -0.109 | 0.186 | 0.188 |
| swisstopo | stray | 0.00188 | 0.0807 | 0.0783 |
| swisstopo | text_ssim | 0.997 | 0.996 | 0.996 |
| swisstopo | glyph_flip | 1.69 | 1.92 | 1.92 |
| swisstopo | ms_med | 71.9 | 48.2 | 47.8 |
| swisstopo | size % at equal PSNR | 81.4 | 86.9 (+6.7%) | 86.8 (+6.6%) |
| ign | psnr | 44.6 | 44.3 | 43.6 |
| ign | ssim | 0.995 | 0.995 | 0.994 |
| ign | de_p99 | 3.7 | 3.85 | 4.09 |
| ign | line_de | 1.59 | 1.66 | 1.78 |
| ign | edge_ret | 0.993 | 0.991 | 0.99 |
| ign | ringing | 0.147 | 0.129 | 0.13 |
| ign | stray | 0.00504 | 0.0104 | 0.0262 |
| ign | text_ssim | 0.997 | 0.996 | 0.996 |
| ign | glyph_flip | 4.28 | 4.32 | 4.52 |
| ign | ms_med | 41.2 | 63.5 | 34.9 |
| ign | size % at equal PSNR | 24.7 | 25.3 (+2.5%) | 27.1 (+9.8%) |
| otm | psnr | 43.6 | 44 | 43.8 |
| otm | ssim | 0.996 | 0.997 | 0.996 |
| otm | de_p99 | 3.89 | 3.56 | 3.58 |
| otm | line_de | 1.2 | 1.14 | 1.15 |
| otm | edge_ret | 0.998 | 0.997 | 0.997 |
| otm | ringing | 0.255 | 0.122 | 0.13 |
| otm | stray | 0.00835 | 0.00806 | 0.0106 |
| otm | text_ssim | 0.998 | 0.998 | 0.998 |
| otm | glyph_flip | 2.27 | 2.27 | 2.41 |
| otm | ms_med | 59.4 | 91 | 58.7 |
| otm | size % at equal PSNR | 114.2 | 112.1 (-1.9%) | 113.0 (-1.1%) |

## Frontier: size % of original / PSNR / glyph_flip % / median ms

| provider | q | libaom | tiny | tiny-fast |
|---|---|---|---|---|
| kartverket | 55 | 16.5 / 42.09 / 5.11 / 38 | 16.6 / 42.75 / 5.27 / 55 | 16.8 / 42.60 / 5.14 / 33 |
| kartverket | 65 | 19.0 / 44.02 / 4.15 / 40 | 18.8 / 44.44 / 3.78 / 60 | 19.0 / 44.28 / 3.98 / 37 |
| kartverket | 75 | 21.3 / 45.47 / 3.47 / 43 | 20.8 / 45.77 / 3.44 / 67 | 21.0 / 45.53 / 3.38 / 43 |
| kartverket | 85 | 25.3 / 47.37 / 2.49 / 48 | 25.3 / 47.57 / 2.57 / 80 | 25.8 / 47.38 / 2.62 / 50 |
| swisstopo | 55 | 57.6 / 37.38 / 3.17 / 65 | 61.1 / 37.09 / 3.31 / 46 | 61.1 / 37.09 / 3.31 / 44 |
| swisstopo | 65 | 70.1 / 39.63 / 2.23 / 73 | 73.6 / 39.43 / 2.32 / 46 | 73.5 / 39.43 / 2.32 / 47 |
| swisstopo | 75 | 81.4 / 41.49 / 1.69 / 72 | 84.7 / 41.19 / 1.75 / 49 | 84.6 / 41.19 / 1.75 / 48 |
| swisstopo | 85 | 103.4 / 44.34 / 1.06 / 83 | 107.0 / 44.16 / 1.13 / 55 | 106.9 / 44.16 / 1.13 / 55 |
| ign | 55 | 17.4 / 40.74 / 6.25 / 34 | 18.9 / 41.15 / 5.80 / 54 | 19.5 / 41.00 / 5.89 / 31 |
| ign | 65 | 21.2 / 42.92 / 5.28 / 37 | 22.9 / 43.49 / 4.68 / 60 | 23.8 / 43.22 / 4.59 / 34 |
| ign | 75 | 24.7 / 44.56 / 4.28 / 41 | 26.4 / 45.06 / 3.98 / 67 | 27.6 / 44.77 / 4.28 / 38 |
| ign | 85 | 31.8 / 47.15 / 3.06 / 46 | 34.1 / 47.47 / 2.81 / 76 | 35.7 / 47.17 / 2.86 / 52 |
| otm | 55 | 97.1 / 39.95 / 3.66 / 50 | 98.2 / 40.44 / 4.12 / 77 | 98.7 / 40.33 / 4.15 / 49 |
| otm | 65 | 106.4 / 41.99 / 2.74 / 62 | 106.8 / 42.51 / 3.00 / 91 | 107.5 / 42.45 / 3.04 / 48 |
| otm | 75 | 114.2 / 43.57 / 2.27 / 59 | 113.9 / 43.94 / 2.29 / 91 | 114.4 / 43.86 / 2.39 / 59 |
| otm | 85 | 129.5 / 45.90 / 1.55 / 78 | 128.0 / 45.98 / 1.72 / 104 | 128.8 / 45.91 / 1.65 / 69 |

## Operating points

* `dist/tiny.wasm` (best): searches partitions fully. Smaller than libaom on Kartverket (-4.7%) and OpenTopoMap (-1.9%), +2.5% on IGN, +6.7% on swisstopo, at 1.1-1.6x libaom's time on the map layers.
* `dist/tiny-fast.wasm` (`-DTINY_FAST`, `tiny_effort(1)`): stops splitting blocks that are already good enough. Same time as libaom wasm on map layers, 2-3% larger than the best tier on Kartverket/OpenTopoMap and 7% larger on IGN.
* swisstopo (photo tiles, detected by colour count): both tiers are about 1.5x faster than libaom wasm and 6.7% larger at equal PSNR; the likely cause is missing ADST transforms (libaom's preset picks them by prediction mode). Rect partitions are not the cause: libaom's shipped preset produces byte-identical files with them disabled.
