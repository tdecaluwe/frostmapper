# Tiny AV1 tile encoder vs libaom (wasm)

Node/V8 wasm, decoded with libavif, 12 stratified tiles per provider, PSNR capped at 60 dB. `tiny` = best-compression tier (effort 0), `tiny-bal` = balanced (effort 1), `tiny-fast` = fast (effort 2); all interpolated to the libaom q75 file size.
`text_ssim` / `glyph_flip`: local SSIM and % of stroke pixels that flip dark/light/background, on stroke-dense regions (labels, numbers).

| provider | metric | libaom q75 | tiny | tiny-bal | tiny-fast |
|---|---|---|---|---|---|
| kartverket | psnr | 45.5 | 46.2 | 46.1 | 45.9 |
| kartverket | ssim | 0.996 | 0.996 | 0.996 | 0.996 |
| kartverket | de_p99 | 2.95 | 2.66 | 2.69 | 2.76 |
| kartverket | line_de | 1.47 | 1.27 | 1.3 | 1.31 |
| kartverket | edge_ret | 0.989 | 0.992 | 0.992 | 0.993 |
| kartverket | ringing | 0.113 | 0.0744 | 0.0545 | 0.0506 |
| kartverket | stray | 0.0067 | 0.00189 | 0.00219 | 0.00429 |
| kartverket | text_ssim | 0.997 | 0.998 | 0.998 | 0.998 |
| kartverket | glyph_flip | 3.47 | 3.65 | 3.36 | 3.21 |
| kartverket | ms_med | 42.2 | 36.7 | 28 | 18.3 |
| kartverket | size % at equal PSNR | 21.3 | 20.0 (-6.5%) | 20.1 (-5.7%) | 20.5 (-3.7%) |
| swisstopo | psnr | 41.5 | 41.3 | 41.2 | 41.1 |
| swisstopo | ssim | 0.995 | 0.995 | 0.995 | 0.995 |
| swisstopo | de_p99 | 4.11 | 4.06 | 4.06 | 4.16 |
| swisstopo | line_de | 1.38 | 1.4 | 1.4 | 1.44 |
| swisstopo | edge_ret | 0.997 | 0.994 | 0.994 | 0.993 |
| swisstopo | ringing | -0.109 | -0.177 | -0.183 | -0.122 |
| swisstopo | stray | 0.00188 | 0.00323 | 0.0025 | 0.00847 |
| swisstopo | text_ssim | 0.997 | 0.996 | 0.996 | 0.996 |
| swisstopo | glyph_flip | 1.69 | 1.78 | 1.81 | 1.84 |
| swisstopo | ms_med | 72.4 | 39.8 | 33.5 | 23 |
| swisstopo | size % at equal PSNR | 81.4 | 82.7 (+1.6%) | 83.0 (+1.9%) | 84.0 (+3.2%) |
| ign | psnr | 44.6 | 44.6 | 44.2 | 43.8 |
| ign | ssim | 0.995 | 0.995 | 0.995 | 0.994 |
| ign | de_p99 | 3.7 | 3.71 | 3.83 | 3.97 |
| ign | line_de | 1.59 | 1.62 | 1.67 | 1.73 |
| ign | edge_ret | 0.993 | 0.991 | 0.99 | 0.989 |
| ign | ringing | 0.147 | 0.15 | 0.108 | 0.112 |
| ign | stray | 0.00504 | 0.00432 | 0.00985 | 0.0219 |
| ign | text_ssim | 0.997 | 0.997 | 0.996 | 0.996 |
| ign | glyph_flip | 4.28 | 4.18 | 4.3 | 4.53 |
| ign | ms_med | 38.5 | 32.5 | 25.2 | 16.9 |
| ign | size % at equal PSNR | 24.7 | 24.5 (-0.7%) | 25.4 (+3.0%) | 26.4 (+7.1%) |
| otm | psnr | 43.6 | 44.1 | 44 | 43.8 |
| otm | ssim | 0.996 | 0.997 | 0.996 | 0.996 |
| otm | de_p99 | 3.89 | 3.53 | 3.56 | 3.6 |
| otm | line_de | 1.2 | 1.11 | 1.13 | 1.15 |
| otm | edge_ret | 0.998 | 0.998 | 0.997 | 0.997 |
| otm | ringing | 0.255 | 0.139 | 0.122 | 0.128 |
| otm | stray | 0.00835 | 0.0116 | 0.00808 | 0.0338 |
| otm | text_ssim | 0.998 | 0.998 | 0.998 | 0.998 |
| otm | glyph_flip | 2.27 | 2.24 | 2.31 | 2.5 |
| otm | ms_med | 59.7 | 46.2 | 33 | 20.4 |
| otm | size % at equal PSNR | 114.2 | 111.4 (-2.5%) | 111.9 (-2.0%) | 113.2 (-0.9%) |

## Frontier: size % of original / PSNR / glyph_flip % / median ms

