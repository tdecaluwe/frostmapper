# Photo tuning for the tiny C++ AVIF encoder

The tuned lossy colour encoder uses the input planes directly. It has no provider hint or frame-wide map/photo classification. The policy lives in [photo_policy.hpp](tiny/src/photo_policy.hpp).

- **Superblocks** sample two neighbouring differences per 8×8 cell. Each 64×64 region estimates texture, gentle colour changes, flat runs, grey shading and colour repetition. A 3×3 superblock neighbourhood stabilizes these weights. Mixed regions adjust the rate penalty locally. A smoothstep curve reduces the impact of isolated high-contrast samples. Squaring the sparse-palette weight discounts uncertain estimates while keeping the endpoints unchanged.
- **Blocks** use those weights to vary palette, prediction, transform and split trials. Smooth regions get more 32×32 predictions at coarse quantization. A short coefficient scan can stop subdivision at 16×16. An 8×8 prediction can still use four 4×4 transforms. Deterministic spatial rounding converts fractional effort into discrete trials. The extra prediction work fades near lossless and at high speed.
- **AV1 headers** signal intra edge filtering and transform selection at sequence and frame scope. Only these flags use a threshold on the mean prediction weight. Filter targets interpolate in AV1 qindex space, with less luma smoothing on strong gradients. The encoder weights local filter targets by sampled pixel variation before rounding deblocking levels, CDEF strengths and damping. Nearly flat superblocks contribute less to this frame average. It uses one CDEF preset to avoid per-block index bits. AV1 also permits multiple presets.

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
python tools/avif-encoder/compare_maps.py baseline.wasm provider/*.png
```

The benchmark takes one opaque 256×256 centre crop per image and uses speedTune 50/99 (s50) by default. It runs both WASM modules in one Node process, warms them up, alternates order and measures calling-thread CPU for encoding only. Each module encodes qualities 10 through 90 in steps of ten. PyAV decodes each result. The source luma uses the encoder's full-range BT.601 conversion. For each crop, integrate the difference in log AVIF bytes over the common PSNR interval using shape-preserving cubic interpolation. Average BD-rate percentages across crops. Negative values mean fewer bytes at matched PSNR. The benchmark reports the largest size change at the same quality separately.

## Observations against a0b1df0

Across 24 Kodak crops, mean BD-rate changed by −5.68% for luma and −7.68% for RGB. Calling-thread CPU changed by −16.16% in two rounds. All 216 same-quality encodes were smaller. These photos were used during development. The BD-rate is an average over the quality range. Savings concentrate at coarse quantization. At q70 the mean matched-luma estimate was about 2% smaller, using log bytes interpolated against baseline qualities five points apart.

As a blocking diagnostic, subtract the mean absolute luma jump on the two immediately adjacent lines from the mean jump on 8px grid lines, average over both axes and subtract the source's value. Mean excess contrast at quality 10 fell from 4.98 to 0.75 luma levels. At quality 70 it moved from 0.18 to 0.24. This diagnostic can include real texture and does not measure overall visual quality.

## Offline map checks

The map benchmark uses 256×256 RGBA tiles at q70 with greyMono disabled, at s20, s35 and s50. It composites both images over white and reports the observed q70 byte and RGB PSNR changes. To estimate bytes at matched PSNR it interpolates log bytes between consecutive baseline qualities, stepping one quality point at a time from q70 toward q78 or q62. It reports unmatched counts and the 95th percentile of matched changes. Nearly flat PSNR curves can make interpolation unreliable.

The following historical results used quality steps of two.

The first 24 tiles informed tuning. The next 22 exposed a problem with changing the palette thresholds, so they also count as development data. The final 22 were evaluated after freezing the policy and excluding a duplicate. The table shows summed AVIF bytes at matched PSNR and the largest individual increase. Both revisions use a0b1df0 as the reference.

| Sample | Tiles | e64d150 total | Revised total | e64d150 worst | Revised worst |
| --- | ---: | ---: | ---: | ---: | ---: |
| Initial Kartverket | 12 | −1.19% | −1.17% | +0.89% | +0.47% |
| Initial BAS | 12 | +0.06% | +0.002% | +1.38% | +0.71% |
| Additional Kartverket | 12 | +0.12% | +0.10% | +0.63% | +0.68% |
| Additional BAS | 10 | −0.55% | −0.55% | +0.71% | +0.71% |
| Held-out Kartverket | 11 | +0.01% | −0.04% | +0.58% | +0.30% |
| Held-out BAS | 11 | −0.11% | −0.10% | +1.38% | +1.14% |

On the held-out BAS tile with the largest increase, q70 grew from 1,046 to 1,081 bytes (+3.35%) and RGB PSNR rose 0.10 dB. The matched-quality estimate for that tile is +1.14%. Some individual results still regress.

For the held-out sample, the coordinates below use zoom/row/column. The providers can update their imagery.

- Kartverket Topo Web Mercator — 8/75/134, 11/603/1078, 8/75/136, 11/604/1088, 11/580/1064, 8/62/138, 11/500/1105, 8/69/133, 11/557/1067, 8/75/131, 11/601/1053.
- BAS Antarctic basemap — 4/7/8, 5/13/16, 6/33/32, 7/67/65, 8/127/129, 8/118/122, 9/243/249, 10/487/491, 11/977/983, 7/60/61, 6/30/34.

Across all 68 tiles at the three speeds, all 204 decisions to store AVIF or retain the original matched the baseline. Stored bytes including the fallback changed by −0.29% for Kartverket and +0.10% for BAS. Calling-thread CPU changed by −0.52% for Kartverket and −0.22% for BAS across six alternating rounds on the development machine. Small timing differences vary between runs.

The original 24-tile check also covered every integer speed from s20 through s50. All 744 storage decisions matched. Stored bytes changed by −0.22% for Kartverket and +0.03% for BAS. The largest fixed-q70 increases were +1.97% and +1.06% respectively.

### Follow-up on individual regressions

One-point sampling reduced the historical +1.14% matched-size estimate on BAS 7/60/61 at s35 to +0.34%. The observed file still grew 35 bytes and gained 0.10 dB. Report fixed-q points alongside interpolation, particularly for very small files where a change of prediction mode can make the baseline curve uneven.

The follow-up tested 26 additional tiles across both providers. At q70 and the three sampled speeds, the most significant remaining loss was grayscale terrain on BAS 7/63/62. At s20 the revised encoder produced 7,190 bytes versus 6,990 bytes for the baseline, and RGB PSNR fell by 0.96 dB. The estimated matched-size increase was 5.45%. The baseline uses zero primary luma CDEF there. A sweep over all 64 luma CDEF settings on a prototype bitstream with the updated weights recovered only 0.21 dB while preserving byte count. Most of the distortion was already present before CDEF. Disabling intra-edge filtering or removing the relief weight from local search made this case worse. Increasing palette search based on richer colour sketches or a small luma range fixed some sparse palettes while hurting other tiles.

The follow-up retains weighting by local variation. The updated Kodak benchmark measured −5.68% luma BD-rate and −7.68% RGB BD-rate, with 17.21% lower CPU than a0b1df0. On the additional 26 tiles, summed matched-PSNR AVIF bytes changed by +0.54% for BAS and −1.79% for Kartverket versus a0b1df0. The preceding revision measured +0.56% and −1.79%, respectively. At q70, all 78 encodes on the additional tiles had the same byte count as the preceding revision. CPU measurements against that revision ranged from +2.25% to −6.25% for BAS and from +2.80% to −0.10% for Kartverket over two alternating runs. A separate prototype reduced the number of cases dominated by the baseline but added about 2% calling-thread CPU across the expanded map set, so its neighbourhood rate adjustment was dropped.

A direct comparison of reconstructed error after filtering would let the encoder choose CDEF strengths based on their actual effect. The remaining rate-distortion gap also calls for comparing shortlisted prediction and split decisions on locally mixed terrain. Both changes should be evaluated against the current single-pass CPU budget.

### Near-neutral terrain

Relief search also uses mean-square chroma from the existing 8×8 samples. When gentle luma steps persist, the relief weight can extend over a few coloured edges. It fades continuously as the chroma excursions get stronger.

The RMS-chroma variant matches the a0b1df0 output byte for byte on BAS 7/63/62 at q70 and s20, s35 and s50. Over all 31 integer speeds, 18 are byte-identical and the largest fixed-quality increase is 14 bytes (0.20%). Across the 43 earlier BAS tiles at the three sampled speeds, the largest one-point matched-PSNR estimate dropped from +5.45% to +1.18%. Summed matched bytes changed from −0.16% to −0.20% against a0b1df0. The Kartverket matched-PSNR results were unchanged on the 51 earlier tiles and 12 additional tiles. In a four-round comparison with faf126d over the 47 newer tiles, calling-thread CPU changed by −2.43% for BAS and −3.36% for Kartverket. All 141 storage decisions at the three sampled speeds were unchanged. On the 24 Kodak crops, luma and RGB BD-rate both stayed at −5.68% and −7.68% respectively, with 14.10% lower CPU than a0b1df0 in the two-round run.

A second sample of 21 tiles surfaced a separate coastline case on BAS 9/242/250. That sample also informed the choice of mean-square chroma, so it is validation data for this variant. Its s20 matched-PSNR estimate increased from +3.30% to +3.42% against a0b1df0. The output is 3.79% larger at q70, with 0.025 dB higher RGB PSNR. Changing the sequence-level intra-edge flag did not resolve this case. Sweeping the luma CDEF fields on the resulting bitstream recovered only another 0.04 dB. This makes mixed coastline block search a distinct remaining regression.

### Photo search and rate allocation

At photographic superblocks, the encoder raises the price of residual bits in proportion to the square of the existing photo search weight. It evaluates larger predictions earlier as quantization gets coarser and tries fewer chroma angle offsets where the photo search weight is high. All three adjustments share the same local weight, so they fade out together at faster speeds and where the evidence for continuous-tone content is weak.

At speedTune 50/99 the 24 Kodak crops measured an additional 0.51% luma and 0.28% RGB BD-rate saving against a6dc63e, with 7.66% lower calling-thread CPU over three alternating rounds. Twelve additional JPEG photographs from Lorem Picsum measured 0.29% luma and 0.18% RGB BD-rate savings, with 8.78% lower CPU. Against a0b1df0, the revised Kodak run measured −6.20% luma BD-rate, −8.10% RGB BD-rate and −24.16% CPU. The JPEG validation images use the 480×400 renditions of image IDs 18, 25, 28, 29, 39, 42, 58, 64, 76, 82, 96 and 119. Some individual images still show slightly worse matched-PSNR results.

At q70, 343 of 345 encodes from the 115 collected map tiles were byte-identical across s20, s35 and s50. All storage decisions matched a6dc63e. At s50 one Kartverket tile grew by 46 bytes and gained 0.008 dB RGB PSNR. One BAS tile shrank by 11 bytes and lost 0.016 dB. The previously documented coastline regression remains. Map CPU measurements against a6dc63e varied across two sample sets. Kartverket changed by +2.37% on the full sample and −0.13% in a five-round repeat on a subset. BAS changed by −2.28% and −3.11%, respectively.

### Budgeted photo refinements

The photo search sends two optional trials through a shared work balance. A coarse chroma angle winner can ask for its omitted neighbours, and a 16×16 prediction about to stop can ask for an 8×8 partition comparison. The former estimates the return from the reduction in chroma prediction error. The latter uses the variation between sampled reconstruction errors in the four quadrants. The encoder converts estimated distortion savings to bits with the same rate penalty used to compare completed candidates.

At fast settings, superblocks with strong photo evidence transfer a small fraction of the existing stock search budget to these trials. They still have to fit under the existing candidate deadline. The transfer blends out with the existing feedback envelope while the local photo search funds refinements from its cheaper predictions and angle searches. The minimum return falls at slower speeds, where the base search ladders already saturate. The credit has a ceiling near s55 so it stays proportional to the savings that fund it. The encoder debits actual modeled work even when a trial loses. The stats build exposes `photo_trials` and `photo_trial_work`.

Use `compare.py --speed` with `speedTune = (100 - s) / 99` to sample the speed curve. The benchmark reports BD-PSNR at matched bytes and BD-rate at matched PSNR. CPU is measured at the same requested setting for both builds.

With the preceding encoder as the reference, eight Kodak crops produced these matched-size PSNR changes over two alternating runs per setting. The CPU column records calling-thread time.

| Speed | Luma BD-PSNR | RGB BD-PSNR | CPU |
| --- | ---: | ---: | ---: |
| s1 | +0.0052 dB | +0.0020 dB | −1.95% |
| s20 | +0.0327 dB | +0.0166 dB | −1.43% |
| s35 | +0.0279 dB | +0.0118 dB | +3.94% |
| s45 | +0.0238 dB | +0.0110 dB | −0.67% |
| s50 | +0.0066 dB | +0.0045 dB | +5.33% |
| s65 | +0.0090 dB | +0.0046 dB | +1.92% |
| s90 | +0.0074 dB | +0.0051 dB | +6.40% |
| s100 | +0.0082 dB | +0.0061 dB | +1.64% |

All 345 q70 map encodes on 115 tiles at s20, s35 and s50 were byte-identical to the preceding encoder. Four alternating CPU rounds on a subset at those speeds measured −4.44% for Kartverket and −8.24% for BAS. A separate sweep over all 31 speeds from s20 through s50 on the original 24 tiles also matched all 744 encodes byte for byte.

At s50 the full 24-crop Kodak set gained 0.0084 dB luma and 0.0064 dB RGB at matched bytes, using 2.64% more CPU. The 12 JPEG validation crops gained 0.0037 dB luma and 0.0031 dB RGB, using 7.78% more CPU in the two-round run. On that set at s1, luma rose by 0.0040 dB and RGB was effectively flat at −0.0002 dB. The JPEG set gained 0.0235 dB luma and 0.0147 dB RGB at s35 and 0.0051 dB luma and 0.0036 dB RGB at s100. The results are averages across crops at sampled speeds.
