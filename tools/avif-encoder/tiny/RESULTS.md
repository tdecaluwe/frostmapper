# Tiny AV1 tile encoder vs libaom (wasm)

Node/V8 wasm, decoded with libavif, 12 stratified tiles per provider, PSNR capped at 60 dB. `tiny` = best-compression tier (effort 0), `tiny-bal` = balanced (effort 1), `tiny-fast` = fast (effort 2); all interpolated to the libaom q75 file size.
`text_ssim` / `glyph_flip`: local SSIM and % of stroke pixels that flip dark/light/background, on stroke-dense regions (labels, numbers).

| provider | metric | libaom q75 | tiny | tiny-bal | tiny-fast |
|---|---|---|---|---|---|
| kartverket | psnr | 45.5 | 46.1 | 45.9 | 45.8 |
| kartverket | ssim | 0.996 | 0.996 | 0.996 | 0.996 |
| kartverket | de_p99 | 2.95 | 2.7 | 2.76 | 2.8 |
| kartverket | line_de | 1.47 | 1.29 | 1.31 | 1.33 |
| kartverket | edge_ret | 0.989 | 0.991 | 0.993 | 0.992 |
| kartverket | ringing | 0.113 | 0.0615 | 0.0402 | 0.0418 |
| kartverket | stray | 0.0067 | 0.00418 | 0.00288 | 0.00389 |
| kartverket | text_ssim | 0.997 | 0.998 | 0.998 | 0.998 |
| kartverket | glyph_flip | 3.47 | 3.36 | 3.15 | 3.15 |
| kartverket | ms_med | 43.2 | 29.8 | 21.1 | 17.1 |
| kartverket | size % at equal PSNR | 21.3 | 20.1 (-5.9%) | 20.5 (-4.1%) | 20.7 (-2.9%) |
| swisstopo | psnr | 41.5 | 41.1 | 41 | 41 |
| swisstopo | ssim | 0.995 | 0.995 | 0.995 | 0.995 |
| swisstopo | de_p99 | 4.11 | 4.15 | 4.18 | 4.18 |
| swisstopo | line_de | 1.38 | 1.44 | 1.45 | 1.45 |
| swisstopo | edge_ret | 0.997 | 0.993 | 0.993 | 0.993 |
| swisstopo | ringing | -0.109 | -0.137 | -0.125 | -0.125 |
| swisstopo | stray | 0.00188 | 0.00268 | 0.0109 | 0.0109 |
| swisstopo | text_ssim | 0.997 | 0.996 | 0.996 | 0.996 |
| swisstopo | glyph_flip | 1.69 | 1.81 | 1.83 | 1.83 |
| swisstopo | ms_med | 72.9 | 29.5 | 21.8 | 22.2 |
| swisstopo | size % at equal PSNR | 81.4 | 83.8 (+3.0%) | 84.3 (+3.6%) | 84.3 (+3.6%) |
| ign | psnr | 44.6 | 44.4 | 43.8 | 43.6 |
| ign | ssim | 0.995 | 0.995 | 0.994 | 0.994 |
| ign | de_p99 | 3.7 | 3.8 | 4.05 | 4.11 |
| ign | line_de | 1.59 | 1.65 | 1.75 | 1.8 |
| ign | edge_ret | 0.993 | 0.991 | 0.99 | 0.99 |
| ign | ringing | 0.147 | 0.133 | 0.0919 | 0.104 |
| ign | stray | 0.00504 | 0.00881 | 0.0196 | 0.0318 |
| ign | text_ssim | 0.997 | 0.996 | 0.996 | 0.996 |
| ign | glyph_flip | 4.28 | 4.24 | 4.54 | 4.6 |
| ign | ms_med | 39.8 | 26.5 | 16.2 | 13.3 |
| ign | size % at equal PSNR | 24.7 | 25.0 (+1.4%) | 26.4 (+7.0%) | 27.0 (+9.4%) |
| otm | psnr | 43.6 | 44 | 43.9 | 43.8 |
| otm | ssim | 0.996 | 0.997 | 0.997 | 0.996 |
| otm | de_p99 | 3.89 | 3.55 | 3.59 | 3.58 |
| otm | line_de | 1.2 | 1.13 | 1.15 | 1.16 |
| otm | edge_ret | 0.998 | 0.997 | 0.997 | 0.997 |
| otm | ringing | 0.255 | 0.124 | 0.101 | 0.106 |
| otm | stray | 0.00835 | 0.0116 | 0.0162 | 0.0135 |
| otm | text_ssim | 0.998 | 0.998 | 0.998 | 0.998 |
| otm | glyph_flip | 2.27 | 2.27 | 2.32 | 2.38 |
| otm | ms_med | 58.3 | 37 | 27.6 | 21.3 |
| otm | size % at equal PSNR | 114.2 | 111.7 (-2.2%) | 112.5 (-1.5%) | 112.9 (-1.2%) |

## Frontier: size % of original / PSNR / glyph_flip % / median ms

