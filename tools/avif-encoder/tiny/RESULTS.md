# Tiny AV1 tile encoder vs libaom (wasm)

Both run in Node/V8 wasm; decoded with libavif; 12 stratified tiles per provider. `tiny` is interpolated along its quality curve to the libaom q75 file size.
`text_ssim` / `glyph_flip` are measured on stroke-dense regions (labels, numbers): local SSIM and % of stroke pixels that flip between dark/light/background after encoding.

| provider | metric | libaom q75 | tiny @ same size |
|---|---|---|---|
| kartverket | psnr | 45.5 | 45.7 |
| kartverket | ssim | 0.996 | 0.996 |
| kartverket | de_p99 | 2.95 | 2.8 |
| kartverket | line_de | 1.47 | 1.44 |
| kartverket | edge_ret | 0.989 | 0.993 |
| kartverket | ringing | 0.113 | 0.0638 |
| kartverket | stray | 0.0067 | 0.00502 |
| kartverket | text_ssim | 0.997 | 0.998 |
| kartverket | glyph_flip | 3.47 | 3.32 |
| kartverket | ms_med | 43.1 | 42.7 |
| kartverket | bytes @ equal PSNR (% of original) | 21.3 | 20.9 (-2.1%) |
| swisstopo | psnr | 44.7 | 43.8 |
| swisstopo | ssim | 0.995 | 0.995 |
| swisstopo | de_p99 | 4.11 | 4.42 |
| swisstopo | line_de | 1.38 | 1.52 |
| swisstopo | edge_ret | 0.997 | 0.995 |
| swisstopo | ringing | -0.109 | 0.188 |
| swisstopo | stray | 0.00188 | 0.0783 |
| swisstopo | text_ssim | 0.997 | 0.996 |
| swisstopo | glyph_flip | 1.69 | 1.92 |
| swisstopo | ms_med | 77.3 | 49.8 |
| swisstopo | bytes @ equal PSNR (% of original) | 81.4 | 90.0 (+10.6%) |
| ign | psnr | 44.6 | 43.6 |
| ign | ssim | 0.995 | 0.994 |
| ign | de_p99 | 3.7 | 4.09 |
| ign | line_de | 1.59 | 1.78 |
| ign | edge_ret | 0.993 | 0.99 |
| ign | ringing | 0.147 | 0.129 |
| ign | stray | 0.00504 | 0.0257 |
| ign | text_ssim | 0.997 | 0.996 |
| ign | glyph_flip | 4.28 | 4.52 |
| ign | ms_med | 42.6 | 35.4 |
| ign | bytes @ equal PSNR (% of original) | 24.7 | 27.1 (+9.7%) |
| otm | psnr | 43.6 | 43.8 |
| otm | ssim | 0.996 | 0.996 |
| otm | de_p99 | 3.89 | 3.57 |
| otm | line_de | 1.2 | 1.15 |
| otm | edge_ret | 0.998 | 0.997 |
| otm | ringing | 0.255 | 0.129 |
| otm | stray | 0.00835 | 0.00867 |
| otm | text_ssim | 0.998 | 0.998 |
| otm | glyph_flip | 2.27 | 2.4 |
| otm | ms_med | 59.4 | 59.7 |
| otm | bytes @ equal PSNR (% of original) | 114.2 | 112.9 (-1.2%) |

## Frontier (size % of original / PSNR / glyph_flip % / median ms)

| provider | q | libaom | tiny |
|---|---|---|---|
| kartverket | 55 | 16.5 / 42.09 / 5.11 / 42 | 16.8 / 42.59 / 5.14 / 33 |
| kartverket | 65 | 19.0 / 44.02 / 4.15 / 40 | 19.0 / 44.28 / 3.99 / 37 |
| kartverket | 75 | 21.3 / 45.47 / 3.47 / 43 | 21.0 / 45.54 / 3.37 / 42 |
| kartverket | 85 | 25.3 / 47.37 / 2.49 / 48 | 25.7 / 47.39 / 2.60 / 54 |
| swisstopo | 55 | 57.6 / 40.63 / 3.17 / 69 | 61.1 / 38.92 / 3.31 / 43 |
| swisstopo | 65 | 70.1 / 42.88 / 2.23 / 73 | 73.5 / 42.68 / 2.32 / 49 |
| swisstopo | 75 | 81.4 / 44.74 / 1.69 / 77 | 84.6 / 44.22 / 1.75 / 50 |
| swisstopo | 85 | 103.4 / 47.59 / 1.06 / 82 | 106.9 / 46.35 / 1.13 / 56 |
| ign | 55 | 17.4 / 40.74 / 6.25 / 34 | 19.5 / 41.00 / 5.89 / 30 |
| ign | 65 | 21.2 / 42.92 / 5.28 / 37 | 23.8 / 43.22 / 4.60 / 34 |
| ign | 75 | 24.7 / 44.56 / 4.28 / 43 | 27.6 / 44.77 / 4.28 / 38 |
| ign | 85 | 31.8 / 47.15 / 3.06 / 50 | 35.6 / 47.19 / 2.88 / 47 |
| otm | 55 | 97.1 / 39.95 / 3.66 / 48 | 98.6 / 40.33 / 4.13 / 45 |
| otm | 65 | 106.4 / 41.99 / 2.74 / 54 | 107.5 / 42.46 / 3.03 / 50 |
| otm | 75 | 114.2 / 43.57 / 2.27 / 59 | 114.3 / 43.86 / 2.40 / 60 |
| otm | 85 | 129.5 / 45.90 / 1.55 / 71 | 128.6 / 45.92 / 1.62 / 74 |