| provider | q | libaom | tiny | tiny-bal | tiny-fast |
|---|---|---|---|---|---|
| kartverket | 55 | 16.5 / 42.09 / 5.11 / 36 | 16.5 / 42.72 / 5.29 / 31 | 16.6 / 42.78 / 5.28 / 25 | 16.8 / 42.81 / 4.95 / 17 |
| kartverket | 65 | 19.0 / 44.02 / 4.15 / 39 | 18.6 / 44.47 / 4.00 / 33 | 18.7 / 44.50 / 4.20 / 27 | 19.0 / 44.44 / 4.02 / 18 |
| kartverket | 75 | 21.3 / 45.47 / 3.47 / 42 | 20.5 / 45.84 / 3.94 / 36 | 20.6 / 45.81 / 3.51 / 27 | 20.9 / 45.70 / 3.28 / 18 |
| kartverket | 85 | 25.3 / 47.37 / 2.49 / 45 | 24.7 / 47.64 / 2.52 / 41 | 25.0 / 47.63 / 2.64 / 31 | 25.3 / 47.48 / 2.55 / 20 |
| swisstopo | 55 | 57.6 / 37.38 / 3.17 / 62 | 59.1 / 37.42 / 3.22 / 36 | 59.4 / 37.40 / 3.27 / 30 | 61.0 / 37.42 / 3.20 / 21 |
| swisstopo | 65 | 70.1 / 39.63 / 2.23 / 67 | 71.7 / 39.77 / 2.22 / 38 | 71.8 / 39.75 / 2.27 / 32 | 73.2 / 39.79 / 2.24 / 22 |
| swisstopo | 75 | 81.4 / 41.49 / 1.69 / 72 | 82.8 / 41.49 / 1.72 / 40 | 82.8 / 41.46 / 1.74 / 34 | 84.2 / 41.52 / 1.71 / 23 |
| swisstopo | 85 | 103.4 / 44.34 / 1.06 / 81 | 104.9 / 44.13 / 1.14 / 42 | 104.8 / 44.09 / 1.13 / 36 | 105.9 / 44.16 / 1.12 / 25 |
| ign | 55 | 17.4 / 40.74 / 6.25 / 33 | 18.4 / 41.29 / 6.06 / 28 | 18.9 / 41.28 / 6.03 / 23 | 19.4 / 41.28 / 5.75 / 16 |
| ign | 65 | 21.2 / 42.92 / 5.28 / 35 | 22.4 / 43.56 / 4.83 / 30 | 23.1 / 43.52 / 4.70 / 24 | 23.8 / 43.47 / 4.75 / 17 |
| ign | 75 | 24.7 / 44.56 / 4.28 / 38 | 25.8 / 45.18 / 3.86 / 34 | 26.6 / 45.08 / 3.82 / 26 | 27.4 / 44.96 / 3.83 / 18 |
| ign | 85 | 31.8 / 47.15 / 3.06 / 46 | 33.1 / 47.49 / 2.95 / 39 | 34.3 / 47.42 / 2.97 / 30 | 35.4 / 47.26 / 3.01 / 20 |
| otm | 55 | 97.1 / 39.95 / 3.66 / 48 | 97.5 / 40.40 / 4.03 / 39 | 97.7 / 40.46 / 4.00 / 31 | 98.9 / 40.49 / 4.00 / 19 |
| otm | 65 | 106.4 / 41.99 / 2.74 / 54 | 106.4 / 42.54 / 2.98 / 42 | 106.6 / 42.53 / 3.17 / 33 | 107.7 / 42.48 / 3.13 / 19 |
| otm | 75 | 114.2 / 43.57 / 2.27 / 60 | 113.2 / 43.95 / 2.29 / 46 | 113.8 / 43.95 / 2.33 / 33 | 114.6 / 43.84 / 2.47 / 20 |
| otm | 85 | 129.5 / 45.90 / 1.55 / 69 | 127.9 / 46.03 / 1.61 / 50 | 128.5 / 46.03 / 1.63 / 32 | 128.8 / 45.84 / 1.70 / 23 |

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
| kartverket | **-9.5% / 278** | -4.3% / 103 | +0.0% / 42 | +46.3% / 24 | **+125.2% / 16** | **-6.5% / 36** | **-5.8% / 27** | **-3.8% / 18** |
| swisstopo | **-7.7% / 384** | **-5.5% / 168** | **-0.0% / 72** | **+0.4% / 62** | +17.8% / 72 | **+1.6% / 40** | **+1.9% / 34** | **+3.1% / 23** |
| ign | **-11.7% / 258** | **-6.0% / 107** | -0.0% / 38 | +23.5% / 23 | **+92.3% / 16** | **-0.9% / 34** | **+2.8% / 26** | **+6.9% / 18** |
| otm | **-5.6% / 302** | -0.9% / 147 | +0.0% / 60 | +25.7% / 45 | +53.2% / 44 | **-2.5% / 46** | **-2.1% / 33** | **-0.9% / 20** |
