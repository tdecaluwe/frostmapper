# Quantization and prediction acceleration

This pass uses the follow-up acceleration build as its baseline. Both builds
use Clang/LLD 19.1.7 with `-O2 -flto`.

- Rate-distortion quantization evaluates candidate end-of-block positions as it
  walks coefficients backwards. The removable tail has already been evaluated
  at each step, so the encoder can discard the coefficient-sized rate and
  distortion scratch arrays. End-of-block symbol indices are precomputed.
- The quantizer sums squared errors in the original floating-point order
  directly from SIMD lanes. The 4×4 inverse DCT has a fixed-size path, and
  the 32×32 reconstruction check uses contiguous scratch space.
- Smooth prediction computes each row's constants once and Paeth computes
  exact integer predictions in SIMD lanes.
- Luma palette clustering uses SIMD to look up nearest-center intervals,
  preserving the original index tie break.

## Results

| Effort | Prior median / p90 | Updated median / p90 | Median reduction per tile |
|---|---:|---:|---:|
| Best | 59.3 / 81.6 ms | 54.2 / 74.5 ms | 7.6% |
| Balanced | 37.9 / 59.6 ms | 34.8 / 54.8 ms | 7.5% |
| Fast | 23.2 / 42.7 ms | 22.3 / 40.4 ms | 7.3% |

All 777 AVIF outputs matched byte for byte. The tests covered all three efforts
on 41 map tiles at q65, q75, and q85, plus 68 inputs at q55 and q95, including
grayscale maps, masked tiles, synthetic palette patterns, and noise. An additional 16 encodes with configured
RDO tail limits and lossy alpha also matched. At balanced q75, the sample
retained 614,754 total AVIF bytes, 44.13 dB mean PSNR, 3.14% glyph-stroke flips,
1.426 thin-line ΔE00, and −0.04039 ringing. Default lossless alpha stayed bit-exact.

## Reproduce

Run the timing and parity commands in [the acceleration report](ACCELERATION.md)
with the follow-up acceleration build as the baseline and the same raw RGBA
files as inputs. Use Clang/LLD 19.1.7 with `-O2 -flto` for both builds.

Timing uses five interleaved q75 rounds in Node 24.22.3 on 41 map tiles from
IGN, Kartverket, OpenTopoMap, and swisstopo. Per-tile timings use the best of
the rounds. The paired reduction is computed per tile before taking the median.

[Raw timings and sample identifiers](../results/quantization-acceleration.json)

## Independent check on the branch

`dist/*.wasm` rebuilt from the patched source here (Clang 18.1.3, `-O2 -flto`); `src/av1.c` regenerates identically.
Against the previous builds (byte-exact acceleration), 102 tiles over all 19 benchmark layers at q55/65/75/85,
interleaved, best of 2 rounds at q75, Node on a loaded 4-core container:

| Effort | Encodes | Differ | q75 median | Total (102 tiles) |
|---|---:|---:|---:|---:|
| Best | 408 | 0 | 57.8 → 55.5 ms (−4%) | 5.90 → 5.65 s (−4%) |
| Balanced | 408 | 0 | 36.5 → 32.8 ms (−10%) | 3.84 → 3.50 s (−9%) |
| Fast | 408 | 0 | 22.3 → 21.0 ms (−6%) | 2.73 → 2.52 s (−8%) |

gzip size: 82,587 B (was 81,960; +627 B for the SIMD paths).

## Follow-up: cached extra-level (BR) costs in RDOQ

From the supplied latency-effort patch, only the byte-exact cache of the coefficient extra-level ("BR") symbol costs in
`rdoq` was taken. The opt-in latency effort itself was not merged: at equal PSNR (72 tiles, 4 services, interleaved) it was
+1.05% size for −7.1% time vs balanced, while encoding ~21% of tiles at fast and the rest at balanced gives the same time
cut for +0.74%, and it doubled stray texture on IGN. Its "smaller than balanced" files came from a higher RD lambda (lower
PSNR), not a better trade-off. The patch's 4×4 `predict_e` specialisation was measured separately and left out: within
timing noise (≤ ~1%, sign inconsistent) for +1,390 B gzip.

Ablation, 102 tiles × 19 layers, q75, interleaved, best of 3 (median paired / total vs the previous build):

| Change | Best | Balanced | Fast | gzip |
|---|---|---|---|---|
| 4×4 prediction copy only | −0.9% / −4.0% | −0.5% / +0.2% | 0.0% / −0.6% | +1,390 B |
| BR cost cache only (merged) | −4.1% / −9.9% | −2.7% / −1.8% | −3.2% / −2.1% | +190 B |
| Both | −4.9% / −9.2% | −2.4% / −2.9% | −3.1% / −2.9% | +1,565 B |

All 1,224 encodes (102 tiles × q55/65/75/85 × 3 efforts) byte-identical with the cache.

## CfL scoring and the all-zero residual

The chroma-from-luma (CfL) slope fit shares the luma variance between
chroma planes. On WASM, integer dot products compute the fit and score
each rounded, clipped prediction as it is written. Trial accounting
stays on the same work scale.

The all-zero residual test checks its complete rate–distortion cost
before counting coefficients. Near the low-effort end of the C++ curve,
some blocks can keep this exact comparison even when the best tested
transform exceeds the usual nonzero-coefficient limit. The existing
marginal-return ramp controls the fraction of eligible blocks.

On the 18 held-out tiles, 144 legacy C encodes and 144 C++ encodes at
speed 0 and 0.82 matched byte for byte at q55, q75, q95 and q100. At the
fastest setting, matching decoded PSNR and the previous build's CPU-time
budget gave 0.58% smaller files on the nine comparable tiles. This is a
geometric mean from interpolation across q65, q75 and q85. The other
tiles either use the exact-color or alpha-only paths or could not be
matched within the sampled operating points.
