# Tiny AV1 tile encoder vs libaom (wasm)

Node/V8 wasm, decoded with libavif, 12 stratified tiles per provider, PSNR capped at 60 dB. `tiny` = best-compression tier (effort 0), `tiny-bal` = balanced (effort 1), `tiny-fast` = fast (effort 2); all interpolated to the libaom q75 file size.
`text_ssim` / `glyph_flip`: local SSIM and % of stroke pixels that flip dark/light/background, on stroke-dense regions (labels, numbers).

| provider | metric | libaom q75 | tiny | tiny-bal | tiny-fast |
|---|---|---|---|---|---|
| kartverket | psnr | 45.5 | 46.2 | 46 | 45.8 |
| kartverket | ssim | 0.996 | 0.996 | 0.996 | 0.996 |
| kartverket | de_p99 | 2.95 | 2.66 | 2.73 | 2.8 |
| kartverket | line_de | 1.47 | 1.27 | 1.3 | 1.33 |
| kartverket | edge_ret | 0.989 | 0.992 | 0.993 | 0.992 |
| kartverket | ringing | 0.113 | 0.0744 | 0.0418 | 0.0412 |
| kartverket | stray | 0.0067 | 0.00189 | 0.00229 | 0.00372 |
| kartverket | text_ssim | 0.997 | 0.998 | 0.998 | 0.998 |
| kartverket | glyph_flip | 3.47 | 3.65 | 3.27 | 3.18 |
| kartverket | ms_med | 50.2 | 57.5 | 33.8 | 17.6 |
| kartverket | size % at equal PSNR | 21.3 | 20.0 (-6.5%) | 20.4 (-4.4%) | 20.7 (-2.8%) |
| swisstopo | psnr | 41.5 | 41.3 | 41.2 | 41.2 |
| swisstopo | ssim | 0.995 | 0.995 | 0.995 | 0.995 |
| swisstopo | de_p99 | 4.11 | 4.06 | 4.06 | 4.06 |
| swisstopo | line_de | 1.38 | 1.4 | 1.4 | 1.4 |
| swisstopo | edge_ret | 0.997 | 0.994 | 0.994 | 0.994 |
| swisstopo | ringing | -0.109 | -0.177 | -0.183 | -0.183 |
| swisstopo | stray | 0.00188 | 0.00323 | 0.0025 | 0.0025 |
| swisstopo | text_ssim | 0.997 | 0.996 | 0.996 | 0.996 |
| swisstopo | glyph_flip | 1.69 | 1.78 | 1.81 | 1.81 |
| swisstopo | ms_med | 83.6 | 48.5 | 33.6 | 33.7 |
| swisstopo | size % at equal PSNR | 81.4 | 82.7 (+1.6%) | 83.0 (+1.9%) | 83.0 (+1.9%) |
| ign | psnr | 44.6 | 44.6 | 43.9 | 43.6 |
| ign | ssim | 0.995 | 0.995 | 0.995 | 0.994 |
| ign | de_p99 | 3.7 | 3.71 | 4.01 | 4.11 |
| ign | line_de | 1.59 | 1.62 | 1.74 | 1.79 |
| ign | edge_ret | 0.993 | 0.991 | 0.99 | 0.99 |
| ign | ringing | 0.147 | 0.15 | 0.0884 | 0.103 |
| ign | stray | 0.00504 | 0.00432 | 0.0146 | 0.0298 |
| ign | text_ssim | 0.997 | 0.997 | 0.996 | 0.996 |
| ign | glyph_flip | 4.28 | 4.18 | 4.3 | 4.55 |
| ign | ms_med | 48.3 | 33.4 | 17.9 | 13.3 |
| ign | size % at equal PSNR | 24.7 | 24.5 (-0.7%) | 26.1 (+5.7%) | 27.0 (+9.3%) |
| otm | psnr | 43.6 | 44.1 | 44 | 43.8 |
| otm | ssim | 0.996 | 0.997 | 0.997 | 0.996 |
| otm | de_p99 | 3.89 | 3.53 | 3.58 | 3.58 |
| otm | line_de | 1.2 | 1.11 | 1.14 | 1.16 |
| otm | edge_ret | 0.998 | 0.998 | 0.997 | 0.997 |
| otm | ringing | 0.255 | 0.139 | 0.112 | 0.113 |
| otm | stray | 0.00835 | 0.0116 | 0.00828 | 0.019 |
| otm | text_ssim | 0.998 | 0.998 | 0.998 | 0.998 |
| otm | glyph_flip | 2.27 | 2.24 | 2.31 | 2.4 |
| otm | ms_med | 61.8 | 46.1 | 32 | 24.7 |
| otm | size % at equal PSNR | 114.2 | 111.4 (-2.5%) | 112.2 (-1.7%) | 113.1 (-1.0%) |

## Frontier: size % of original / PSNR / glyph_flip % / median ms

