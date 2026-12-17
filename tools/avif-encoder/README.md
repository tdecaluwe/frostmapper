# Photo tuning for the tiny C++ AVIF encoder

The existing classifier selects the photo path. The path samples one horizontal and one vertical luma difference per 8×8 cell. Their clipped mean gives the tile and each 64×64 superblock a texture estimate.

- **Frame filters.** Interpolate deblocking, CDEF strengths and damping in AV1 qindex space, rounding at the bitstream boundary. Stronger luma gradients reduce smoothing. One frame-wide CDEF preset avoids per-block indices. The map path keeps the old fields.
- **Superblocks.** At coarse quantization, smooth regions get more 32×32 prediction trials. Very low gradient tiles such as synthetic colour ramps keep their existing search. Near lossless and at fast settings the extra search fades out. In particular, above speedTune 0.56 the photo policy only changes filters. The search trials cost too much at these budgets.
- **Blocks.** Use the encoder's deterministic spatial sampling for fractional search settings. Try 16×16 prediction more often, stopping on short luma coefficient scans. Keep 8×8 predictions eligible for four separate 4×4 transforms. Save work by reducing identity transform trials and 4×4 prediction searches.

The settings live in [photo_policy.hpp](tiny/src/photo_policy.hpp). The public API, map settings, lossless coding and auxiliary alpha coding are unchanged.

## Reproduction

Run from the repository root with Clang and wasm-ld 19, Node 24.6 or later, and Python with NumPy, Pillow, PyAV and SciPy. Provide the [24 Kodak PNGs](https://r0k.us/graphics/kodak/) in filename order.

```sh
git show a0b1df0:src/offline/avif/tiny-cpp.wasm > baseline.wasm
CPP=1 sh tools/avif-encoder/tiny/build_wasm.sh
node --test tests/avif-photo-node.mjs
python tools/avif-encoder/compare.py baseline.wasm kodak/*.png
```

The benchmark takes one opaque 256×256 centre crop per image and uses speedTune 50/99 (s50) by default. It runs both WASM modules in one Node process, warms them up, alternates order and measures calling-thread CPU for encoding only. Each module encodes qualities 10 through 90 in steps of ten. PyAV decodes each result. The source luma uses the encoder's full-range BT.601 conversion. For each crop, integrate the difference in log AVIF bytes over the common PSNR interval using shape-preserving cubic interpolation. Average BD-rate percentages across crops. Negative values mean fewer bytes at matched PSNR. The benchmark reports the largest size change at the same quality separately.

## Observations against a0b1df0

| Corpus | Luma BD-rate | RGB BD-rate |
| --- | ---: | ---: |
| 24 Kodak centre crops | −5.52% | −7.62% |
| 16 crops outside the initial parameter sweep | −5.02% | −6.96% |

The initial sweep used images 1, 4, 7, 10, 13, 16, 19 and 22. The 16 other crops were also checked during integration. Images 9 and 20 stayed on the map path and count toward the average. CPU fell 14.5% in a two-round run and 15.8% in four rounds on the development machine. The largest same-quality increase was 0.23%. Benefits concentrate at coarse quantization. At quality 70 the mean matched-luma saving was about 1.7% using local log-size interpolation against the baseline sampled every five quality points.

As a blocking diagnostic, subtract the mean absolute luma jump on the two immediately adjacent lines from the mean jump on 8px grid lines, average over both axes and subtract the source's value. Mean excess contrast at quality 10 fell from 4.98 to 0.73 luma levels. At quality 70 it moved from 0.18 to 0.23. This diagnostic can include real texture and does not measure overall visual quality.

A separate map check used four crops of the repository's reprojection screenshot, a resized centre crop and a synthetic palette tile at qualities 10, 30, 50, 70 and 90. All 60 speed/quality/input combinations at s20 and s50 were byte-identical. Over 24 alternating rounds CPU differed by +0.47% at s20 and +0.03% at s50. These small timing differences varied between runs. Additional checks included grayscale photographs, mixed images, transparency, synthetic gradients and noise. These results cover the measured inputs and runtime only.
