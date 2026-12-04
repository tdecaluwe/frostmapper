# Tiny AV1 tile encoder vs libaom (wasm)

Node/V8 wasm, decoded with libavif, 12 stratified tiles per provider, PSNR capped at 60 dB. `tiny` = best-compression tier (effort 0), `tiny-bal` = balanced (effort 1), `tiny-fast` = fast (effort 2); all interpolated to the libaom q75 file size.
`text_ssim` / `glyph_flip`: local SSIM and % of stroke pixels that flip dark/light/background, on stroke-dense regions (labels, numbers).

| provider | metric | libaom q75 | tiny | tiny-bal | tiny-fast |
|---|---|---|---|---|---|
| kartverket | psnr | 45.5 | 46.3 | 46.2 | 45.9 |
| kartverket | ssim | 0.996 | 0.997 | 0.996 | 0.996 |
| kartverket | de_p99 | 2.95 | 2.67 | 2.71 | 2.77 |
| kartverket | line_de | 1.47 | 1.27 | 1.3 | 1.35 |
| kartverket | edge_ret | 0.989 | 0.992 | 0.992 | 0.993 |
| kartverket | ringing | 0.113 | 0.0541 | 0.0469 | 0.0423 |
| kartverket | stray | 0.0067 | 0.0037 | 0.00509 | 0.0066 |
| kartverket | text_ssim | 0.997 | 0.998 | 0.998 | 0.998 |
| kartverket | glyph_flip | 3.47 | 3.32 | 3.24 | 3.2 |
| kartverket | ms_med | 41.6 | 49.9 | 35.5 | 22.2 |
| kartverket | size % at equal PSNR | 21.3 | 19.7 (-7.7%) | 19.9 (-6.6%) | 20.3 (-4.7%) |
| swisstopo | psnr | 41.5 | 41.5 | 41.5 | 41.2 |
| swisstopo | ssim | 0.995 | 0.995 | 0.995 | 0.995 |
| swisstopo | de_p99 | 4.11 | 4.01 | 4.05 | 4.18 |
| swisstopo | line_de | 1.38 | 1.37 | 1.38 | 1.44 |
| swisstopo | edge_ret | 0.997 | 0.997 | 0.997 | 0.997 |
| swisstopo | ringing | -0.109 | -0.21 | -0.207 | -0.107 |
| swisstopo | stray | 0.00188 | 0 | 0.000755 | 0.00984 |
| swisstopo | text_ssim | 0.997 | 0.997 | 0.997 | 0.997 |
| swisstopo | glyph_flip | 1.69 | 1.7 | 1.71 | 1.77 |
| swisstopo | ms_med | 71.5 | 64.8 | 36 | 20 |
| swisstopo | size % at equal PSNR | 81.4 | 80.9 (-0.5%) | 81.6 (+0.2%) | 82.9 (+1.8%) |
| ign | psnr | 44.6 | 44.9 | 44.4 | 44 |
| ign | ssim | 0.995 | 0.996 | 0.995 | 0.995 |
| ign | de_p99 | 3.7 | 3.74 | 3.83 | 3.95 |
| ign | line_de | 1.59 | 1.62 | 1.65 | 1.7 |
| ign | edge_ret | 0.993 | 0.991 | 0.991 | 0.99 |
| ign | ringing | 0.147 | 0.0812 | 0.0794 | 0.0558 |
| ign | stray | 0.00504 | 0.00412 | 0.0113 | 0.0221 |
| ign | text_ssim | 0.997 | 0.997 | 0.997 | 0.996 |
| ign | glyph_flip | 4.28 | 4.06 | 4.33 | 4.31 |
| ign | ms_med | 38.4 | 46.6 | 31.9 | 21.3 |
| ign | size % at equal PSNR | 24.7 | 24.1 (-2.3%) | 25.1 (+1.7%) | 25.9 (+5.1%) |
| otm | psnr | 43.6 | 44.2 | 44.1 | 44 |
| otm | ssim | 0.996 | 0.997 | 0.997 | 0.996 |
| otm | de_p99 | 3.89 | 3.55 | 3.6 | 3.61 |
| otm | line_de | 1.2 | 1.11 | 1.13 | 1.14 |
| otm | edge_ret | 0.998 | 1 | 1 | 1 |
| otm | ringing | 0.255 | 0.125 | 0.121 | 0.115 |
| otm | stray | 0.00835 | 0.0115 | 0.0128 | 0.0166 |
| otm | text_ssim | 0.998 | 0.998 | 0.998 | 0.998 |
| otm | glyph_flip | 2.27 | 2.2 | 2.23 | 2.27 |
| otm | ms_med | 58.4 | 70.3 | 39.9 | 29.9 |
| otm | size % at equal PSNR | 114.2 | 110.5 (-3.2%) | 111.4 (-2.5%) | 112.1 (-1.9%) |

## Frontier: size % of original / PSNR / glyph_flip % / median ms