| provider | q | libaom | tiny | tiny-bal | tiny-fast |
|---|---|---|---|---|---|
| kartverket | 55 | 16.5 / 42.09 / 5.11 / 55 | 16.5 / 42.72 / 5.29 / 34 | 16.8 / 42.81 / 5.01 / 20 | 16.9 / 42.74 / 5.00 / 14 |
| kartverket | 65 | 19.0 / 44.02 / 4.15 / 45 | 18.6 / 44.47 / 4.00 / 36 | 18.9 / 44.42 / 3.79 / 32 | 19.1 / 44.35 / 3.90 / 24 |
| kartverket | 75 | 21.3 / 45.47 / 3.47 / 50 | 20.5 / 45.84 / 3.94 / 61 | 20.8 / 45.73 / 3.37 / 34 | 21.0 / 45.62 / 3.24 / 17 |
| kartverket | 85 | 25.3 / 47.37 / 2.49 / 76 | 24.7 / 47.64 / 2.52 / 43 | 25.0 / 47.57 / 2.62 / 32 | 25.3 / 47.46 / 2.48 / 27 |
| swisstopo | 55 | 57.6 / 37.38 / 3.17 / 64 | 59.1 / 37.42 / 3.22 / 43 | 59.4 / 37.40 / 3.27 / 31 | 59.4 / 37.40 / 3.27 / 32 |
| swisstopo | 65 | 70.1 / 39.63 / 2.23 / 80 | 71.7 / 39.77 / 2.22 / 40 | 71.8 / 39.75 / 2.27 / 32 | 71.8 / 39.75 / 2.27 / 33 |
| swisstopo | 75 | 81.4 / 41.49 / 1.69 / 84 | 82.8 / 41.49 / 1.72 / 50 | 82.8 / 41.46 / 1.74 / 34 | 82.8 / 41.46 / 1.74 / 34 |
| swisstopo | 85 | 103.4 / 44.34 / 1.06 / 91 | 104.9 / 44.13 / 1.14 / 46 | 104.8 / 44.09 / 1.13 / 36 | 104.8 / 44.09 / 1.13 / 37 |
| ign | 55 | 17.4 / 40.74 / 6.25 / 41 | 18.4 / 41.29 / 6.06 / 29 | 19.5 / 41.23 / 5.72 / 14 | 19.7 / 41.16 / 6.17 / 11 |
| ign | 65 | 21.2 / 42.92 / 5.28 / 37 | 22.4 / 43.56 / 4.83 / 32 | 23.7 / 43.44 / 4.53 / 17 | 24.0 / 43.31 / 4.66 / 13 |
| ign | 75 | 24.7 / 44.56 / 4.28 / 48 | 25.8 / 45.18 / 3.86 / 34 | 27.0 / 45.00 / 3.77 / 21 | 27.7 / 44.86 / 4.05 / 14 |
| ign | 85 | 31.8 / 47.15 / 3.06 / 58 | 33.1 / 47.49 / 2.95 / 52 | 34.6 / 47.36 / 2.92 / 28 | 35.5 / 47.26 / 2.95 / 19 |
| otm | 55 | 97.1 / 39.95 / 3.66 / 49 | 97.5 / 40.40 / 4.03 / 40 | 98.6 / 40.53 / 3.93 / 24 | 99.2 / 40.49 / 3.94 / 18 |
| otm | 65 | 106.4 / 41.99 / 2.74 / 55 | 106.4 / 42.54 / 2.98 / 51 | 107.3 / 42.56 / 3.02 / 27 | 107.8 / 42.49 / 3.07 / 19 |
| otm | 75 | 114.2 / 43.57 / 2.27 / 62 | 113.2 / 43.95 / 2.29 / 46 | 114.2 / 43.97 / 2.32 / 32 | 114.6 / 43.89 / 2.36 / 25 |
| otm | 85 | 129.5 / 45.90 / 1.55 / 76 | 127.9 / 46.03 / 1.61 / 54 | 128.4 / 46.05 / 1.55 / 43 | 128.9 / 45.98 / 1.59 / 36 |

## Operating points

* `dist/tiny.wasm` (best): full partition search. Smaller than libaom on Kartverket and OpenTopoMap, a few % larger on IGN and swisstopo, about 1.5-1.6x libaom time on the map layers.
* `dist/tiny-fast.wasm` (`-DTINY_FAST`): stops splitting blocks that are already good enough; same time as libaom wasm on the map layers, 1-7% larger than the best tier.
* swisstopo (photo tiles, detected by colour count; deblocking on, CDEF off): 1.4-1.5x faster than libaom wasm, about 5% larger at equal PSNR. ADST (mode default, ~0.5%) and an all-types search (-0.3%) do not explain the gap; libaom's shipped preset gives byte-identical files with rect/AB/1-to-4 partitions and rect transforms disabled, so those are not the cause either.
* Sub-20 ms per tile is not reached by either tier.

## libaom speed presets vs tiny tiers

Size at equal PSNR relative to libaom speed 7 q75 (the shipped preset), and wasm median ms. libaom speeds other than 7 are
measured natively and scaled by the per-provider wasm/native ratio at speed 7. **bold** = on the Pareto frontier (no other point
is both smaller and faster).

| provider | libaom s5 | libaom s6 | libaom s7 | libaom s8 | libaom s9 | tiny | tiny-bal | tiny-fast |
|---|---|---|---|---|---|---|---|---|
| kartverket | **-9.5% / 335** | -4.3% / 124 | +0.0% / 50 | +46.3% / 34 | +125.2% / 21 | **-6.5% / 61** | **-4.4% / 34** | **-2.8% / 17** |
| swisstopo | **-7.7% / 427** | **-5.5% / 189** | **-0.0% / 84** | **+0.4% / 68** | +17.8% / 83 | **+1.6% / 50** | +1.9% / 34 | **+1.9% / 34** |
| ign | **-11.7% / 326** | **-6.0% / 139** | -0.0% / 48 | +23.5% / 28 | +92.3% / 20 | **-0.9% / 34** | **+5.5% / 21** | **+9.1% / 14** |
| otm | **-5.6% / 285** | -0.9% / 141 | +0.0% / 62 | +25.7% / 42 | +53.2% / 43 | **-2.5% / 46** | **-1.8% / 32** | **-1.1% / 25** |
