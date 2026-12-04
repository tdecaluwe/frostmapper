# Byte-exact encoder acceleration

The baseline is the WASM shipped at 5638738 in the supplied branch export. The
three encoder builds use the same quality and effort settings as that baseline.

- **Palette scoring.** Precompute the context and promoted color index for each
  possible pixel and neighbor tuple. During mode search the CDFs stay fixed, so
  the encoder sums their integer costs in row order. The bitstream writer
  retains the diagonal traversal and adapts the CDFs in the original order.
  Chroma candidates also reuse the selected luma palette's map cost.
- **Palette clustering.** Update the nearest-center distance as each new center
  is chosen, preserving the original tie order.
- **Coefficient cost.** Cache base and end-of-block symbol costs on first use
  for each transform size and plane type. Reset the cache at each superblock
  before decision search.
- **DC-only inverse DCT.** Apply the same rounded cosine scaling and
  inter-pass shift as the full transform, then add the constant residual.
  The shortcut was checked against the original 1-D stages for all 65,536
  clamped DC inputs at each supported transform size.

## Results

Five interleaved rounds in Node 24.22.3/V8 on desktop x86-64, at q75. The
median and p90 use each tile's best time across rounds. The paired reduction
compares the old and new time for each tile before taking the median.

| Effort | Prior median / p90 | Updated median / p90 | Median reduction per tile |
|---|---:|---:|---:|
| Best | 62.1 / 92.2 ms | 60.0 / 81.1 ms | 10.6% |
| Balanced | 40.8 / 68.5 ms | 39.1 / 59.6 ms | 12.1% |
| Fast | 28.2 / 52.7 ms | 23.8 / 43.2 ms | 11.7% |

All 777 before/after comparisons were byte-identical. The checks covered all three
efforts, the 41 map tiles at q65/q75/q85, and 68 tiles at q55/q95. The wider
set included grayscale maps, masked map tiles, synthetic palette patterns and
noise.

Balanced q75 produced 614,754 AVIF bytes across all 41 tiles. The before and
after streams were identical, so the decoded metrics matched as well. Mean
RGB PSNR was 44.13 dB, glyph-stroke flips were 3.14%, text SSIM was 0.99663,
thin-line ΔE00 was 1.426, ringing was −0.04039, and stray texture affected
0.00275% of flat pixels. Alpha matched all input samples. The metrics were
decoded with FFmpeg, PSNR was capped at 60 dB per tile, and glyph-stroke flips
and text SSIM were measured on the 34 tiles with detected strokes.

[Per-tile timings and metrics](../results/byte-exact-acceleration.json)

## Reproduce

Run from `tools/avif-encoder` with Clang/LLD 19.1.7. The build uses the
project's `-O2 -flto` defaults.

```sh
sh tiny/build_av1.sh
sh tiny/build_wasm.sh ../dist/tiny.wasm
EXTRA=-DTINY_EFFORT=1 sh tiny/build_wasm.sh ../dist/tiny-bal.wasm
EXTRA=-DTINY_EFFORT=2 sh tiny/build_wasm.sh ../dist/tiny-fast.wasm
node bench/time_interleaved.mjs 75 5 tiles.txt \
  old=/absolute/path/to/export/dist/tiny-bal.wasm new=dist/tiny-bal.wasm
node bench/enc_batch.mjs /absolute/path/to/export/dist/tiny-bal.wasm 75 tiles.txt /tmp/old-avifs
node bench/enc_batch.mjs dist/tiny-bal.wasm 75 tiles.txt /tmp/new-avifs
diff -qr /tmp/old-avifs /tmp/new-avifs
```

Use a list of raw 256×256 RGBA files with unique basenames. The timed sample
contains 41 Kartverket, IGN, OpenTopoMap and swisstopo tiles at zooms 15–16.
The basenames in the timing results give the provider, terrain, zoom, x and y.
The provider URLs are in `bench/fetch_tiles.py`.

## Independent check on the branch

The shipped `dist/*.wasm` were rebuilt from the patched source with this repository's toolchain (Clang 18.1.3, `-O2 -flto`),
not taken from the patch, and `src/av1.c` regenerates identically from the `.inc` files. Against the previous builds on
the full 1,016-tile benchmark set (19 layers) at q55/65/75/85, interleaved, best of 3 rounds at q75, Node on a loaded
4-core container (load ~9):

| Effort | Encodes | Differ | q75 median | Total (1,016 tiles) |
|---|---:|---:|---:|---:|
| Best | 4,064 | 0 | 59.9 → 55.2 ms (−8%) | 59.4 → 53.0 s (−11%) |
| Balanced | 4,064 | 0 | 37.7 → 35.8 ms (−5%) | 42.0 → 36.9 s (−12%) |
| Fast | 4,064 | 0 | 26.5 → 23.7 ms (−11%) | 33.0 → 28.3 s (−14%) |

gzip size: 81,960 B (was 81,971). The stats builds' work counters for palette clustering and coefficient costs now count
the cheaper work, so `bench/cost_model.json` needs recalibrating before cost numbers from new stats builds are compared
with the logged ones.

## Prediction reuse and two more SIMD loops

- The luma mode search keeps the prediction of every scanned mode and of the best angle delta. The RD picks and the
  identity-transform stage copy those predictions instead of recomputing them.
- `cfl_pred` has a wasm SIMD path: sign-magnitude rounding, then saturating narrows give the same 0..255 clamp.
- `pal_build` assigns chroma colours to all eight centres at once. Unused centres are padded far away, and the
  lowest index among equal minima wins, as in the scalar loop.

Byte-identical on the 102-tile sample at q55/65/75/85 for every effort (1,224 encodes). Interleaved timing, 5 rounds
at q75: best −1.5%, balanced −1.2%, fast −1.7% total time. gzip size: 83,024 B (was 82,777).

Profiled and rejected: a zero-run shortcut in `rdoq`. Only about 20% of the coefficients it visits are zeros, almost
all next to a nonzero level, so fewer than 1% could skip the context lookup and the bookkeeping cost more than it saved.