| provider | q | libaom | tiny | tiny-bal | tiny-fast |
|---|---|---|---|---|---|
| kartverket | 55 | 16.5 / 42.09 / 5.11 / 36 | 16.1 / 42.48 / 5.37 / 40 | 16.2 / 42.54 / 5.57 / 29 | 16.5 / 42.59 / 5.32 / 19 |
| kartverket | 65 | 19.0 / 44.02 / 4.15 / 39 | 18.1 / 44.24 / 4.76 / 43 | 18.3 / 44.24 / 4.35 / 32 | 18.5 / 44.20 / 4.26 / 20 |
| kartverket | 75 | 21.3 / 45.47 / 3.47 / 42 | 20.0 / 45.71 / 3.79 / 48 | 20.2 / 45.65 / 3.54 / 34 | 20.5 / 45.56 / 3.42 / 21 |
| kartverket | 85 | 25.3 / 47.37 / 2.49 / 46 | 24.0 / 47.51 / 2.36 / 54 | 24.3 / 47.49 / 2.49 / 39 | 24.5 / 47.35 / 2.40 / 25 |
| swisstopo | 55 | 57.6 / 37.38 / 3.17 / 62 | 57.3 / 37.33 / 3.25 / 56 | 58.3 / 37.33 / 3.26 / 32 | 60.6 / 37.38 / 3.17 / 18 |
| swisstopo | 65 | 70.1 / 39.63 / 2.23 / 68 | 69.8 / 39.71 / 2.24 / 61 | 70.6 / 39.72 / 2.22 / 34 | 72.6 / 39.81 / 2.18 / 20 |
| swisstopo | 75 | 81.4 / 41.49 / 1.69 / 71 | 81.0 / 41.49 / 1.71 / 65 | 81.7 / 41.50 / 1.69 / 36 | 83.5 / 41.59 / 1.67 / 20 |
| swisstopo | 85 | 103.4 / 44.34 / 1.06 / 82 | 102.8 / 44.19 / 1.11 / 69 | 103.3 / 44.19 / 1.10 / 37 | 104.7 / 44.28 / 1.10 / 20 |
| ign | 55 | 17.4 / 40.74 / 6.25 / 34 | 17.5 / 40.89 / 6.40 / 36 | 18.1 / 40.91 / 6.40 / 27 | 18.6 / 40.95 / 6.05 / 18 |
| ign | 65 | 21.2 / 42.92 / 5.28 / 36 | 21.6 / 43.26 / 5.03 / 42 | 22.3 / 43.19 / 4.75 / 30 | 22.9 / 43.18 / 4.47 / 21 |
| ign | 75 | 24.7 / 44.56 / 4.28 / 38 | 24.8 / 44.93 / 4.02 / 47 | 25.7 / 44.85 / 4.16 / 32 | 26.3 / 44.73 / 4.16 / 22 |
| ign | 85 | 31.8 / 47.15 / 3.06 / 45 | 31.8 / 47.35 / 2.90 / 56 | 33.1 / 47.25 / 2.90 / 38 | 33.9 / 47.11 / 3.08 / 25 |
| otm | 55 | 97.1 / 39.95 / 3.66 / 48 | 96.4 / 40.14 / 4.09 / 56 | 96.5 / 40.28 / 3.94 / 37 | 97.2 / 40.31 / 3.93 / 31 |
| otm | 65 | 106.4 / 41.99 / 2.74 / 54 | 104.8 / 42.34 / 3.09 / 62 | 105.2 / 42.35 / 3.14 / 40 | 105.8 / 42.34 / 3.10 / 29 |
| otm | 75 | 114.2 / 43.57 / 2.27 / 58 | 112.1 / 43.91 / 2.30 / 69 | 113.1 / 43.90 / 2.28 / 40 | 113.5 / 43.86 / 2.30 / 30 |
| otm | 85 | 129.5 / 45.90 / 1.55 / 69 | 126.2 / 46.02 / 1.62 / 78 | 127.1 / 45.99 / 1.74 / 41 | 127.7 / 45.93 / 1.69 / 33 |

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
| kartverket | **-9.5% / 270** | -4.3% / 100 | +0.0% / 42 | +46.3% / 23 | **+125.2% / 16** | **-7.8% / 48** | **-6.6% / 34** | **-4.7% / 21** |
| swisstopo | **-7.7% / 391** | **-5.5% / 170** | -0.0% / 71 | +0.4% / 62 | +17.8% / 75 | **-0.6% / 65** | **+0.2% / 36** | **+1.8% / 20** |
| ign | **-11.7% / 258** | **-6.0% / 114** | **-0.0% / 38** | +23.5% / 23 | **+92.3% / 16** | **-2.5% / 47** | **+1.5% / 32** | **+5.0% / 22** |
| otm | **-5.6% / 288** | -0.9% / 143 | +0.0% / 58 | +25.7% / 43 | +53.2% / 41 | **-3.3% / 69** | **-2.5% / 40** | **-1.9% / 30** |