| provider | q | libaom | tiny | tiny-bal | tiny-fast |
|---|---|---|---|---|---|
| kartverket | 55 | 16.5 / 42.09 / 5.11 / 41 | 16.5 / 42.76 / 5.03 / 24 | 16.8 / 42.80 / 5.00 / 16 | 16.8 / 42.74 / 4.99 / 13 |
| kartverket | 65 | 19.0 / 44.02 / 4.15 / 41 | 18.6 / 44.45 / 3.78 / 27 | 18.9 / 44.40 / 3.77 / 18 | 19.0 / 44.34 / 3.90 / 17 |
| kartverket | 75 | 21.3 / 45.47 / 3.47 / 43 | 20.6 / 45.83 / 3.57 / 29 | 20.8 / 45.69 / 3.25 / 20 | 20.9 / 45.61 / 3.24 / 16 |
| kartverket | 85 | 25.3 / 47.37 / 2.49 / 49 | 25.0 / 47.60 / 2.38 / 33 | 25.2 / 47.54 / 2.46 / 27 | 25.3 / 47.43 / 2.30 / 23 |
| swisstopo | 55 | 57.6 / 37.38 / 3.17 / 64 | 60.6 / 37.42 / 3.21 / 23 | 61.1 / 37.40 / 3.23 / 19 | 61.1 / 37.40 / 3.23 / 20 |
| swisstopo | 65 | 70.1 / 39.63 / 2.23 / 67 | 73.2 / 39.80 / 2.21 / 28 | 73.5 / 39.78 / 2.22 / 21 | 73.5 / 39.78 / 2.22 / 22 |
| swisstopo | 75 | 81.4 / 41.49 / 1.69 / 73 | 84.2 / 41.54 / 1.68 / 30 | 84.5 / 41.51 / 1.68 / 22 | 84.5 / 41.51 / 1.68 / 22 |
| swisstopo | 85 | 103.4 / 44.34 / 1.06 / 87 | 106.0 / 44.17 / 1.10 / 29 | 106.2 / 44.15 / 1.12 / 24 | 106.2 / 44.15 / 1.12 / 24 |
| ign | 55 | 17.4 / 40.74 / 6.25 / 34 | 18.6 / 41.26 / 6.04 / 22 | 19.6 / 41.22 / 5.80 / 13 | 19.7 / 41.16 / 6.18 / 12 |
| ign | 65 | 21.2 / 42.92 / 5.28 / 37 | 22.9 / 43.55 / 4.49 / 25 | 23.9 / 43.43 / 4.76 / 16 | 24.0 / 43.31 / 4.70 / 13 |
| ign | 75 | 24.7 / 44.56 / 4.28 / 40 | 26.3 / 45.13 / 4.02 / 28 | 27.3 / 44.96 / 3.82 / 19 | 27.7 / 44.85 / 4.12 / 16 |
| ign | 85 | 31.8 / 47.15 / 3.06 / 46 | 33.6 / 47.45 / 3.04 / 39 | 35.1 / 47.31 / 2.92 / 24 | 35.6 / 47.23 / 2.96 / 18 |
| otm | 55 | 97.1 / 39.95 / 3.66 / 49 | 97.9 / 40.41 / 3.99 / 30 | 98.6 / 40.50 / 3.92 / 21 | 98.7 / 40.47 / 3.94 / 15 |
| otm | 65 | 106.4 / 41.99 / 2.74 / 62 | 106.7 / 42.51 / 3.03 / 35 | 107.3 / 42.52 / 3.04 / 24 | 107.4 / 42.48 / 3.10 / 18 |
| otm | 75 | 114.2 / 43.57 / 2.27 / 58 | 113.3 / 43.90 / 2.31 / 37 | 114.2 / 43.92 / 2.32 / 28 | 114.3 / 43.86 / 2.37 / 21 |
| otm | 85 | 129.5 / 45.90 / 1.55 / 70 | 128.0 / 45.97 / 1.65 / 43 | 128.5 / 45.98 / 1.58 / 40 | 128.7 / 45.93 / 1.62 / 28 |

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
| kartverket | **-9.5% / 288** | -4.3% / 105 | +0.0% / 43 | +46.3% / 25 | +125.2% / 17 | **-6.0% / 29** | **-4.1% / 20** | **-3.0% / 16** |
| swisstopo | **-7.7% / 402** | **-5.5% / 173** | **-0.0% / 73** | **+0.4% / 63** | +17.8% / 77 | **+3.0% / 30** | **+3.6% / 22** | +3.6% / 22 |
| ign | **-11.7% / 261** | **-6.0% / 109** | **-0.0% / 40** | +23.5% / 24 | +92.3% / 17 | **+1.1% / 28** | **+6.8% / 19** | **+9.3% / 16** |
| otm | **-5.6% / 301** | -0.9% / 142 | +0.0% / 58 | +25.7% / 45 | +53.2% / 42 | **-2.2% / 37** | **-1.6% / 28** | **-1.2% / 21** |
