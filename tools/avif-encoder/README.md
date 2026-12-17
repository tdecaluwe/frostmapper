# Photo tuning for the tiny C++ AVIF encoder

The tuned lossy colour encoder uses the input planes directly. It has no provider hint or frame-wide map/photo classification. The policy lives in [photo_policy.hpp](tiny/src/photo_policy.hpp).

- **Superblocks** sample two neighbouring differences per 8×8 cell. Each 64×64 region estimates texture, gentle colour changes, flat runs, grey shading and colour repetition. A 3×3 superblock neighbourhood stabilizes these weights. Mixed regions adjust the rate penalty locally.
- **Blocks** use those weights to vary palette, prediction, transform and split trials. Smooth regions get more 32×32 predictions at coarse quantization. A short coefficient scan can stop subdivision at 16×16. An 8×8 prediction can still use four 4×4 transforms. Deterministic spatial rounding converts fractional effort into discrete trials. The extra prediction work fades near lossless and at high speed.
- **AV1 headers** signal intra edge filtering and transform selection at sequence and frame scope. Only these flags use a threshold on the mean prediction weight. Filter targets interpolate in AV1 qindex space, with less luma smoothing on strong gradients. The encoder averages the local targets before rounding deblocking levels, CDEF strengths and damping. It uses one CDEF preset to avoid per-block index bits. AV1 also permits multiple presets.

The public API, lossless coding and auxiliary alpha coding are unchanged. The fixed-settings fallback retains its original classifier.

## Reproduction

Run from the repository root with Clang and wasm-ld 19, Node 24.6 or later, and Python with NumPy, Pillow, PyAV and SciPy. Provide the [24 Kodak PNGs](https://r0k.us/graphics/kodak/) in filename order.

```sh
git show a0b1df0:src/offline/avif/tiny-cpp.wasm > baseline.wasm
CPP=1 sh tools/avif-encoder/tiny/build_wasm.sh
g++ -std=c++20 -DTINY_CPP_TUNING -Itools/avif-encoder/tiny/src tests/avif-local.cpp -o /tmp/avif-local
/tmp/avif-local
node --test tests/avif-photo-node.mjs
python tools/avif-encoder/compare.py baseline.wasm kodak/*.png --rounds 2
```

The benchmark takes one opaque 256×256 centre crop per image and uses speedTune 50/99 (s50) by default. It runs both WASM modules in one Node process, warms them up, alternates order and measures calling-thread CPU for encoding only. Each module encodes qualities 10 through 90 in steps of ten. PyAV decodes each result. The source luma uses the encoder's full-range BT.601 conversion. For each crop, integrate the difference in log AVIF bytes over the common PSNR interval using shape-preserving cubic interpolation. Average BD-rate percentages across crops. Negative values mean fewer bytes at matched PSNR. The benchmark reports the largest size change at the same quality separately.

## Observations against a0b1df0

| Corpus | Luma BD-rate | RGB BD-rate |
| --- | ---: | ---: |
| 24 Kodak centre crops | −5.68% | −7.69% |
| 16 crops outside the initial parameter sweep | −5.57% | −7.39% |

The initial sweep used images 1, 4, 7, 10, 13, 16, 19 and 22. The 16 other crops were also checked during integration. Calling-thread CPU fell 18.56% in two rounds. All 216 same-quality encodes were smaller. Savings concentrate at coarse quantization. At quality 70 the mean matched-luma saving was about 2% using local log-size interpolation against the baseline sampled every five quality points.

As a blocking diagnostic, subtract the mean absolute luma jump on the two immediately adjacent lines from the mean jump on 8px grid lines, average over both axes and subtract the source's value. Mean excess contrast at quality 10 fell from 4.98 to 0.75 luma levels. At quality 70 it moved from 0.18 to 0.24. This diagnostic can include real texture and does not measure overall visual quality.

## Offline map checks

For each provider, compare 12 decoded 256×256 RGBA tiles at quality 70 with greyMono disabled and every integer speed from s20 through s50. Stored bytes include original files when the AVIF fails the half-size rule. CPU uses 12 warmed alternating rounds at s20, s35 and s50. Small timing differences vary between runs.

| Provider | Stored bytes | CPU | Byte-identical AVIFs | Largest AVIF increase |
| --- | ---: | ---: | ---: | ---: |
| Kartverket Topo, z8 and z11 | −0.275% | −0.38% | 118/372 | +1.91% |
| BAS Antarctic basemap, z3–11 | +0.041% | −1.19% | 249/372 | +1.06% |

All 744 storage decisions matched. Six AVIFs grew over 1%, all with higher RGB PSNR. The largest increase was 613 bytes at s42 on Kartverket z11 row 590 column 1054, with a gain of 0.11 dB. Some other encodes lost quality, including a 0.14 dB drop on BAS. These fixed-quality comparisons cover the sampled inputs and runtime only.

For a local matched-quality estimate, composite the source and decoded tiles over white and match the new q70 RGB PSNR against the baseline at two-quality-point intervals around q70. Interpolate log bytes within the nearest bracketing pair. Across s20, s35 and s50, summed AVIF bytes changed by −1.19% for Kartverket and +0.06% for BAS. The largest estimated increases were +0.89% and +1.38% respectively. This estimate excludes the storage fallback and can be sensitive to nearly flat PSNR curves.
