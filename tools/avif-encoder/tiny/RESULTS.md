# Tiny AV1 tile encoder: results vs libaom (wasm)

Both encoders run in Node/V8 (wasm), decoded with libavif, 12 stratified tiles per provider (alpha tiles included for Kartverket).
Tiny is interpolated along its quality curve to the libaom q75 file size (iso-size). `bytes@iso-PSNR` is the tiny size (as % of the original) needed to match libaom q75 PSNR.

| provider | size % (libaom q75) | metric | libaom | tiny |
|---|---|---|---|---|
| kartverket | 21.3 | psnr | 45.5 | 45.7 |
| kartverket | 21.3 | ssim | 0.996 | 0.996 |
| kartverket | 21.3 | de_p99 | 2.95 | 2.8 |
| kartverket | 21.3 | line_de | 1.47 | 1.44 |
| kartverket | 21.3 | edge_ret | 0.989 | 0.993 |
| kartverket | 21.3 | ringing | 0.113 | 0.0638 |
| kartverket | 21.3 | stray | 0.0067 | 0.00502 |
| kartverket | 21.3 | ms_med | 43.5 | 46.6 |
| kartverket | 21.3 | bytes@iso-PSNR (%) | 21.3 | 20.9 (-2.1%) |
| swisstopo | 81.4 | psnr | 44.7 | 43.8 |
| swisstopo | 81.4 | ssim | 0.995 | 0.995 |
| swisstopo | 81.4 | de_p99 | 4.11 | 4.42 |
| swisstopo | 81.4 | line_de | 1.38 | 1.52 |
| swisstopo | 81.4 | edge_ret | 0.997 | 0.995 |
| swisstopo | 81.4 | ringing | -0.109 | 0.188 |
| swisstopo | 81.4 | stray | 0.00188 | 0.0783 |
| swisstopo | 81.4 | ms_med | 72.2 | 48.3 |
| swisstopo | 81.4 | bytes@iso-PSNR (%) | 81.4 | 90.0 (+10.6%) |
| ign | 24.7 | psnr | 44.6 | 43.6 |
| ign | 24.7 | ssim | 0.995 | 0.994 |
| ign | 24.7 | de_p99 | 3.7 | 4.09 |
| ign | 24.7 | line_de | 1.59 | 1.78 |
| ign | 24.7 | edge_ret | 0.993 | 0.99 |
| ign | 24.7 | ringing | 0.147 | 0.129 |
| ign | 24.7 | stray | 0.00504 | 0.0257 |
| ign | 24.7 | ms_med | 41.7 | 34.1 |
| ign | 24.7 | bytes@iso-PSNR (%) | 24.7 | 27.1 (+9.7%) |
| otm | 114.2 | psnr | 43.6 | 43.8 |
| otm | 114.2 | ssim | 0.996 | 0.996 |
| otm | 114.2 | de_p99 | 3.89 | 3.57 |
| otm | 114.2 | line_de | 1.2 | 1.15 |
| otm | 114.2 | edge_ret | 0.998 | 0.997 |
| otm | 114.2 | ringing | 0.255 | 0.129 |
| otm | 114.2 | stray | 0.00835 | 0.00867 |
| otm | 114.2 | ms_med | 61 | 59.3 |
| otm | 114.2 | bytes@iso-PSNR (%) | 114.2 | 112.9 (-1.2%) |

## Reading the numbers

* wasm size: ~141 KB raw / ~55 KB gzipped (libaom lean build: ~420 KB gzipped).
* Median encode time per 256x256 tile (V8, wasm) at q75: Kartverket 47 ms (libaom 44), swisstopo 48 (72), IGN 34 (42), OTM 59 (61).
  The sub-20 ms target is **not** met; the encoder is at parity with libaom wasm, not several times faster.
* Kartverket and OpenTopoMap: size and every metric at parity or better (less ringing, same line/edge fidelity).
* IGN and swisstopo: about 10% more bytes at equal PSNR and a higher `stray` score (isolated off-palette pixels). Swisstopo PSNR
  includes one flat tile whose PSNR is capped differently by the two encoders, so the swisstopo gap is smaller in `bench/tiny_eval.py`
  (iso-size gap about 0.5 dB, curves parallel).
* Known missing tools vs libaom: rectangular partitions/transforms, ADST types, per-frame CDEF/deblock choice, RDOQ.
  Zeroing isolated +-1 coefficients (`q1`) and CDEF/deblock strength sweeps were measured and gave no gain.
* Not yet measured: a text-readability metric.
