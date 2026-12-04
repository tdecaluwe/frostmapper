# Tiny AV1 tile encoder vs libaom (wasm)

Node/V8 wasm, decoded with libavif, 12 stratified tiles per provider, PSNR capped at 60 dB. `tiny` = best-compression tier (effort 0), `tiny-bal` = balanced (effort 1), `tiny-fast` = fast (effort 2); all interpolated to the libaom q75 file size.
`text_ssim` / `glyph_flip`: local SSIM and % of stroke pixels that flip dark/light/background, on stroke-dense regions (labels, numbers).

| provider | metric | libaom q75 | tiny | tiny-bal | tiny-fast |
|---|---|---|---|---|---|
| kartverket | psnr | 45.5 | 46.2 | 46.1 | 45.8 |
| kartverket | ssim | 0.996 | 0.996 | 0.996 | 0.996 |
| kartverket | de_p99 | 2.95 | 2.66 | 2.71 | 2.8 |
| kartverket | line_de | 1.47 | 1.27 | 1.3 | 1.33 |
| kartverket | edge_ret | 0.989 | 0.992 | 0.992 | 0.992 |
| kartverket | ringing | 0.113 | 0.0744 | 0.0549 | 0.0412 |
| kartverket | stray | 0.0067 | 0.00189 | 0.00215 | 0.00372 |
| kartverket | text_ssim | 0.997 | 0.998 | 0.998 | 0.998 |
| kartverket | glyph_flip | 3.47 | 3.65 | 3.27 | 3.18 |
| kartverket | ms_med | 44 | 37.7 | 30.2 | 17.7 |
| kartverket | size % at equal PSNR | 21.3 | 20.0 (-6.5%) | 20.2 (-5.2%) | 20.7 (-2.8%) |
| swisstopo | psnr | 41.5 | 41.3 | 41.2 | 41.1 |
| swisstopo | ssim | 0.995 | 0.995 | 0.995 | 0.995 |
| swisstopo | de_p99 | 4.11 | 4.06 | 4.06 | 4.16 |
| swisstopo | line_de | 1.38 | 1.4 | 1.4 | 1.44 |
| swisstopo | edge_ret | 0.997 | 0.994 | 0.994 | 0.993 |
| swisstopo | ringing | -0.109 | -0.177 | -0.183 | -0.122 |
| swisstopo | stray | 0.00188 | 0.00323 | 0.0025 | 0.00847 |
| swisstopo | text_ssim | 0.997 | 0.996 | 0.996 | 0.996 |
| swisstopo | glyph_flip | 1.69 | 1.78 | 1.81 | 1.84 |
| swisstopo | ms_med | 73.4 | 41.7 | 33.6 | 24.9 |
| swisstopo | size % at equal PSNR | 81.4 | 82.7 (+1.6%) | 83.0 (+1.9%) | 84.0 (+3.2%) |
| ign | psnr | 44.6 | 44.6 | 44.2 | 43.6 |
| ign | ssim | 0.995 | 0.995 | 0.995 | 0.994 |
| ign | de_p99 | 3.7 | 3.71 | 3.89 | 4.11 |
| ign | line_de | 1.59 | 1.62 | 1.68 | 1.79 |
| ign | edge_ret | 0.993 | 0.991 | 0.99 | 0.99 |
| ign | ringing | 0.147 | 0.15 | 0.113 | 0.103 |
| ign | stray | 0.00504 | 0.00432 | 0.0113 | 0.0298 |
| ign | text_ssim | 0.997 | 0.997 | 0.996 | 0.996 |
| ign | glyph_flip | 4.28 | 4.18 | 4.44 | 4.55 |
| ign | ms_med | 43.2 | 33.8 | 30.9 | 19.5 |
| ign | size % at equal PSNR | 24.7 | 24.5 (-0.7%) | 25.6 (+3.5%) | 27.0 (+9.3%) |
| otm | psnr | 43.6 | 44.1 | 44 | 43.8 |
| otm | ssim | 0.996 | 0.997 | 0.997 | 0.996 |
| otm | de_p99 | 3.89 | 3.53 | 3.56 | 3.58 |
| otm | line_de | 1.2 | 1.11 | 1.13 | 1.16 |
| otm | edge_ret | 0.998 | 0.998 | 0.997 | 0.997 |
| otm | ringing | 0.255 | 0.139 | 0.121 | 0.113 |
| otm | stray | 0.00835 | 0.0116 | 0.00776 | 0.019 |
| otm | text_ssim | 0.998 | 0.998 | 0.998 | 0.998 |
| otm | glyph_flip | 2.27 | 2.24 | 2.34 | 2.4 |
| otm | ms_med | 59.8 | 47.4 | 38.1 | 23.5 |
| otm | size % at equal PSNR | 114.2 | 111.4 (-2.5%) | 111.7 (-2.2%) | 113.1 (-1.0%) |

## Frontier: size % of original / PSNR / glyph_flip % / median ms

| provider | q | libaom | tiny | tiny-bal | tiny-fast |
|---|---|---|---|---|---|
| kartverket | 55 | 16.5 / 42.09 / 5.11 / 37 | 16.5 / 42.72 / 5.29 / 34 | 16.6 / 42.75 / 5.17 / 23 | 16.9 / 42.74 / 5.00 / 14 |
| kartverket | 65 | 19.0 / 44.02 / 4.15 / 44 | 18.6 / 44.47 / 4.00 / 45 | 18.6 / 44.41 / 3.90 / 26 | 19.1 / 44.35 / 3.90 / 16 |
| kartverket | 75 | 21.3 / 45.47 / 3.47 / 44 | 20.5 / 45.84 / 3.94 / 37 | 20.6 / 45.74 / 3.41 / 29 | 21.0 / 45.62 / 3.24 / 17 |
| kartverket | 85 | 25.3 / 47.37 / 2.49 / 48 | 24.7 / 47.64 / 2.52 / 42 | 24.9 / 47.58 / 2.59 / 39 | 25.3 / 47.46 / 2.48 / 23 |
| swisstopo | 55 | 57.6 / 37.38 / 3.17 / 67 | 59.1 / 37.42 / 3.22 / 37 | 59.4 / 37.40 / 3.27 / 31 | 61.0 / 37.42 / 3.20 / 27 |
| swisstopo | 65 | 70.1 / 39.63 / 2.23 / 113 | 71.7 / 39.77 / 2.22 / 40 | 71.8 / 39.75 / 2.27 / 33 | 73.2 / 39.79 / 2.24 / 23 |
| swisstopo | 75 | 81.4 / 41.49 / 1.69 / 73 | 82.8 / 41.49 / 1.72 / 42 | 82.8 / 41.46 / 1.74 / 34 | 84.2 / 41.52 / 1.71 / 26 |
| swisstopo | 85 | 103.4 / 44.34 / 1.06 / 83 | 104.9 / 44.13 / 1.14 / 44 | 104.8 / 44.09 / 1.13 / 36 | 105.9 / 44.16 / 1.12 / 26 |
| ign | 55 | 17.4 / 40.74 / 6.25 / 41 | 18.4 / 41.29 / 6.06 / 29 | 19.1 / 41.18 / 6.17 / 19 | 19.7 / 41.16 / 6.17 / 16 |
| ign | 65 | 21.2 / 42.92 / 5.28 / 37 | 22.4 / 43.56 / 4.83 / 31 | 23.1 / 43.44 / 4.90 / 33 | 24.0 / 43.31 / 4.66 / 20 |
| ign | 75 | 24.7 / 44.56 / 4.28 / 43 | 25.8 / 45.18 / 3.86 / 35 | 26.5 / 44.99 / 3.91 / 28 | 27.7 / 44.86 / 4.05 / 16 |
| ign | 85 | 31.8 / 47.15 / 3.06 / 47 | 33.1 / 47.49 / 2.95 / 53 | 34.2 / 47.39 / 3.05 / 46 | 35.5 / 47.26 / 2.95 / 21 |
| otm | 55 | 97.1 / 39.95 / 3.66 / 54 | 97.5 / 40.40 / 4.03 / 42 | 98.0 / 40.50 / 3.94 / 36 | 99.2 / 40.49 / 3.94 / 16 |
| otm | 65 | 106.4 / 41.99 / 2.74 / 64 | 106.4 / 42.54 / 2.98 / 42 | 106.7 / 42.54 / 3.04 / 38 | 107.8 / 42.49 / 3.07 / 24 |
| otm | 75 | 114.2 / 43.57 / 2.27 / 60 | 113.2 / 43.95 / 2.29 / 47 | 113.6 / 43.95 / 2.38 / 38 | 114.6 / 43.89 / 2.36 / 23 |
| otm | 85 | 129.5 / 45.90 / 1.55 / 73 | 127.9 / 46.03 / 1.61 / 52 | 128.1 / 46.03 / 1.57 / 43 | 128.9 / 45.98 / 1.59 / 41 |

## Operating points

* `dist/tiny.wasm` (best, effort 0): full partition search, 8x8 transform split, palette, CfL, intra edge filter on photo tiles. Smaller than libaom speed 7 at equal PSNR on the map layers and faster than it everywhere; swisstopo is the one layer where libaom s7 is still slightly smaller.
* `dist/tiny-bal.wasm` (effort 1): one SAD-ranked mode per block; stops splitting blocks that are both accurate and cheap (`spr`).
* `dist/tiny-fast.wasm` (effort 2): looser early stop on distortion alone and no 4x4 transform split on photo tiles; the fastest tier, largest on IGN (dense text) where the skipped 16x16 -> 8x8 search matters most.
* Photo tiles (swisstopo) are detected by distinct-colour count (> 11000): deblocking on, CDEF tuned, edge filter on. Text metrics (`text_ssim`, `glyph_flip`) and ringing are reported at libaom's q75 file size in the first table.

## libaom speed presets vs tiny tiers

Size at equal PSNR relative to libaom speed 7 q75 (the shipped preset), and wasm median ms. libaom speeds other than 7 are
measured natively and scaled by the per-provider wasm/native ratio at speed 7. **bold** = on the Pareto frontier (no other point
is both smaller and faster).

| provider | libaom s5 | libaom s6 | libaom s7 | libaom s8 | libaom s9 | tiny | tiny-bal | tiny-fast |
|---|---|---|---|---|---|---|---|---|
| kartverket | **-9.5% / 296** | -4.3% / 110 | +0.0% / 44 | +46.3% / 26 | **+125.2% / 17** | **-6.5% / 37** | **-5.3% / 29** | **-2.8% / 17** |
| swisstopo | **-7.7% / 411** | **-5.5% / 182** | **-0.0% / 73** | **+0.4% / 66** | +17.8% / 77 | **+1.6% / 42** | **+1.9% / 34** | **+3.1% / 26** |
| ign | **-11.7% / 290** | **-6.0% / 119** | -0.0% / 43 | +23.5% / 26 | +92.3% / 19 | **-0.9% / 35** | **+3.3% / 28** | **+9.1% / 16** |
| otm | **-5.6% / 318** | -0.9% / 149 | +0.0% / 60 | +25.7% / 45 | +53.2% / 44 | **-2.5% / 47** | **-2.2% / 38** | **-1.1% / 23** |
