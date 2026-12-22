# Photo tuning for the tiny C++ AVIF encoder

The tuned lossy colour encoder uses the input planes directly. It has no provider hint or frame-wide map/photo classification. The policy lives in [photo_policy.hpp](tiny/src/photo_policy.hpp).

- **Superblocks** sample horizontal, vertical and diagonal differences per 8×8 cell. Each 64×64 region estimates texture, gentle colour changes, flat runs, grey shading and colour repetition. A 3×3 superblock neighbourhood stabilizes these weights. Mixed regions adjust the rate penalty locally. A smoothstep curve reduces the impact of isolated high-contrast samples. Squaring the sparse-palette weight discounts uncertain estimates while keeping the endpoints unchanged.
- **Blocks** use those weights to vary palette, prediction, transform and split trials. Smooth regions get more 32×32 predictions at coarse quantization. A short coefficient scan can stop subdivision at 16×16. An 8×8 prediction can still use four 4×4 transforms. Deterministic spatial rounding converts fractional effort into discrete trials. The local preference applies at every speed. Additional predictions compete on estimated compression return per unit of work.
- **AV1 headers** signal intra edge filtering and transform selection at sequence and frame scope. Only these flags use a threshold on the mean prediction weight. Filter targets interpolate in AV1 qindex space, with less luma smoothing on strong gradients. The encoder weights local filter targets by sampled pixel variation before rounding deblocking levels, CDEF strengths and damping. Nearly flat superblocks contribute less to this frame average. It uses one CDEF preset to avoid per-block index bits. AV1 also permits multiple presets.

The public API, lossless coding and auxiliary alpha coding are unchanged. The fixed-settings fallback retains its original classifier.

## Reproduction

Run from the repository root with Clang and wasm-ld 19, Node 24.6 or later, and Python with NumPy, Pillow, PyAV and SciPy. Provide the [24 Kodak PNGs](https://r0k.us/graphics/kodak/) in filename order.

```sh
git show a0b1df0:src/offline/avif/tiny-cpp.wasm > baseline.wasm
CPP=1 sh tools/avif-encoder/tiny/build_wasm.sh
g++ -std=c++20 -DTINY_CPP_TUNING -Itools/avif-encoder/tiny/src tests/avif-local.cpp -o /tmp/avif-local
/tmp/avif-local
src=tools/avif-encoder/tiny/src
clang --target=wasm32 -O2 -flto -ffreestanding -nostdlib -mbulk-memory -msimd128 \
  -fsanitize=signed-integer-overflow -fsanitize-trap=signed-integer-overflow \
  -fno-exceptions -fno-rtti -ffp-contract=off -DTINY_CPP_TUNING -I"$src/fs" -I"$src" \
  -Wl,--no-entry -Wl,--export=check_simd -Wl,-z,stack-size=1048576 \
  tests/avif-simd.cpp -x c++ "$src/tavif.c" -x c "$src/wasm_api.c" -o /tmp/avif-simd.wasm
node -e 'const m=new WebAssembly.Module(require("node:fs").readFileSync("/tmp/avif-simd.wasm")); require("node:assert").equal(new WebAssembly.Instance(m).exports.check_simd(),59050)'
node --test tests/avif-photo-node.mjs
python tests/avif-corner.py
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

### Partition search and rate allocation

The local measurements describe prediction errors. For four samples on a square, compute the absolute difference between the sums on its two diagonals. A linear ramp, a repeated column or a repeated row gives zero. Use adjacent samples for luma and a two-pixel spacing for chroma to capture variation across interpolated samples. Count small nonzero differences (1–16 for luma and 1–6 for the sum of the two chroma differences) and exact predictions on all three planes. The counts come from 64 squares per superblock. The chroma and exact rates also have a local 3×3 mean. No neighbour can veto the search, and the measurements do not propagate along the coding order.

1. **Reprioritize existing candidates at every speed.** When both luma and chroma have frequent small residuals, a smaller predictor can cost more bits while leaving much the same error after quantization. The preference for retaining a shortlisted parent grows between qindex 68 and 152. Exact diagonal predictions separately reduce the amount of identity transform and chroma angle work that can be dropped. The resulting rate adjustment replaces the corresponding part of the fast search penalty.
2. **Add candidates according to marginal return.** An 8×8 or 16×16 prediction missing from the shortlist uses a return curve from 6.4 to 4.4 in the stock allocator's price units. A new 32×32 trial uses 4.6 to 3.4 and gets less weight on highly textured blocks. These are estimated relative returns. As the price falls, each curve grows from zero to full activation. The existing deeper search widens coverage to finer quantization on frequent small gradients around s45–s50. It fills only the remaining share.

When the fast chroma search defers DC, the encoder estimates how many bits the fitted chroma-from-luma (CfL) slopes cost compared with DC. It uses the current mode, joint sign and magnitude probabilities. At coarse qindex it charges more when the slopes explain little of the prediction error.

At fine quantization, a slope can transfer high-frequency luma detail into chroma. A reduction in prediction error may save few bits once the residual is coded. For a block of side n, let D and C be the summed squared chroma prediction errors with DC and CfL. When the fast search would skip DC, compare D − C with the extra syntax bits times C / n² and a local multiplier. This approximates the bit saving from the fractional reduction in residual energy. The charge vanishes for a perfect fit. The comparison can substitute DC for CfL and leaves an already scheduled comparison of both transforms intact.

The multiplier uses only this superblock's measured rates. Multiply the two small-residual frequencies and subtract the exact prediction frequency. Between 0.5 and 0.75, ramp the multiplier from zero to 24 ln(2). The scale is empirical and discounts spatial correlation. It retains full strength through qindex 56 and decreases linearly to zero at 112, where the coarse charge begins. Neither calculation adds a slope or transform trial.

The gradient interpolation for deblocking, CDEF, edge prediction and the existing search budget still uses the original weighted count of small steps, flat runs and colour occupancy. The new partition and CfL estimates do not require a minimum gradient weight in surrounding blocks.

### DC precision at prediction boundaries

A 32×32 block can correct a DC rounding error inherited from a smaller transform. Skipping it can copy a colour error of one or two levels into many later blocks. For an otherwise accurate DC skip, the encoder measures the DC levels on the actual prediction edges and checks whether one nonzero level would reduce each plane's squared error. The candidate uses the decoder's integer inverse transform. A sampled estimate must also pass an exact check over all 1,024 samples of the affected plane.

The encoder compares the eligible plane combinations using rounded RGB values and the sampled source mean. It weights the potential gain by the fraction of samples that would repeat the corrected colour locally, to the right, below and diagonally. A corrected reference can carry that weight through subsequent skips. The comparison charges current AV1 symbol costs and the existing speed curve's marginal price for the refinement. A winning correction changes only DC levels and the skip flag. The parent partition comparison uses the current block's error and rate, without the forecast for later predictions.

### Results before separating the two decisions

At speedTune 50/99 the 24 Kodak crops measured an additional 0.51% luma and 0.28% RGB BD-rate saving against a6dc63e, with 7.66% lower calling-thread CPU over three alternating rounds. Twelve additional JPEG photographs from Lorem Picsum measured 0.29% luma and 0.18% RGB BD-rate savings, with 8.78% lower CPU. Against a0b1df0, the revised Kodak run measured −6.20% luma BD-rate, −8.10% RGB BD-rate and −24.16% CPU. The JPEG validation images use the 480×400 renditions of image IDs 18, 25, 28, 29, 39, 42, 58, 64, 76, 82, 96 and 119. Some individual images still show slightly worse matched-PSNR results.

At q70, 343 of 345 encodes from the 115 collected map tiles were byte-identical across s20, s35 and s50. All storage decisions matched a6dc63e. At s50 one Kartverket tile grew by 46 bytes and gained 0.008 dB RGB PSNR. One BAS tile shrank by 11 bytes and lost 0.016 dB. The previously documented coastline regression remains. Map CPU measurements against a6dc63e varied across two sample sets. Kartverket changed by +2.37% on the full sample and −0.13% in a five-round repeat on a subset. BAS changed by −2.28% and −3.11%, respectively.

### Budgeted refinements

The encoder sends two optional trials through a shared work balance. A coarse chroma angle winner can ask for its omitted neighbours, and a 16×16 prediction about to stop can ask for an 8×8 partition comparison. The former estimates the return from the reduction in chroma prediction error. The latter uses the variation between sampled reconstruction errors in the four quadrants. The encoder converts estimated distortion savings to bits with the same rate penalty used to compare completed candidates.

At fast settings, superblocks with frequent small gradients and many distinct colours transfer a small fraction of the existing stock search budget to these trials. They still have to fit under the existing candidate deadline. The transfer blends out with the existing feedback envelope while the local search funds refinements from its cheaper predictions and angle searches. The minimum return falls at slower speeds, where the base search ladders already saturate. The credit has a ceiling near s55 so it stays proportional to the savings that fund it. The encoder debits actual modeled work even when a trial loses. The stats build exposes `photo_trials` and `photo_trial_work`.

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

### Residual measurements and parent trials

Against ff15d1f, 24 Kodak centre crops gave the following changes in RGB PSNR at matched total AVIF bytes and mean BD-rate at matched RGB PSNR. Each curve used qualities 5, 12, 20, 30, 40, 55, 70, 85, 95 and 98 with interpolation in log file size. Both encoders ran at the same requested speed. The results here do not adjust for CPU differences.

| Speed | 0.35 bpp | 1 bpp | 3 bpp | Mean BD-rate | Worst crop BD-rate |
| --- | ---: | ---: | ---: | ---: | ---: |
| s1 | +0.3158 dB | +0.0692 dB | −0.0004 dB | −3.20% | −0.59% |
| s8 | +0.2584 dB | +0.0629 dB | −0.0006 dB | −2.37% | −0.58% |
| s20 | +0.2040 dB | +0.0435 dB | −0.0019 dB | −1.84% | −0.31% |
| s32 | +0.2426 dB | +0.0614 dB | −0.0015 dB | −2.24% | −0.43% |
| s42 | +0.1772 dB | +0.0331 dB | −0.0001 dB | −1.80% | −0.22% |
| s46 | +0.1844 dB | +0.0452 dB | −0.0021 dB | −2.31% | −0.36% |
| s50 | +0.0005 dB | +0.0009 dB | +0.0000 dB | −0.17% | +0.10% |
| s68 | +0.0054 dB | +0.0009 dB | +0.0000 dB | −0.19% | +0.12% |
| s99 | +0.0069 dB | +0.0008 dB | +0.0000 dB | −0.19% | +0.05% |
| s100 | +0.0091 dB | +0.0008 dB | +0.0000 dB | −0.20% | +0.04% |

At s32 and 0.35 bpp, the 12 JPEG crops gained 0.021 dB and seven additional test images gained 0.172 dB on average. In six rotating batches of the 12 odd-numbered Kodak crops at qualities 12, 20, 30 and 40, total calling-thread CPU changed by −11.07%, −9.83%, −13.35% and −18.02% at s1, s8, s20 and s32, respectively. Using two identical reference instances gave differences of +0.54%, +4.17%, +0.55% and −0.03% in those same runs. Individual timings fluctuate substantially.

### Full Kodak frames

The research build uses larger buffers and a work budget scaled by image area. The production encoder targets 256×256 tiles. The first comparison against ff15d1f covers Kodak 01, 03, 08, 09, 15 and 21 at their original dimensions. Its CPU estimates apply the median of three paired timing ratios to archived reference timings. The build includes DC refinement, which left all 2,400 Kodak crop outputs unchanged.

| Speed | bpp | RGB PSNR vs ff15d1f at equal bytes | Estimated CPU change |
| --- | ---: | ---: | ---: |
| s1 | 0.35 | +0.262 dB | −4.26% |
| s32 | 0.35 | +0.192 dB | −11.80% |
| s99 | 0.35 | +0.019 dB | +0.41% |
| s1 | 1 | +0.058 dB | −2.22% |
| s32 | 1 | +0.041 dB | +0.54% |
| s99 | 1 | +0.001 dB | −1.39% |
| s1 | 3 | −0.0003 dB | −3.03% |
| s32 | 3 | −0.002 dB | −2.73% |
| s99 | 3 | 0.000 dB | +5.59% |

### Matched CPU and file size on all 24 Kodak frames before fine chroma pricing

This comparison uses all 24 original 768×512 or 512×768 frames. Both encoders ran on the same host, first on the six frames above and then on the remaining 18. The native reference uses libavif 1.2.1 with libaom 3.12.1 at exposed speeds 5–10. Both paths use full-range BT.601 4:4:4. Frostmapper starts with RGBA. Native timing starts after RGB conversion.

The table reports mean RGB PSNR differences in dB. Positive values favour Frostmapper. Each photo and speed used ten qualities and three CPU measurements per quality. For each photo, interpolate RGB PSNR and median log CPU against log AVIF size with a shape-preserving cubic. Then interpolate linearly over log CPU along the best native results at that size. All 720 comparisons were within the measured ranges. Each photo has equal weight.

| Speed | 0.35 bpp | 1 bpp | 3 bpp |
| --- | ---: | ---: | ---: |
| s1 | −0.033 | −0.088 | −0.074 |
| s8 | +0.041 | −0.094 | −0.218 |
| s20 | +0.100 | −0.051 | −0.116 |
| s32 | +0.048 | −0.001 | −0.031 |
| s42 | +0.028 | +0.035 | −0.019 |
| s46 | +0.028 | +0.030 | +0.134 |
| s50 | +0.082 | +0.075 | +0.210 |
| s68 | +0.089 | +0.087 | +0.203 |
| s99 | +0.061 | +0.087 | +0.201 |
| s100 | +0.076 | +0.078 | +0.207 |

The mean shortfall from a 0.5 dB lead ranges from 0.290 dB at s50 and 3 bpp to 0.718 dB at s8 and 3 bpp. Small differences are sensitive to timing. Computing the mean separately for each timing repeat gave spreads of up to 0.074 dB.

At unchanged CPU the estimated size reduction needed is 4.2–11.7% across the 30 sampled combinations. For each photo, evaluate the current file size curve at the matched libaom score plus 0.5 dB, then calculate the fraction of those bytes that would have to be removed to return to the original target size.

### Intermediate comparisons

Use the same six full frames for quick trials, Kodak 10, 13, 14, 16, 19 and 23. The selection takes one frame from each consecutive group of four when sorted by mean absolute luma step. Among subsets with two portraits and four landscapes, it minimises the squared distance between the six sorted ranks and the six group centres for each of six source statistics. These are mean absolute luma step, mean absolute mixed luma difference, fraction of luma steps of at least 32, horizontal versus vertical step imbalance, mean absolute chroma step and mean chroma magnitude. Selection uses only the source pixels and has no effect on encoder decisions.

On this build, the six-frame mean differed from the full mean by 0.025 dB on average in absolute terms. The largest difference was 0.064 dB at s1 and 0.35 bpp. Recheck changes on all 24 frames before drawing conclusions about the full set.

### Individual tile checks

On 63 Kartverket and 52 BAS tiles, 2,989 of 2,990 encodes matched ff15d1f byte for byte. The grid covered q70 at s1, s32, s35, s50 and s99, q95 at s1, s32 and s50, and q12, q25 and q40 at s1, s8, s20, s32, s42 and s50. One Kartverket tile at s8 q40 grew from 11,181 to 11,182 bytes and gained 0.0045 dB. At q70 and s35, median paired per-tile CPU changed by +0.00% for Kartverket and +0.01% for BAS. Individual measurements were noisy even between identical controls. The largest increase in Wasmtime fuel on a single tile was 0.283% across q70 at s1 and s35 and q40 at s8 and s32. Fuel counts abstract operations and cannot bound CPU time. Previously documented differences from older baselines remain.

In 16 synthetic composites of map and photograph, every whole-image and masked map-region RGB BD-PSNR change was positive at s1 and s32 against ff15d1f. Mean gains over the overlapping size ranges were 0.064 and 0.046 dB for the whole images and 0.133 and 0.111 dB for the map regions. In the previous worst s32 region, DC refinement moved the matched-size result from −0.395 to +0.186 dB. At fixed q25 this region went from −5.20 to +0.38 dB at s32, still 44 bytes smaller than ff15d1f. At s1 q25 it remained 1.75 dB below ff15d1f. Synthetic grey, palette, gradient, noise and line-art controls remained byte-identical. Some synthetic mixed and alpha inputs grew by up to 80 bytes.

A separate set of 48 composites tested corners, diagonal boundaries and transparency. Four masks had no visible map pixels. Across the other 44, mean map-region BD-PSNR changed by +0.152, +0.107 and +0.085 dB at s1, s8 and s32. Ten of the 132 individual comparisons lost quality, with the largest loss at s8 (−0.221 dB). The worst fixed-quality loss was −3.71 dB at s8 q12 in a different region, with a 143-byte reduction. These tests still show individual regressions.

### Fine chroma pricing results

The same 24 full frames gave these results at 3 bpp. The gain column compares RGB PSNR at the same AVIF size against the preceding build. The last two columns compare with libaom at matched size and estimated CPU time.

| Speed | Gain in dB | Frames improved | Previous lead in dB | Updated lead in dB |
|---|---:|---:|---:|---:|
| s1 | +0.001 | 8 | −0.074 | −0.070 |
| s8 | +0.103 | 24 | −0.218 | −0.121 |
| s20 | +0.060 | 17 | −0.116 | −0.050 |
| s32 | +0.009 | 17 | −0.031 | −0.021 |
| s42 | +0.041 | 24 | −0.019 | +0.026 |
| s46 | +0.004 | 15 | +0.134 | +0.135 |

At these six speeds and qualities 70, 85, 95 and 98, each point uses the previous CPU measurement multiplied by the median ratio of three alternating pairs of CPU measurements. The remaining points retain their original timings. All 384 outputs at the four higher speeds and these qualities were byte-identical. All 240 q55 outputs also matched. Lower qualities fall outside the new adjustment. At 1 bpp, s8 gained 0.013 dB at matched size and the other mean gains were within 0.003 dB of zero. The fitted curves at 0.35 bpp moved by less than 0.001 dB on average at each speed. Across the 30 rates and speeds the shortfall from a 0.5 dB lead is now 0.290–0.621 dB.

Against the preceding build all 2,185 real tile encodes were byte-identical. The 115 tiles ran at q70 and q95 at s1, s8, s20, s32, s42, s46, s50 and s99, plus q85 at s8, s20 and s32. At s8 q85 median paired per-tile CPU changed by −0.01% on Kartverket and +0.01% on BAS. Individual CPU timings varied widely, including between identical controls. The largest measured increase in Wasmtime fuel across these tiles at q85 and s8 or s32 was 0.015%.

Against ff15d1f, nine of 132 visible regions in the boundary tests still lost quality at matched size. The worst loss was 0.211 dB at s8. Against the preceding build the largest region loss was 0.026 dB, and mean changes at s1, s8 and s32 were +0.001, +0.010 and +0.004 dB. All 16 composites in the separate mixed set still gained on both the whole image and the map region at s1 and s32 against ff15d1f.

### SIMD gradient and prediction checks

The C++ WASM path sums gradients for directional predictions and partition activity in groups of eight. If the directional energy could exceed exact integer precision in a float, it uses the original order of additions. The three smooth predictors and Paeth share a luma scan and compute their absolute errors as the pixels are generated. The search budget still charges the four logical predictions. This optimization adds 1,769 bytes to the uncompressed module.

The direct test checks 4,096 prediction blocks and their error scores at sizes 8 through 64, including high contrast and frame edges. Against the preceding WASM, all 690 real tile encodes (115 tiles at s1, s8 and s32, q25 and q70), 720 Kodak crop encodes and 640 synthetic controls were byte-identical. At s1 q35 median per-tile CPU fell 0.34% for Kartverket and 9.05% for BAS. Individual CPU results were noisy, including the identical-build controls. At q35 and s1 or s32, Wasmtime fuel fell by at least 1.54% on every sampled tile.

At the measured quality nearest 0.35 bpp in log size for each frame and preset, all 240 full Kodak files across the ten sampled speeds matched the earlier digests. Each pair ran twice in opposite orders. Total thread CPU fell 0.61%. The s1 reading rose 5.32% in that sweep. An isolated eight-round repeat on all 24 frames reduced s1 CPU by 4.64% in total, with decreases in all eight rounds. Across 18 batches of the six intermediate frames per speed at s1, s8, s20, s32, s42, s50 and s99, total CPU fell 2.49% relative to the mean of two controls. The controls differed by 1.49%. These timings do not establish a gain at every speed. The matched libaom comparison above predates the SIMD change.

### Constant luma reference edges

When the top, left, corner, and extended reference samples all have the same value, every luma mode and angular offset predicts that value. The encoder shares the prediction and its absolute error score. It keeps the original mode order, signaling costs, directional filter cache, and work charges.

All 720 sampled full-frame Kodak encodes matched the preceding encoder byte for byte across 24 frames, ten speed checkpoints, and three rates. All 4,600 standalone map encodes across ten presets and four qualities matched byte for byte, as did 448 encodes of 16 mixed photo and map inputs. On 115 standalone map tiles at quality 35, repeated Node timings at s1, s8, s32 and s99 measured a pooled BAS CPU reduction of 3.29%. Kartverket moved by +0.26%, with a 95% tile bootstrap interval from −0.39% to +0.95%. Wasmtime fuel decreased on all 208 BAS comparisons. The largest fuel increase on Kartverket was 0.036%. On the largest Kartverket timing outlier, three warmed default-Node runs changed total CPU by +1.58%, +1.21%, and −2.78%. A run with Liftoff disabled changed it by +0.29%. Its measured Wasmtime instruction count fell by 0.10%, and the repeated timings leave a per-tile CPU bound unresolved.

The direct test verifies constant predictions and the corresponding cache and work accounting for 8,235 combinations. It covers all supported block sizes, extreme pixel values, available references, and both intra edge filter types and their upsampling configurations.

### C++ WASM optimization level

The C++ WASM build uses `-O3 -flto`. On six full Kodak frames at 0.35, 1 and 3 bpp, CPU summed over the three rates fell by 1.69%, 2.73%, 0.96% and 2.65% at s1, s8, s32 and s99, respectively. Timing used six alternating rounds with two identical `-O2` controls. The controls differed by −2.19%, −1.25%, +0.12% and −0.49%. The gzipped module grew from 110,338 to 119,564 bytes.

On all 115 Kartverket and BAS tiles at q35, each of the 460 checks across the four presets used fewer Wasmtime instructions. The per-layer median reduction ranged from 2.39% to 3.59%. Longer warmed Node runs on eight timing outliers had median reductions from 1.28% to 5.06%. Three pooled per-tile times rose by 0.21–1.05% on those repeats, within the variation between the identical controls.

All 4,600 sampled standalone map files, 448 mixed composites, and 640 synthetic cases matched the previous build byte for byte. The 720 full Kodak encodes at the sampled qualities nearest 0.35, 1 and 3 bpp also matched byte for byte across all ten presets. Wasmtime instruction counts fell by 0.51–2.80% on each of those full-frame checks.

The direct comparison against ff15d1f covers those same 115 tiles at ten presets and four qualities. Of 4,600 pairs, 4,454 matched byte for byte. Seven files grew by one byte and gained PSNR. Four preset and quality pairs on one Kartverket tile lost 0.0175 dB at the same size. A sweep of q1–99 for that tile gave +0.0021 dB integrated at matched size. Across the four tiles with either a fixed-quality byte increase or PSNR loss, the worst integrated change was −0.0002 dB.

### Skipped chroma prediction

A skipped 64×64 superblock uses four 32×32 chroma predictions. Each DC prediction is constant, so the encoder keeps four values per plane and computes the internal edge sums directly. It writes the winning pixels after palette selection. The SIMD test compares 1,024 of these predictions and squared errors against the ordinary prediction path, in addition to the 4,096 luma checks.

Once the partition is fixed, a uniform reconstructed edge supplies a possible horizontal or vertical prediction for both chroma planes. The encoder compares sampled RGB distortion in each affected quadrant, weighted by squared source opacity. It prices mode and angle symbols against the DC and palette flags, using the existing work price. A one-level chroma change can shift one RGB component by two and green by one. The estimate reserves five squared RGB levels for rounding, then scales that reserve with the remaining squared chroma error to account for propagation. No new transforms are evaluated. The test also verifies both copy directions and zero opacity.

Against the preceding SIMD build, 1,122 of 1,150 real map encodes at q25 were byte-identical. The other 28 improved visible RGB PSNR by 0.026 to 1.984 dB at fixed quality. File size changed by −6 to +2 bytes per tile, totaling −33 bytes. This covers 115 distinct tiles at s1, s8, s20, s32, s42, s46, s50, s68, s99 and s100. All 640 synthetic controls and 576 boundary encodes matched byte for byte. One of 192 mixed encodes changed, improving the masked region by 2.039 dB at a cost of one byte.

Nine small BAS tiles were also tested at every q1–99 at s1, s8, s32 and s99. All 103 changed files improved RGB PSNR at fixed quality. Across the 36 tile and speed pairs, mean matched-size BD-PSNR changed by +0.004 dB, with five negative changes and a worst result of −0.012 dB. This integrates monotone cubic interpolation on the overlapping log-size range of the best measured lossy points. At q35 the largest Wasmtime fuel increase across 115 tiles at s1 and s32 was 0.004%. At s1 median per-tile thread CPU changed by +0.19% for Kartverket and 0.00% for BAS. The identical-build control gave +0.18% and 0.00%. Individual wall-clock and CPU measurements remain noisy.

The 240 full Kodak encodes near 0.35 bpp remained byte-identical. Summed thread CPU changed by −0.25%. The initial +5.37% at s1 did not reproduce in eight pinned repetitions, which gave −0.09% in total. This check leaves the photo PSNR gap open.

### Chroma DC work and selective comparisons

The fast chroma path sums the available neighbours directly for the DC value, deferring directional edge preparation until a directional trial needs it. It reuses the DC prediction and squared error for zero slopes and subsequent directional screening. Logical work charges stay the same so that this change alone leaves the search choices intact.

The direct WASM test now covers 6,144 blocks. This optimization alone produced identical bytes on all 690 real tile checks (115 tiles at q25 and q70, s1, s8 and s32), 720 Kodak crops, 640 synthetic controls and 240 full Kodak encodes near 0.35 bpp. Summed calling-thread CPU on those full frames fell 2.11%. The per-speed totals ranged from −6.39% at s1 to +0.21% at s42. At s1 q35 median per-tile CPU changed by +0.01% for Kartverket and −0.01% for BAS. Wasmtime fuel fell on all 230 tile checks at s1 and s32 at that quality.

An optional search now compares the actual coded costs of DC and CfL when the fine-quantization estimate would otherwise skip DC. Let G be the predicted squared error reduction and C the charge for signalling the slopes in those units. For G ≥ C > 0 the estimate of recoverable bits is the extra syntax cost in bits times 2C / (G + C), scaled by the local AC multiplier divided by 24 ln(2). A strong fit leaves little to recover. The DC allowance uses the existing 1.8% work curve scaled by the same local factor, with a carry limit of two superblocks of unscaled credit. The estimated return must pay for two transforms at the current marginal work price. The encoder charges actual work even when the trial loses. The ordinary feedback counters also see the work.

On 24 full Kodak photos at 3 bpp the additional comparisons improved mean RGB PSNR at equal size by 0.001, 0.016, 0.011, 0.002, 0.009 and 0.002 dB at s1, s8, s20, s32, s42 and s46 respectively. All 24 improved at s8. Mean changes at 1 bpp were within 0.003 dB and at 0.35 bpp within 0.001 dB. All 384 q70, q85, q95 and q98 outputs at s50, s68, s99 and s100 and all 240 q55 checks were identical to the earlier digests. Three paired timing ratios per frame and quality updated the prior CPU calibration for the six affected speeds at those four higher qualities. The remaining points retain their earlier timings. The estimated gap to the +0.5 dB lead over libaom is 0.290–0.601 dB across the 30 sampled points. In a separate two-pair timing check near 3 bpp against the skipped-chroma build, both changes together reduced total thread CPU by 0.86% over the six speeds, with per-speed changes from −3.89% to +1.30%.

The additional comparisons left all 2,070 real map files byte-identical at q70, q85 and q95 across the six speeds. Against the skipped-chroma build, median s8 q85 per-tile CPU changed by +0.01% for Kartverket and −0.01% for BAS. The duplicate controls gave +0.03% and 0.00%. Individual readings varied by over 20% even between identical builds. Wasmtime fuel never increased for these 115 tiles at q85, s8 and s32.

Mixed-image results depend on the comparison. At s32 q85 a nearly uniform BAS region lost 0.400 dB from 55.680 dB as the file shrank 23 bytes. The full image lost 0.007 dB. Over q55–99 at matched size, that region gained 0.037 dB. The initial composite check covered 44 visible boundary regions and 16 mixed images at four speeds, fitting curves through q55, q70, q85, q95 and q98. For 31 image and speed pairs with a loss above 0.005 dB on either fitted curve or 0.05 dB at a tested fixed quality, a second check used every integer q55–99. The worst regional losses in that check were 0.017 dB on a boundary and 0.009 dB on a mixed image. These checks compare the extra search against the optimized control. Earlier boundary losses against ff15d1f remain open.

A separate check compared this build directly with ff15d1f on the nine boundary and speed pairs previously showing a regional loss. The ten-quality fit again gave nine losses, with a worst result of −0.208 dB. Using every integer q5–98 on the same cases gave seven gains and two losses, −0.032 dB and −0.022 dB. In the q30–55 part of the curves those two losses were larger at −0.132 and −0.099 dB. Whole-image gains over q5–98 ranged from +0.024 to +0.199 dB. This is a selected subset. The other boundary cases have yet to receive the same dense check against ff15d1f.

### Transparent blocks at the end of a frame

Filling transparent pixels from the last visible colour in a row can extend horizontal stripes far beyond the visible edge. While filling these pixels, the tuned encoder records the last superblock in raster order that could affect any visible sample. It extends the visible coordinates by 16 pixels to cover deblocking, CDEF taps and the 8×8 direction calculation. For lossy colour with lossless alpha, each subsequent 64×64 block uses skipped DC prediction. There is no visible distortion to trade against rate there. The preceding blocks retain their normal search, reference samples and entropy contexts. With lossy alpha the decoder could expose hidden colours, so the encoder retains the usual search everywhere.

Against the preceding build, 1,680 of 1,725 real tile files matched exactly at s1, s8, s32 and q12, q25, q40, q70, q95. The other 45 were smaller. The same three tiles and five boundary images were checked at all integer q5–98 at these speeds. All 846 real encodes and 1,410 boundary encodes shrank. Total size fell 1.76% and 1.62% respectively on those affected cases. All visible YUV values and alpha payloads matched exactly. The three real tiles also shrank at s20, s42, s46, s50, s68, s99 and s100 at q0, q25, q55, q70, q95 and q99. Lossless colour and lossy alpha controls were unchanged. A 48×48 corner in the decoded test includes a single pixel of opacity 1 at the filter margin.

At q40 the three tiles used 7.30% to 15.60% less Wasmtime fuel at s1 and s32. The maximum increase on any other real tile was 0.008%. At s8 the median per-tile CPU change was +0.03% for Kartverket and 0.00% for BAS, compared with +0.02% and +0.03% for duplicate controls. Individual CPU readings remain noisy. The 240 full Kodak checks near 0.35 bpp matched the previous digests. Total thread CPU changed by −0.47% with per-speed changes between −3.73% and +2.40%.

Against ff15d1f, none of 1,380 real encodes at s1, s8, s32 and q25, q40, q70, q95 lost visible RGB PSNR. Of these, 1,330 were identical, 36 shrank with unchanged quality and 14 improved quality. Seven of the 14 grew by one or two bytes. Total size decreased by 2,404 bytes on Kartverket and 1,196 bytes on BAS.

The dense boundary comparison now covers all 44 visible regions at each of s1, s8 and s32. Mean matched-size gains against ff15d1f over q5–98 were +0.172, +0.140 and +0.093 dB inside the regions. The earlier −0.032 and −0.022 dB cases now gain 0.083 and 0.009 dB. Two different s32 cases still show small losses over that range, −0.009 dB inside one region and −0.009 dB on another whole image. Narrower ranges show larger losses, including −0.204 dB in one region over q5–30. These results do not establish uniform improvement at individual rates.

### Fractional transform targets

The output and reference pixels remain eight-bit. At fine quantization, rounding the RGB input to YUV before the forward transform discards information that can affect many coefficient decisions. The encoder now prepares fractional transform targets once per 64×64 superblock. Luma uses the unrounded BT.601 conversion. Chroma uses the least-squares fit of the two BT.601 chroma columns to the original RGB minus the current reconstructed luma. This allows the chroma transform to compensate for part of the luma error. Each transform, its skip alternative and the explicit pixel reconstruction checks use the same target.

The transform weight comes from 64 samples in the current superblock. At two-pixel spacing, compute the mixed difference of each RGB channel before rounding any pixel to YUV. Subtract the green difference from red and blue, then apply the two fixed-point BT.601 chroma rows. A neutral variation and a linear ramp both give zero. This preserves small colour differences that would otherwise round away, and avoids creating false colour differences on a ramp.

Count the samples with combined absolute chroma difference strictly between zero and six. Subtract the fraction of jointly exact predictions from that fraction. Let t rise linearly from zero to one between 0.625 and 0.875, allowing for uncertainty in the 64 samples. The correction uses 1 − (1 − t)⁴, multiplied by a separate linear quality weight that falls from full at AV1 qindex 64 to zero at 112. The encoder skips the RGB reads when even 64 supporting samples would give zero weight. This changes the target of existing trials at every speed without adding search trials or frame syntax.

Three independent changes reduce work. The reverse coefficient scan uses its accumulated rate as the cost of the removable tail before adding the current symbol. The first transform writes directly to the destination buffer. A 32×32 transform with no coefficients reuses the initial residual energy, and nonzero transforms use the vector pixel error kernel. The original and simplified reverse scans agreed on all levels, rate, distortion and end positions for 100,000 randomized transforms.

The WASM test compares the vector calculations against scalar BT.601 normal equations for three weights and all combinations of the four transform sizes and three planes. It also checks a linear ramp, neutral differences, a large edge and small colour changes.

#### Initial fractional targets with chroma measured after rounding

Compared with the preceding transparent-suffix build, all 2,300 real map outputs were byte-identical. This covers 63 Kartverket and 52 BAS tiles at q55, q70, q85, q95 and q98 at s1, s8, s32 and s99. At q85 the median Wasmtime fuel change was −1.47% and −1.15% respectively at s1, and −1.42% and −1.09% at s32. The largest individual increase was 0.0005%. The gradient, greyscale, palette, noise and synthetic map controls matched exactly.

On composites, all 48 mixed images improved at matched size over q55–99, averaging +0.102 dB across s1, s8 and s32. Within the visible map regions, seven lost quality, with the worst at −0.024 dB. On a separate set of 132 boundary cases, all whole images improved on the five-point grid. The 16 regions losing more than 0.025 dB on that grid were checked across every integer quality from 55 to 99. Their worst regional change was −0.022 dB. These are incremental comparisons against the preceding encoder, separate from the earlier comparisons to ff15d1f.

On all 24 full Kodak frames at 3 bpp the gain over the previous build was +0.203 to +0.241 dB across s1, s8, s20, s32, s42, s46, s50, s68, s99 and s100. Every frame gained at every tested preset. At the previous build's PSNR at 3 bpp, mean bytes dropped 3.02–3.57%, with estimated mean CPU changes between −1.53% and +1.94%. At 1 bpp the mean equal-size gain was +0.021 to +0.028 dB. At 0.35 bpp the interpolated curves shifted by −0.002 dB or less. All 240 checks at q55 matched the previous digests.

The full-frame comparison reuses the prior native libaom 3.12.1 measurements. At each preset, the ratio of summed thread times in 96 paired full-frame encodes scales the prior CPU estimates at q70, q85, q95 and q98. Lower quality settings keep the earlier timings. At equal bytes and estimated CPU, the mean RGB PSNR difference against libaom ranged from −0.033 to +0.098 dB at 0.35 bpp, −0.064 to +0.112 dB at 1 bpp and +0.103 to +0.450 dB at 3 bpp. The +0.5 dB goal remains open.

#### Measuring the chroma differences before rounding

Relative to the initial fractional targets, this change increases mean RGB PSNR at 3 bpp by 0.048–0.061 dB over the same ten presets and 24 full Kodak images. At each preset, 23 or 24 images improved and the worst change was −0.006 dB. At the preceding build's PSNR at 3 bpp, the mean file size fell 0.82–0.99% and estimated mean CPU changed by −3.50% to +2.83% depending on preset. Total measured thread time across the 960 pairs at fixed quality changed by −0.07%. At 1 bpp the mean gain was 0.007–0.010 dB. At 0.35 bpp the interpolated curves shifted by less than 0.001 dB. All 240 q55 checks matched.

Using the same CPU calibration method, mean differences against libaom ranged from −0.033 to +0.097 dB at 0.35 bpp, −0.056 to +0.126 dB at 1 bpp and +0.154 to +0.514 dB at 3 bpp. For the four presets near +0.5 dB, two more pairs per image ran in opposite orders at the closest sampled quality to 3 bpp. Pooling their CPU times with the original pairs gave +0.513 dB at s50, +0.505 at s68, +0.496 at s99 and +0.505 at s100. For s99, the original and repeat timings alone gave +0.493 and +0.500 dB. The margins are small relative to timing variation.

All 1,840 real tile outputs matched the preceding build byte for byte at s1, s8, s32 and s99 and q70, q85, q95 and q98. At q85 the largest increase in Wasmtime fuel across 230 s1 and s32 checks was 0.0583%. At s8 q85 the median per-tile CPU changes were +0.13% on Kartverket and +0.02% on BAS. Two copies of the control differed by +0.18% and +0.01% respectively. Individual times varied substantially even between controls.

In a separate check over every integer q55–99, mean whole-image PSNR at matched size rose by 0.018 dB across 48 mixed cases. Two whole images lost up to 0.006 dB and 17 masked regions lost up to 0.087 dB. Within a narrower q85–99 range one region lost about 0.15 dB. Of 132 boundary cases on the five-point grid, the 22 with the largest losses were checked over every integer q55–99. The worst regional change in that subset was −0.038 dB. The unchanged real tiles therefore do not establish a guarantee for mixed inputs.

To isolate the largest mixed-region loss, a diagnostic build restored parts of the preceding encoder's state just before row 128. Fractional weights were zero in both builds from that row onward. Across 135 fixed-quality pairs, the mean absolute change in luma PSNR below row 159 before filtering was 0.197 dB. Restoring work counters and budgets alone left 0.195 dB. Restoring reconstructed reference pixels and adaptive coefficient and mode probabilities together reduced it to 0.013 dB. This identifies a propagation path. Replacing probabilities in the actual bitstream would break synchronization with the decoder.

### Intra edge and diagonal prediction

The WASM intra edge filter evaluates four samples together. It pads the source once, preserving the adjusted top-left value. At exactly 45° or 135° the AV1 predictor always has an integer offset. Packing the reference samples once lets each output row copy a shifted window of those samples. Neither change affects the budget counters or the set of trials. The direct SIMD test includes all three filter strengths, both edge lengths and both diagonal predictions at every block size from 4 through 64.

Against the preceding fractional-target build, all 2,300 production map encodes matched byte for byte across 115 distinct Kartverket and BAS tiles, s1, s8, s32 and s99, and q12, q25, q40, q70 and q95. All 640 synthetic checks matched. At q35 Wasmtime fuel fell on 229 of 230 map checks at s1 and s32. The one increase was 0.0075%. On six Kodak crops at three qualities and five presets, all 90 checks used less fuel, with a median decrease of 1.70%.

For every full Kodak image at the same ten speed checkpoints, choose the sampled quality nearest to 0.35 or 1 bpp in log file size. Two trials per build in alternating order verified all 480 comparisons against the preceding file digests. Summed thread CPU changed by −2.47% near 0.35 bpp, −0.93% near 1 bpp and −1.62% pooled. A paired bootstrap resampling whole images gave a 95% interval of −2.87% to −0.23% for the pooled change. It measures sensitivity to the tested images and does not capture all timing variability. Individual speed and rate results ranged from −9.01% to +2.47%.

Scaling the preceding CPU curves by the pooled timing ratio for each preset gives estimated mean RGB PSNR differences against libaom of −0.026 to +0.098 dB at 0.35 bpp and −0.048 to +0.130 dB at 1 bpp. The encoded pixels are unchanged. This estimate reuses the previous native timings and has no effect on the earlier mixed-region quality losses.

At s1 q35 six repeated rounds gave a median per-tile CPU change within 0.01% of zero for each layer. Among the five largest apparent increases per layer, one BAS tile still showed a 14.72% increase on a longer retest. Across 36 isolated rounds its total CPU was 4.59% above the average of two controls, with the controls differing by 3.00%. After explicit warmup on the tile, two 30-round runs gave −1.68% with default Node settings and +1.34% with the Liftoff compiler disabled. This variation leaves the per-tile CPU bound unresolved.

### Chroma from luma at high contrast

The 32×32 block moments fit in a signed 32-bit integer. Scaling the cross product by 64 for the fitted slope and multiplying squared errors by the search percentages can exceed that range. Both calculations now widen before multiplication at every preset. The direct WASM test checks both slope signs across all 256 luma ranges and tests the integers around each percentage boundary with signed overflow traps enabled.

Clipping can favour a steeper slope in a pixel error comparison while increasing the cost of coding the residual. The encoder always retains the fitted slope. As DC prediction error grows it reduces the existing budget for adjacent slopes. Where directional chroma can reuse the reconstructed edge, it also accounts for large residuals and the cost of propagating colour errors when an exact chroma palette is available. These adjustments use block errors and the existing rate and distortion costs. To limit the effect of short transitions, the energy estimates use at least 256 samples as the denominator.

Relative to the preceding diagonal prediction build, 4,588 of 4,600 Kartverket and BAS outputs match byte for byte across 115 tiles, ten presets and q12, q40, q70 and q95. One tile changes at four presets. The largest loss is 0.0175 dB at q70 with unchanged size. A separate q1–99 sweep of that tile at s99 averages +0.0021 dB at matched size. Thirteen qualities grow and lose PSNR, at most 0.15% growth and 0.030 dB loss among those pairs.

On seven deliberately saturated synthetic gradients at s99, the mean matched-size gain across q1–99 is 0.233 dB. Individual fixed-quality outcomes still vary, with 33 of 693 pairs both larger and lower in PSNR. These stress inputs were selected because earlier variants changed them. All 720 sampled full-frame Kodak outputs match the preceding build at the grid qualities nearest 0.35, 1 and 3 bpp. These checks do not establish a new CPU-matched comparison to libaom.

### Checking 32×32 quantization

The direct SIMD test compares signed levels and the end of block against a scalar scan. It isolates every coefficient in both signs with the identity transform and checks DCT residuals at all 256 quantizer indices. The DC and AC steps are distinct.
The DC-only inverse shortcut is also compared with the full inverse transform at all 256 quantizer indices and all four supported transform sizes. The test covers both signs, clipping, and padded output rows.

### Measuring luma transform choices

The libaom 3.12.1 inspection grid sets `mi->tx_type` to zero for non-skipped blocks in `av1/decoder/inspection.c`. Counting those values as DCT gives a misleading result. Count the decoded intra transform symbols in `av1_read_tx_type` instead. For each file, check that the counts and fractional bit costs summed over types match the original accounting totals. This measures explicitly signaled choices and excludes implicit transforms. The denominator is a symbol count, so large and small transforms each contribute one sample.

Across 24 full Kodak images at 0.35 bpp, DCT on both axes accounts for 99.1% of these choices at s1 and 49.7% at s99. The corresponding libaom estimates are 55.5% and 32.3% using the previous CPU calibration. These are averages of per-image shares interpolated in log file size and log CPU. Matching libaom's frequencies is not an optimization target.

To measure the benefit within libaom, compare the default, `use-intra-dct-only=1` and `reduced-tx-type-set=1` with the same full-range 4:4:4 input and single-thread presets 6 through 8. On Kodak 10, 13, 14, 16, 19 and 23, the default gained an estimated 0.065 dB at 0.35 bpp and 0.118 dB at 1 bpp over DCT alone. The gains over the reduced set were 0.020 and 0.040 dB. Each frame uses the geometric midpoint of the three overlapping CPU ranges at that rate. These exploratory estimates use two timed runs per point and include changes in other encoder decisions. They do not measure a gain in Frostmapper.

### Separating coding error from loop filtering

A diagnostic libaom decoder captured the same 999 archived AV1 files before filtering, after deblocking, after CDEF and at final output. Final RGB PSNR reproduced the archived values. Interpolation used the existing matched file size and CPU points on all 24 full Kodak frames. Positive differences favour libaom.

| Rate | Frostmapper preset | libaom lead before filtering | libaom lead after filtering |
| ---: | --- | ---: | ---: |
| 0.35 bpp | s1 | +0.231 dB | +0.026 dB |
| 0.35 bpp | s32 | +0.055 dB | −0.047 dB |
| 0.35 bpp | s99 | +0.019 dB | −0.070 dB |
| 1 bpp | s1 | +0.217 dB | +0.048 dB |
| 1 bpp | s32 | +0.057 dB | −0.018 dB |
| 1 bpp | s99 | −0.105 dB | −0.123 dB |

At 0.35 bpp Frostmapper gained 0.089–0.205 dB more from filtering than libaom across the five measured presets. On Kodak 11 at s1, the native lead fell from 0.498 dB before filtering to 0.304 dB after filtering. At 1 bpp, CDEF could hurt individual frames. Disabling it on the coded payload for Kodak 15 at s32 gave an estimated 0.107 dB at the same size. Selecting between the stock strength and zero for each 64×64 region with knowledge of the decoded error, and allowing 15 bytes for signalling, gave 0.127 dB on that frame. Over all frames, that two-strength estimate averaged less than 0.003 dB at 0.35 bpp for each measured preset. The estimate excludes search CPU.

A separate two-factor libaom ablation used the same six intermediate frames and presets 6–9, varying the transform-type set and transform-size search independently. At matching file size and CPU, the default gained 0.094 dB before filtering and 0.071 dB after filtering at 0.35 bpp over DCT-only. The corresponding 1 bpp gains were 0.088 and 0.081 dB. The transform-size control eliminated size symbols at presets 6 and 7. Presets 8 and 9 produced identical files with that control on or off. The transform-type ablation showed the larger equal-effort effect.

### Sampling for live CDEF strength selection

Measuring CDEF on a subset of the encoder reconstruction recovered up to 0.150 dB at 1 bpp in the six-frame pilot. The prototype wrote one strength pair per frame and preserved all AVIF lengths in the map check. Its largest map loss was 0.164 dB. The 48 worst outcomes across two selection policies also lost PSNR when deblocking was bypassed and all visible pixels were scored. A check on six affected tiles matched the independent decoder's visible interior pixels before deblocking. The errors in the decision came from the estimate on sampled pixels.

Balancing sample positions relative to the 4×4 transform grid and checking disagreement between sample groups reduced the largest loss in 2,760 standalone map comparisons to 0.066 dB. At 1 bpp the two balanced variants gained 0.008–0.010 dB on average across the six full frames and four presets. A continuous quadratic fit using fewer strength evaluations gained 0.006–0.015 dB on the same photo sample. Across 107 previously affected tile, preset and quality combinations, its largest loss was 0.041 dB. These experiments remain outside the working encoder.

### Fresh CPU calibration at low rates

The `-O3` C++ WASM build and native libaom 3.12.1 were retimed on all 24 full Kodak frames. Each encoder used three single-thread measurements at the qualities bracketing each target file size. Archived PSNR curves were reused after verifying the output hashes. Native presets 9 and 10 had identical archived files, so the native timing used presets 5–9. The 907 Frostmapper and 456 libaom file and preset pairs covered both rates and all ten Frostmapper speed checkpoints.

| Target rate | Mean Frostmapper lead | Range over ten checkpoints | Mean shortfall to +0.5 dB |
| ---: | ---: | ---: | ---: |
| 0.35 bpp | +0.076 dB | −0.010 to +0.132 dB | 0.424 dB |
| 1 bpp | +0.075 dB | −0.017 to +0.140 dB | 0.425 dB |

The native timing begins with the converted YUV planes. A separate exact BT.601 conversion from RGBA reproduced those same planes for every frame. Its median took 0.164 ms with reused buffers, and adding that time changed each matched comparison by at most 0.002 dB. At 0.35 bpp, individual timing repeats shifted the per-preset lead by as much as 0.067 dB between repeats.

### Partition controls and coefficient optimization at low rates

A six-frame full Kodak pilot changed minimum and maximum prediction block sizes, chroma delta quantization, coefficient trellis optimization and 64×64 transforms in libaom 3.12.1 at presets 6–9. The 192 stock AVIFs matched the archived hashes and decoded quality. At 0.35 bpp only preset 6 responded to the partition limits. Its 16×16 minimum lost 0.216 dB at equal size and used about 41% less CPU. The same restriction produced identical files at presets 7–9, where the all-intra encoder uses variance-based partitioning.

Disabling trellis cost up to 0.071 dB at equal size within a preset and reduced CPU by 18–23% at 0.35 bpp. At matched size and CPU across the tested presets, it gained 0.035 dB at 0.35 bpp and 0.055 dB at 1 bpp on average. Individual losses reached 0.090 and 0.035 dB respectively. The repeated-stock control gained 0.001 and 0.007 dB on average in the same comparison. Enabling chroma delta quantization gained 0.016 and 0.013 dB. The matched comparisons use four fresh calling-thread timings at each size bracket and cover only the observed CPU overlap.

On Frostmapper, a separate 16×16 cap on prediction blocks lost 0.118 dB at s32 and 0.060 dB at s99 at matched size near 0.35 bpp. An 8×8 minimum and a version limited to 8×8 parents with low measured residual concentration each moved the four-preset mean by less than 0.004 dB. These experiments retain the stock encoder in production.

Removing only Frostmapper's luma coefficient refinements while keeping the all-zero residual comparison and pricing the actual coefficients lost 0.573 dB near 0.35 bpp and 0.512 dB near 1 bpp at matched size. Each mean covers the same six frames at s1, s8, s32 and s99, with extra quality samples where needed to bracket the target sizes. Chroma-only removal lost 0.087 and 0.134 dB. This isolates a sensitivity in Frostmapper's coefficient refinement. The test did not match CPU time.

A separate generic C build of libaom varied the variance threshold itself at presets 7–9. The 129 stock files matched the system build byte for byte. Increasing the threshold by 20% reduced the area with a prediction side below 16 pixels from 49.0% to 44.7% at the low-rate preset-7 and preset-8 anchors. The same change gained 0.035 dB on average at 0.35 bpp over the overlapping size and CPU curves, with a worst photo loss of 0.029 dB. The best 1 bpp mean was +0.031 dB with a 50% threshold increase. The timings are from the generic C build and only compare variants within that build.

### Rejecting luma trellis candidates that cannot win

A partial reverse scan can stop once all candidate end positions are decided and the cost of the accumulated rate exceeds the incumbent's rate–distortion cost. A second bound prices each coefficient independently, charging one sign bit if it survives and allowing it to be dropped. The experiments preserve the logical work charges used by the search policy. The two bounds together skipped 32.3 million coefficient visits across 240 photo encodes and reproduced each stock AVIF byte for byte.

A version specialized for bounded scans used 0.49% fewer Wasmtime instructions at s1 and 0.36% fewer at s8 near 0.35 bpp, averaged over the six intermediate Kodak frames. It used 0.32% and 0.47% more at s32 and s99. Six interleaved calling-thread timing rounds in Node's optimizing WASM compiler measured changes of −0.08%, −3.05%, +4.33% and +4.34%, respectively, against the average of two stock controls. The identical stock controls differed by up to 7.74% in these groups. An alternative that computes AV1 coefficient contexts from a SIMD stencil also produced identical files, with 0.94–0.99% more instructions averaged over the 72 photo checks. Both approaches remain experimental.

The initial and specialized pruning versions each reproduced all 4,600 standalone map files across ten speed checkpoints and four qualities. At quality 35 the specialized version's median instruction-count change at s99 was +0.06% for BAS and +0.37% for Kartverket. The largest increase on any of the 460 sampled tile and speed combinations was +0.83%.

### Sparse inverse DCT

The C++ WASM build uses a shorter inverse DCT for 8×8, 16×16 and 32×32 transforms whose coded coefficients fit in the low-frequency 2×2 corner. It keeps both decoder rounding stages and the existing search work charges. The SIMD test compares this path with the general inverse at every quantizer index, including saturated inputs and cases with a coefficient outside the corner.

The updated module reproduced all 4,600 standalone map AVIFs across BAS and Kartverket, ten speed checkpoints and four qualities. It also reproduced 448 mixed-region AVIFs, 640 synthetic cases and 720 full Kodak encodes at the nearest previously measured sizes to 0.35, 1 and 3 bpp. At quality 35 the change in Wasmtime instructions ranged from a 2.21% decrease to a 0.006% increase across 460 map comparisons. A focused default-Node s1 repeat measured 1.21% less calling-thread CPU for BAS and 1.16% less for Kartverket. Its tile resampling intervals were −2.75% to +0.32% and −3.19% to +0.79%, respectively. An earlier optimizing-compiler run gave a higher estimate for both layers at s1. The repeated whole-encoder photo timings varied between control runs. The gzip module size grew by 2,196 bytes.

In the six-photo pilot, crediting saved inverse work to the existing search budget moved mean matched-size RGB PSNR by less than 0.0013 dB at 0.35 bpp and 1 bpp across the two credit settings. The smallest individual change was −0.023 dB. The production shortcut charges the original work budget.

### Locating low-rate residual coding losses

The spatial comparison uses all 24 full Kodak frames at s1, s8, s32 and s99, at 0.35 and 1 bpp. It reuses the measured size and CPU brackets and checks each decoded AVIF against its archived hash. Both encoders are scored on the same pixels. The masks use either source luma roughness in 4×4 regions or the prediction geometry of Frostmapper’s nearest-size output. Error is interpolated as squared error so the contributions sum. The reported PSNR curve still uses the calibrated PSNR interpolation.

At 0.35 bpp, the second-roughest quarter contributes 0.67–1.18 percentage points of excess RGB squared error, normalized to libaom’s whole-frame RGB squared error. The roughest quarter contributes −2.98 to −1.46 points. Areas coded with 16×16 prediction contribute 0.12–0.71 excess points, and areas with 32×32 prediction contribute 0.14–0.98. Within the second-roughest quarter, the regions covered by these two block sizes together contribute 0.76–0.95 excess points. Those regions have excess luma detail error as well as mean luma error.

Decoder accounting assigns luma coefficient magnitude costs to each transform’s footprint. In the 16×16 prediction regions at 0.35 bpp, Frostmapper spends 0.76–2.64 percentage points more of the complete file on luma magnitudes while retaining more RGB error. At s8, zero and unit levels explain 2.17 points of the 2.64-point spend difference in those regions. The comparison attributes measured costs to shared regions. A transform spanning multiple regions contributes to each in proportion to overlap.

A prototype varied the weight of the DC distortion term in the existing 16×16 and 32×32 luma DCT coefficient search according to the measured block residual. Across six full Kodak frames and the four presets, each variant changed matched-size mean RGB PSNR by less than 0.002 dB at both rates. The map pilot covered 115 BAS and Kartverket tiles at the same four presets and qualities 40 and 70. One variant lost 0.177 dB on a BAS tile at the same quality setting, and another tile on that variant grew by 3.83%. The prototype remains experimental.

### Comparing prediction geometry in the same regions

At 0.35 bpp, within moderately textured areas covered by 16×16 predictions in Frostmapper’s nearest-size files, libaom uses prediction blocks with fewer than 256 pixels on 31.5–46.4% of the area. Frostmapper uses them on 4.2–8.2% after interpolating across its file-size brackets. The Frostmapper percentages come from changes in geometry between the nearest-size file and the other bracket. At s8, libaom uses rectangles on less than 0.02% of these areas and chooses DC prediction on 45% of the pixels, compared with Frostmapper’s 64%.

One prototype used measured quadrant residuals to adjust the existing 16×16 split cutoff. Almost every changed cutoff decision stopped the split search earlier. A second prototype adjusted the parent–children comparison using sampled luma gradient error or loss of source contrast, after the encoder had already evaluated all four children. Across six full Kodak frames and four presets, the strongest mean matched-size improvements at 0.35 bpp were 0.0021 dB and 0.0027 dB, respectively. All variants lost PSNR on average at 1 bpp.

Each prototype was also tested on 115 standalone BAS and Kartverket tiles at the four presets and qualities 40 and 70. All 920 controls per prototype matched the shipped encoder. The mildest variants lost up to 0.345 dB and 0.160 dB on individual tiles at the same quality setting. Tile sizes also grew by up to 3.11% and 2.84%, respectively. Neither prototype was retained.

### Exchanging parent angle probes for smaller prediction blocks

A prototype reduced the chance of testing the two farthest luma angular deltas on a side when the innermost delta already increased the parent prediction’s SAD. It credited the skipped prediction and SAD work toward split trials at 16×16 parents. Each split trial also had to fit the ordinary work deadline and clear a rate-based threshold using measured quadrant residuals and missing luma contrast.

At 0.35 bpp, pruning alone gained 0.0033 dB on average at matched size across six Kodak frames and s1, s8, s32 and s99. Spending the credit changed that to gains of 0.0002 and 0.0011 dB in two variants. The conservative variant evaluated 53, 166, 432 and 663 additional splits at the four presets and provisionally selected 1, 11, 7 and 9. An audit that still scored every angle found that the proposed pruning raised the best SAD in 39 of 23,988 directional-mode evaluations across 48 photo anchors. Six interleaved timing rounds had mixed calling-thread CPU changes alongside shifts in the duplicate controls.

Across 920 standalone map comparisons, pruning alone changed 148 AVIFs. Its worst fixed-quality tile lost 0.095 dB and a separate tile grew by 2.11%. Both funded variants retained those regressions. None of these variants was retained.

A follow-up priced wider child scans against the same credit. At s32, the wider scan selected 35 of 203 additional splits, compared with 7 of 432 for the narrower conservative variant. Across the four presets, both wider variants gained less than 0.002 dB on average at 0.35 bpp and lost PSNR at 1 bpp.

An exact forward-DCT trial reused horizontal AC coefficients between predictions that are constant along each row, such as DC and zero-angle horizontal prediction. The trial applies this identity only to integer residuals. Both the buffered and the in-place variants reproduced all 72 full Kodak anchors across the four presets and three sizes. They raised total Wasmtime instructions by 0.36% and 0.37%, respectively.

### Looking farther back in the coefficient scan

Redistributing the existing end-of-block checks along the reverse scan changed mean matched-size RGB PSNR by −0.0052 dB at 0.35 bpp and −0.0035 dB at 1 bpp. Searching all earlier endpoints gained 0.0062 dB and 0.0038 dB, respectively, in the six-frame Kodak pilot. A cost screen retained the same output byte for byte while checking fewer endpoints. The screened version still lost 0.195 dB on one BAS tile at the same quality setting and grew a separate Kartverket tile by 1.86%.

A separate prototype priced dropping a lone trailing unit coefficient before the quantizer’s reverse scan. Its cost includes the affected zero symbols, the new end-of-block and the changes to neighboring coefficient contexts. Independent full symbol pricing agreed in 325,721 checks. The best variant gained 0.0050 dB at 0.35 bpp and lost 0.0016 dB at 1 bpp on average. Its worst map tile lost 0.299 dB at the same quality setting, and a separate tile grew by 3.07%. Neither change was retained.

### Exact pricing of a trailing zero run

The C++ WASM encoder prices a run of at least six zeros in one step when it precedes a lone final unit level in a 16×16 or 32×32 transform. Precomputed counts give the base price. The shortcut corrects the contexts that reference the final level, then resumes the ordinary reverse scan with the same tail distortion, rate and logical work. It retains all end-of-block candidates.

The updated module reproduced 4,600 standalone map files, 448 mixed-region files, 640 synthetic cases and 720 full Kodak anchors across the sampled speeds and quality levels. It skipped 5.35 million coefficient visits in the 72-frame-and-setting measurement, where Wasmtime instruction counts fell by 0.24–1.13%. Across 460 standalone map instruction counts at quality 35, changes ranged from a 1.30% reduction to a 0.019% increase.

Whole-encoder map CPU measurements varied. A batched s8 BAS repeat measured +0.25% summed calling-thread CPU across 52 tiles, with +0.62% between the duplicate controls. A focused repeat on the 12 largest s99 BAS increases measured −0.01% across those tiles, with −0.52% between duplicate controls. The measurements do not establish a per-tile CPU bound. The gzip module grew by 474 bytes.

### Measuring the retained encoder again

The benchmark update below verifies the earlier size brackets and adds fresh timing from the corrected full-frame build.

The paired retest uses 24 full Kodak frames at s1, s8, s32 and s99, and fresh native libaom 3.12.1 timings at presets 5–9. It interleaves the retained encoder, the earlier build and an identical copy of the earlier build. All 361 Frostmapper size brackets and 456 libaom brackets passed the archived size and hash checks. All 192 comparisons for each arm fell within the measured native CPU range.

| Rate | s1 | s8 | s32 | s99 |
| ---: | ---: | ---: | ---: | ---: |
| 0.35 bpp | +0.022 dB | +0.098 dB | +0.049 dB | +0.113 dB |
| 1 bpp | −0.025 dB | +0.002 dB | +0.043 dB | +0.139 dB |

These are retained Frostmapper RGB PSNR differences at matched file size and CPU. At 0.35 bpp, their mean was +0.071 dB, compared with +0.062 dB and +0.070 dB for the two copies of the earlier build. The native timings start with converted YUV planes, as in the earlier benchmark.

An experimental spend policy used the trailing-zero shortcut’s saved work to offer one more directional sine transform. It ranked the alternatives from the DCT coefficients and the quantizer step, then charged actual trial work against the existing deadline. Across the six-frame Kodak pilot, both policies lost less than 0.002 dB on average at 0.35 bpp and changed mean PSNR by less than 0.001 dB at 1 bpp. In 920 map comparisons per policy, a Kartverket tile lost 0.205 dB at the same quality setting and a separate tile grew by 3.75%. The spend policy remains experimental.

The grouped interior-zero trial uses the fact that AV1’s five coefficient context taps reach at most two scan diagonals ahead. When a run of zeros reaches beyond that distance from the nearest coded coefficient, the encoder can use the precomputed zero-context prices. The production-shaped trial reproduced all 4,600 map AVIFs and used 0.33–0.49% fewer Wasmtime instructions across the four Kodak presets at 0.35 bpp. The dynamic and sparse-mask variants used more instructions.

The grouped trial increased calling-thread CPU at s1 by 2.77% for BAS and 4.71% for Kartverket. Duplicate controls moved by −1.61% and −0.16%, respectively. Moving the grouped calculation out of the scan function did not resolve the slowdowns on retested outliers. The grouped trial was rejected.

### Coefficient costs with the fresh CPU match

The existing decoder accounting was reweighted using the fresh 24-frame matched-size and matched-CPU benchmark. All 999 accounting files match the recorded AVIF hashes. At 0.35 bpp, luma coefficient levels consume 49.25% of Frostmapper’s s8 file size and 43.36% of the matched libaom file size. For transforms whose longer side is 16 pixels, the shares are 21.86% and 10.68%, respectively.

The 16-pixel transforms cover 42.74% of the frame on average for Frostmapper and 28.91% for libaom. Per-frame decomposition attributes 6.20 percentage points of the byte-share difference to coverage, 3.13 points to the number of coefficient symbols per covered pixel and 1.84 points to the number of bits per symbol. The decomposition describes the existing bitstreams. Predicting a change in bytes or distortion requires a live encode with the new coding decisions.

The 0.35 bpp PSNR shortfall is equivalent to an 8.57–10.71% leftward shift of Frostmapper’s measured rate-distortion curve across s1, s8, s32 and s99. At 1 bpp the equivalent shift is 6.10–8.61%. Each comparison inverts the existing quality curve at the matched libaom PSNR plus 0.5 dB. It estimates the scale of the coding improvement required and does not include any CPU change.

### Fusing dequantization with the inverse transform

One prototype does dequantization while loading the first inverse-transform pass, then uses the end of the coefficient scan to omit rows and columns containing only zeros. A second prototype specializes the inverse DCT when the nonzero coefficients fit within the lowest four frequencies on both axes. Both preserve the original transform operations and rounding on the occupied frequencies. Each passed 49,152 differential checks with signed overflow traps and reproduced all 4,600 map AVIFs across the 115 BAS and Kartverket tiles. The fused prototype also reproduced 720 full Kodak anchors, 448 mixed-region cases and 640 synthetic cases.

With identical compiler flags, the fused prototype used 1.08–1.69% fewer Wasmtime instructions at 0.35 bpp across s1, s8, s32 and s99. At s8 the first paired run measured 1.40% lower calling-thread CPU for the fused prototype, while the repeat with mirrored call order measured 7.05% higher CPU. Duplicate-build differences were +1.29% and −4.52% in those runs. A variant that only fuses the loads measured 1.91% higher CPU in the mirrored s8 run. The BAS s99 and Kartverket s1 pooled CPU estimates changed sign in focused repeats. The inverse optimizations remain experimental.

### Joint end-of-block and final level selection

The existing reverse coefficient scan chooses levels with interior symbol prices, then considers shortening the scan. The experiment reconsiders the two levels at each endpoint already under consideration, using the final-symbol price there. The narrow variant considers levels one and two. It changes no predictors and adds no reconstruction passes.

On six full Kodak frames sampled near 0.35 and 1 bpp at s1, s8, s32, and s99, the narrow variant gained an average 0.00273 dB at 0.35 bpp and lost 0.00165 dB at 1 bpp at matched size. Across 920 BAS and Kartverket map encodes, it changed 330 files. The largest fixed-quality PSNR loss was 0.0785 dB and the largest file growth was 2.12% on a separate tile.

At the 24 low-rate photo anchors, repricing the 2,182 selected level changes with all affected symbols in the same probability snapshot confirmed 12,328 of the estimated 12,478 bits saved across transform trials. Of these selections, 89 had a higher local rate-distortion cost after repricing. These are in-search trials, which include transforms that do not reach the output bitstream.

Repricing both complete coefficient candidates and requiring a lower rate-distortion cost reduced the number of changed map encodes to 300, including the two worst cases above. Requiring both distortion and rate to be no higher reduced the changed map encodes to 12 of 920. One grew 0.92%, and the mean low-rate Kodak gain fell to 0.00016 dB. The variants remain experimental.

### Initial coefficient probability tables

The encoder replayed the same coefficient decisions with each of the four AV1 initial probability tables, letting each table adapt to its own symbol stream. The replay using the original table reproduced the internal range-coder state, output bytes and final coefficient probabilities. All 288 photo anchors and 920 map outputs from the instrumented build reproduced the retained AVIF bytes.

At approximately 0.35 bpp, the best alternative table saved zero bytes at s1 and s8. The s32 and s99 averages were 0.67 and 1.21 bytes per full Kodak frame. The largest saving was 15 bytes. These figures exclude signalling changes needed to maintain the same effective quantizer and the CPU cost of selecting a table.

### Why the encoder keeps 16×16 predictions

The decision and writer trace reproduced all 192 archived full-Kodak files near 0.35 and 1 bpp across s1, s8, s32, and s99, and 920 standalone BAS and Kartverket files. At s8 near 0.35 bpp it counted 18,782 emitted 16×16 leaves. Of those, 9,903 had a child comparison, and 8,941 of those comparisons evaluated all four children. Leaves retained after a child comparison accounted for 33.82% of the pooled AVIF bytes. At matched size and CPU, libaom used smaller predictions over 55.59% of the area of those leaves. It used smaller predictions over 21.68% of the area retained by the existing parent-stop rule.

Single-position trials at s8 forced one 16×16 leaf into four children, starting from the same encoder state. Of 187 sampled positions, the ancestor decision preserved the forced split in 176. Two of those splits reduced both local arithmetic-coded bits and decoded RGB squared error. The split added 16.52 coded bits per region on average, including 1.73 partition bits, 11.57 mode and block-header bits, and 3.22 residual bits. Luma mode and angle used 5.95 of the additional bits, and chroma mode and its parameters used 3.20. Both choices use the same quality setting. The sampled positions cover different stop and comparison outcomes, so their unweighted mean describes the experiment.

Broadening the four 8×8 luma searches to all modes reduced the average bit penalty to 14.63 bits and increased the count of regions winning on both metrics to six, over the same 176 positions. Also pricing all seven angle deltas with the normal transform loop reduced that penalty to 13.89 bits and increased the count to eight. Modeled child-search work was 3.73× and 9.14× the ordinary split trial for the two wider searches.

An inherited-angle prototype reuses one existing SAD screening slot with the parent block’s angle. At matched size it gained about 0.002 dB on average at 0.35 bpp in the six-frame pilot and lost quality at 1 bpp. The narrower variant changed 388 of 920 map encodes. The largest fixed-quality PSNR loss was 0.152 dB and the largest file growth was 1.86% on a separate tile. It remains experimental.

### Rectangular prediction and transform splits

The rectangular prototype encodes two 16×8 or 8×16 predictions in one 16×16 region. One variant uses rectangular transforms on all planes. The other shares each half’s luma predictor across two 8×8 transforms and uses rectangular chroma transforms. The pilot screens zero-angle modes and evaluates the two strongest luma and chroma predictors. Each encode forces one candidate region in a full Kodak frame near 0.35 bpp at s8.

| Candidate | Extra header bits | Extra residual bits | Local RGB PSNR change | Regions with lower rate and error |
| --- | ---: | ---: | ---: | ---: |
| Four 8×8 predictions | 13.42 | 3.09 | −0.211 dB | 2 |
| Two 16×8 predictions | 10.53 | 7.05 | −0.013 dB | 3 |
| Two 8×16 predictions | 10.36 | 10.05 | +0.029 dB | 5 |
| Two 16×8 predictions with split luma transforms | 22.84 | 5.38 | −0.255 dB | 1 |
| Two 8×16 predictions with split luma transforms | 23.00 | 6.79 | −0.371 dB | 0 |

These are averages against the original 16×16 region, across the 168 positions that emitted all five candidates. The two rectangular predictors saved about three header bits relative to four 8×8 blocks. Rectangular partition symbols themselves cost about three to four extra bits compared with the four-way split. The rectangular residuals used enough additional bits to erase the header savings. Splitting the luma transforms increased block-header costs by more than it saved in residuals.

On the 173 common positions for the unsplit rectangular transforms, choosing the orientation with greater source luma contrast between halves agreed with the better measured rate-distortion cost in 110 cases. With ideal hindsight about when to keep the parent, this orientation rule saved 2.26 equivalent bits per sampled region. Trying both orientations raised that figure to 2.49. The experiment converts local squared error into equivalent bits using each frame’s measured rate-distortion slope. It excludes trial CPU and effects outside the region.

An independent decoder matched all 748 prototype reconstructions with loop filters disabled, including 700 that emitted a rectangular prediction. The disabled rectangular prototype reproduced all 192 archived full-Kodak files and 920 BAS and Kartverket files at the sampled speeds and quality levels. The forced trials provided too little evidence of savings to activate the search in the encoder.

### Measuring the prediction before residual coding

A decoder trace captured the luma predictor immediately before adding each decoded residual. The analysis verified the pre-filter reconstruction pixel for pixel in a separate decoder build. It verified the input hashes and reconciled the per-transform coefficient magnitude costs with the whole-file syntax accounting on all 754 size-bracket decodes. Results cover all 24 full Kodak frames at 0.35 and 1 bpp and s1, s8, s32 and s99, using the current matched file-size and CPU coordinates.

| At 0.35 bpp | s1 | s8 | s32 | s99 |
| --- | ---: | ---: | ---: | ---: |
| Whole-frame luma prediction MSE difference | +54.73 | +73.12 | −25.67 | −35.08 |
| Prediction MSE difference in Frostmapper 16×16 regions | +84.88 | +87.02 | +3.39 | −4.27 |
| Pre-filter reconstruction MSE difference in those regions | +3.57 | +2.44 | +3.01 | +1.06 |

Positive entries indicate higher error for Frostmapper. At s8, libaom chose smaller predictions over 41.1% of the Frostmapper 16×16 regions. That subset accounts for essentially all of the net prediction error gap in those regions. About 85% of the gap is error in the mean luma of 4×4 patches. Where libaom used equal-area predictions, the luma coefficient rate was 0.101 bits per pixel for Frostmapper and 0.112 for libaom. Where libaom used smaller predictions, the rates were 0.279 and 0.219. These rates count coefficient magnitude symbols in the same pixels. They exclude mode, partition, and other residual syntax.

On the subset where both encoders used a square 16×16 DCT, Frostmapper spent 0.090 bits per pixel on coefficient magnitudes versus 0.106 for libaom at s8, with pre-filter luma MSE of 49.67 and 49.29, respectively. Both encoders chose these regions independently, and their quantizers and causal references can differ. The measurements locate the low-effort prediction mismatch. The slower presets have a different error balance.

One forced trial kept the selected 16×16 luma mode and angle while dividing the residual into four causal 8×8 transforms. It used the existing frame transform-selection flag. Of 187 sampled positions at s8 near 0.35 bpp, 133 emitted the forced choice and two reduced both local coded bits and decoded RGB squared error. The mean increase was 13.66 bits per region, including 6.12 bits of transform-depth and other block syntax and 7.81 bits of luma residual syntax. All 187 independent pre-filter reconstructions matched, and all 187 disabled controls reproduced the archived files. The trial remains experimental.

### How libaom chooses smaller blocks cheaply

At cpu-used 7 and above, libaom’s all-intra encoder starts with a variance-based partition. It averages source luma in 4×4 patches and combines sums and squared sums into larger blocks. At 16×16 it can go directly to four 8×8 predictions if the variance exceeds a quantizer-dependent threshold. Cpu-used 9 can keep the 16×16 when the four 8×8 sub-block variances are similar. The usual minimum prediction size on this path is 8×8. Cpu-used 6 still runs rate-distortion partition search with several pruning rules. [Variance tree](https://aomedia.googlesource.com/aom/+/refs/tags/v3.12.1/av1/encoder/var_based_part.c) · [Speed configuration](https://aomedia.googlesource.com/aom/+/refs/tags/v3.12.1/av1/encoder/speed_features.c)

In the matched s8 comparison at 0.35 bpp on 24 Kodak frames, 41.07% of the pixels in Frostmapper’s 16×16 regions were in libaom 8×8 predictions, and 0.02% were in libaom 16×8 or 8×16 predictions. The matched native samples used cpu-used 7–9 and contained zero 4×4 prediction area in those regions.

### Effects of an isolated split on later superblocks

The whole-frame follow-up decoded 1,743 existing single-position probes. It compared each changed 16×16 region with the rest of the frame, including a separate pre-filter comparison of earlier blocks and later superblocks. No emitted probe changed pre-filter pixels earlier in coding order. At s8 near 0.35 bpp, the ordinary four-way split added 16.52 arithmetic-coded bits at the changed region and 72.14 bits to the complete file on average across 176 emitted probes. The local and whole-frame rate-distortion scores disagreed on whether the split paid off in 65 cases.

On the 128 positions where all eight variants reached the bitstream, the best measured local choice, including keeping the original block, saved an average of 6.47 equivalent bits in the region. The same choices cost 15.59 equivalent bits on the complete frames. Equivalent bits convert the RGB squared error difference using each frame’s rate-distortion slope at its measured size. This diagnostic choice uses hindsight about the local score and excludes CPU.

The replay experiment retains the same forced split, then feeds later search either the stock work accounting or the stock probability estimates. The arithmetic writer uses the actual AV1 probabilities in all cases. With ordinary feedback, the split changed a median of 123,690 pre-filter pixels in later superblocks. Replaying only work accounting at each later superblock changed the median to 113,865. Replaying only coefficient probabilities gave 50,343, and replaying only mode and other syntax probabilities gave 115,394. Replaying all search probabilities along with work accounting gave 8,842. Earlier encoding conditions and the forced block’s coded bits agreed across arms.

Replaying the original block decisions and coefficients in later superblocks reduced mean full-file overhead to 16.09 bits. Mean RGB PSNR fell by 0.027 dB. The same downstream coding choices can reconstruct differently after causal reference pixels change. The decoder verified the later block and transform sizes, modes, skip flags, quantizer indices, and luma coefficient magnitude counts in all 187 suffix replays. These are isolated probes with deliberate state replay.

### Using local luma measurements before the parent search

The early-partition trial compares sixteen raw 4×4 luma averages within an eligible 16×16 block. One score measures the variation explained by four separate quadrant means. A second estimates the prediction error of the parent and children using coarse DC, horizontal, vertical and averaged-edge predictions. It uses reconstructed edges around the parent and source samples along interior child boundaries. Both scores use the current rate–distortion multiplier and partition symbol prices to determine a continuous share of parent trials to replace. The ordinary work deadline still governs search.

On six full Kodak frames at the sizes nearest 0.35 bpp, the source-only and causal variants lost 0.025 and 0.023 dB at s8, respectively. Their modeled work changed by less than 0.1%. At s99 the corresponding losses were 0.095 and 0.093 dB, with about 10–11% lower modeled work. The modeled work counts and single-pass timing do not establish matched CPU. Forcing a cheaper search of the children further reduced quality.

In 920 BAS and Kartverket comparisons per variant, the first two trials made 165 and 159 outputs both larger and lower in RGB PSNR at the same quality setting. On the 176 existing isolated s8 four-way splits, the source-only and causal scores had Spearman correlations of −0.042 and −0.089 with measured local equivalent-bit savings. The correlations with full-frame savings were +0.022 and −0.021. These probes are drawn from regions where the original encoder kept the parent.

Two follow-ups retained a coded 16×16 candidate and shortened its luma shortlist. On the same photo size anchors near 0.35 bpp, their average s8 changes were −0.0008 and +0.0027 dB. They reduced the number of map outputs that grew and lost quality to 73 and 67, respectively. A Kartverket tile still grew 1.25% and lost 0.113 dB with either variant.

An offline score also estimated distortion and coefficient bits after quantizing the low-frequency residuals represented by the patch grid. Its rank correlations with trial savings were +0.236 locally and +0.101 over the whole frame. The score offered a nonzero chance of changing the decision at 13 of the 176 sampled positions. The continuous trial shares summed to 2.45 expected selections in that sample.

The live version used that estimate both to replace the parent search and, in a separate arm, to shorten the parent shortlist. At s8, the shorter shortlist gained 0.0052 dB at the six archived size anchors near 0.35 bpp. On the five frames with both curves bracketing exactly 0.35 bpp, it lost 0.0042 dB on average. In 920 map comparisons it made 53 outputs both larger and lower in PSNR at the same quality setting, compared with 81 when it replaced the parent search. A Kartverket tile grew by 1.13% and lost 0.0195 dB with the shorter shortlist. All disabled controls reproduced their archived photo and production tile outputs. The partition changes stayed in the benchmark.

### Stabilizing coefficient prices during search

The trial prices coefficient symbols during search using a blend of the current and previous superblock's probabilities. It weights the blend by the current quantizer step, with variants that limit it to reversing CDF updates or the luma base and extension symbols. The writer uses the actual AV1 probabilities. In the six-frame pilot near 0.35 bpp the broad blend gave gains of about 0.005–0.006 dB at s1, s8 and s32. Each blend enlarged at least 91 of 920 sampled map outputs while lowering their RGB PSNR at fixed quality. One variant produced a tile that grew by 3.23% and lost 0.009 dB. The blends remain experimental.

A separate exact shortcut prepares coefficient prices only for the contexts reachable from the transform scan and its neighboring level buckets. It also reuses the common end-of-block prefix price. The trial produced identical AVIFs in 4,600 map comparisons and 720 paired same-sequence Kodak encodes. Wasmtime instruction counts fell on all 460 measured map cases, by 0.05–1.23%, and on all 72 measured Kodak cases. V8 thread CPU samples varied by more than those instruction savings, including between identical controls. The shortcut remains experimental.

### Correcting the full-frame benchmark's portrait block lookup

The benchmark port extends a 256×256 build to the original Kodak dimensions. Its block metadata is stored with a row stride based on the frame width. It previously read that metadata using a square grid stride based on the larger frame dimension. On a 512×768 frame, this could use the wrong block as a palette neighbor, including a block left over from an earlier encode. In one two-frame reproduction the encoder's reconstruction agreed across both runs, while the independent decoder's reconstruction diverged when decoding the affected stream. The production 256×256 geometry uses identical strides for the two expressions.

The corrected benchmark uses the actual frame width for block metadata lookup. Kodak 09 now produces identical bytes when encoded fresh or after the Kodak 04 reproduction step. The libaom decoder's pre-filter YUV agrees pixel for pixel with the encoder in both runs. Earlier photo conclusions that rely on the affected portrait bitstreams need to be revalidated.

The rerun verified the encoder's pre-filter reconstruction against the independent decoder for all 960 test files, covering 24 full Kodak frames, ten qualities and four speeds. All 361 Frostmapper files used to bracket 0.35 and 1 bpp reproduced their archived sizes and hashes. Eight other low-quality s99 landscape files differed from the archive and matched the previous retained encoder executable. Holding the archived CPU coordinates fixed, the largest mean RGB PSNR change was +0.000022 dB across the sampled rates and speeds.

Fresh calling-thread CPU measurements use three repetitions per bracket and native libaom 3.12.1 presets 5–9. All 192 comparisons are inside the measured native CPU range. The table gives mean Frostmapper RGB PSNR minus libaom's at matched AVIF bytes and CPU.

| Rate | s1 | s8 | s32 | s99 |
| ---: | ---: | ---: | ---: | ---: |
| 0.35 bpp | +0.063 dB | +0.119 dB | +0.132 dB | +0.163 dB |
| 1 bpp | +0.034 dB | +0.073 dB | +0.066 dB | +0.180 dB |

The 0.35 bpp repeats differed by up to 0.132 dB in their mean matched comparison. Most of the difference from the earlier table comes from the CPU measurements. Based on the slope of each corrected rate–distortion curve, reaching a 0.5 dB lead at 0.35 bpp would take approximately 7.5–9.8% fewer bytes at the same PSNR, with the CPU coordinate held fixed. This is an estimate based on the measured curves.

The subsequent timing run alternated native libaom and Frostmapper WASM on the same thread for each frame. It used the same size brackets and verified every output by hash. At 0.35 bpp, repeat-to-repeat differences in mean lead fell to at most 0.049 dB.

| Rate | s1 | s8 | s32 | s99 |
| ---: | ---: | ---: | ---: | ---: |
| 0.35 bpp | +0.017 dB | +0.087 dB | +0.083 dB | +0.098 dB |
| 1 bpp | −0.030 dB | −0.009 dB | +0.035 dB | +0.155 dB |

This interleaved benchmark estimates that reaching a 0.5 dB lead at 0.35 bpp would take approximately 8.8–10.7% fewer bytes at the same PSNR, holding CPU fixed.

### Ten-checkpoint photo benchmark

The expanded run adds six speed checkpoints and 1,440 full-frame encodes. The independent libaom decoder reproduced the encoder's pre-filter YUV for all of them. Twenty-four files differed from the older archive, so the rate curves use the newly verified files. The expanded timing run interleaves both encoders on the same frame and calling thread and uses three timings at each size bracket. Each result includes all 24 Kodak frames and falls inside the measured native CPU range.

| Frostmapper speed | RGB PSNR lead at 0.35 bpp | RGB PSNR lead at 1 bpp |
| ---: | ---: | ---: |
| 1 | +0.008 dB | +0.002 dB |
| 8 | +0.086 dB | +0.009 dB |
| 20 | +0.145 dB | +0.041 dB |
| 32 | +0.063 dB | +0.054 dB |
| 42 | +0.050 dB | +0.077 dB |
| 46 | +0.038 dB | +0.085 dB |
| 50 | +0.101 dB | +0.141 dB |
| 68 | +0.094 dB | +0.149 dB |
| 99 | +0.119 dB | +0.138 dB |
| 100 | +0.105 dB | +0.137 dB |

At 0.35 bpp, moving from s46 to s50 reduced mean CPU from 223.1 to 169.6 ms and reduced equal-size Frostmapper PSNR by 0.045 dB. At that lower CPU budget the lead over libaom increased by 0.064 dB. From s50 onward the mean CPU stayed between 168.3 and 173.7 ms at this rate. The low-rate gap to a 0.5 dB lead remains 0.355–0.492 dB at the measured checkpoints. The measured rate–distortion curves put that gap at roughly 8.2–10.9% fewer bytes at the same PSNR, holding CPU fixed. At 1 bpp the corresponding estimate is 5.9–8.2%.

The s50 and s99 transition probes separately held the s46 work feedback strength and the s46 search mixture. The feedback-only variant gained +0.090 and +0.103 dB at equal AVIF bytes across the six pilot frames at 0.35 bpp. The search mixture alone changed mean PSNR by −0.003 and +0.005 dB. Four interleaved CPU repetitions showed that the feedback variant increased mean CPU by 40.8% at s50 and 66.7% at s99. After matching libaom to each variant's measured CPU budget, the feedback variant reduced the lead by 0.031 dB at s50 and 0.022 dB at s99. This trial uses the existing feedback policy as a diagnostic. The result shows that simply extending it to higher effort offers a poor return on the additional CPU.

Removing the extra luma mode and split-transform trials let the remaining feedback policy retain +0.054 dB at s50 and +0.060 dB at s99 on the six pilot photos at 0.35 bpp. In four interleaved timing repetitions, it increased CPU by 4.0% and 6.9%, and increased the lead over libaom at matched CPU and size by 0.045 and 0.035 dB. The other 18 Kodak frames gained +0.040 and +0.036 dB at equal size. The decoder verified the pre-filter YUV for all 360 encodes in the additional 18-frame comparison.

Across the 460 map comparisons at s50 and s99, qualities 40 and 70, this variant produced 46 files that grew and lost RGB PSNR. On one BAS tile it lost 0.885 dB while saving one byte. On a Kartverket tile it added 732 bytes and lost 0.203 dB. Removing the coefficient adjustment restored the BAS example to within 0.001 dB, and disabling the search floor reduced the Kartverket example's regression to 221 bytes and 0.050 dB. The two failures have different causes, and the variant remains experimental.

The main photo gain came from trying 32×32 predictions that the stock search would skip. Disabling just those extra parent trials reduced the pilot gain from +0.052 to −0.001 dB at s50 and from +0.061 to +0.005 dB at s99 in the reduced feedback configuration. Trying the larger predictions under the stock policy, with a continuous offer based on measured luma activity relative to the quantizer, recovered +0.041 and +0.044 dB at equal bytes. That trial added about 6% modeled work and had 14 joint map regressions across 460 comparisons. Limiting it to one additional parent per superblock roughly halved the photo gain and still produced joint map regressions.

Requiring all four child comparisons before accepting a 32×32 parent reproduced the original trial's bytes on all 460 maps. Adding a modeled rate margin and a local pre-filter RGB error check reduced the number of joint map regressions from 14 to 12. Also requiring that the parent avoid increasing reconstruction error along its bottom and right edges reduced that count to 10. The edge criterion left only +0.003 dB at s50 and +0.002 dB at s99 on the photo pilot. The search still added about 6% modeled work. These results leave the additional parent trial experimental.

### Preserving search state during an optional parent trial

When the encoder tried and then rejected every optional 32×32 parent, 31 of 60 Kodak files differed from the stock encoder. All 460 map files in that diagnostic reproduced the stock bytes. Restoring the incoming search state before deciding the children reproduced all 520 stock files. On a 24-file subset that included the affected photos, restoring only the refinement budget also reproduced every stock file. A speculative parent could spend that budget and thereby alter the following child searches even when the parent never appeared in the bitstream.

Running the normal parent acceptance with the state restored improved equal-size photo PSNR by +0.051 dB at s50 and +0.058 dB at s99 on the six pilot frames. The map outputs were byte-identical to the earlier parent trials, including those with individual regressions. The lean rollback reproduced the full snapshot's outputs with only the decision state and work counters staged. In four interleaved repetitions it increased mean CPU by 5.0% at s50 and 11.9% at s99. The change in the matched lead over libaom was +0.013 dB at s50 and −0.017 dB at s99. Requiring identical outgoing reconstructed samples prevented all additional parents from reaching the Kodak bitstreams near 0.35 bpp, while the tests still spent CPU on them.

Another arm measured how the two candidate reconstructions would predict the next two source rows or columns, reducing the weight across stronger source transitions. Charging increases in that predicted continuation error retained +0.053 dB at s50 and +0.057 dB at s99 at equal bytes. Twelve of the 460 map files still grew and lost PSNR. The predicted continuation metric improves the local comparison, and the trial remains experimental.

### Choosing optional parents after the children

The child-first trial encodes the ordinary children, then uses their estimated rate and reconstruction error to decide whether to try a 32×32 parent. Forced rejection reproduced the stock files for all 60 Kodak controls and 460 map comparisons. With admission based on the original activity measurement, accepting the better result gave the same 60 photo files as the earlier parent-first rollback. Preferring a higher child rate and using the leading child mode to limit the parent search saved work but reduced the matched-CPU lead over libaom by 0.006 dB at s50 and 0.035 dB at s99 on the six pilot frames.

Frozen trials on all 24 Kodak frames and 115 map tiles showed that lower child rates predicted better returns from an additional parent. The rank correlation between child rate and modeled gain per unit of work was −0.61 on Kodak and −0.58 on maps. The lower-rate half captured about 77% of the positive modeled gain on Kodak and 61% on maps, using about 49% and 37% of the work, respectively. These measurements use the split and unsplit rate–distortion estimates at a common incoming state.

Reversing the rate preference with the same thresholds and using a sampled prediction error to screen the parent gave +0.035 and +0.036 dB at equal size on the six Kodak pilot frames at s50 and s99. The other 18 Kodak frames gained +0.020 dB at both settings. Twelve separate JPEG crops at s99 gained a mean +0.061 dB at 0.35 bpp, with a worst result of −0.015 dB. Ten of 460 map comparisons at the same quality setting grew and lost PSNR. The trial thus remains experimental.

The smaller child snapshot reproduced this variant's bytes in all 460 map comparisons and every timed photo size bracket. Eight interleaved timing repetitions in two runs measured +2.9% mean CPU at s50 and −2.1% at s99 on the six pilot frames. The matched lead over libaom changed by −0.006 dB at s50 and +0.065 dB at s99. Individual CPU readings and the s50 result varied between runs. Dense quality sweeps on six affected map tiles showed size increases at matched PSNR, including +1.94% on a BAS tile. A fixed-quality drop on a different BAS tile translated into a 3.43% saving at matched PSNR, so the matched-PSNR check changed which tiles counted as regressions.

Requiring an estimated saving of at least one coded bit and no increase in alpha-weighted pre-filter RGB error eliminated files that grew and lost PSNR at the same quality setting in the 460 map comparisons. Charging for the projected error at the next source row and column also gave zero such cases. At 0.35 bpp, the six Kodak pilot frames gained +0.020 dB at s50 and +0.027 dB at s99 with the local rate and error check. The edge check reduced those gains to +0.013 and +0.018 dB. Both versions added about 3% modeled work. An independent decoder reproduced the pre-filter YUV in all 240 photo encodes.

At s99, 49-point quality sweeps across 12 affected tile and quality pairs showed that both checks restored the earlier +1.94% BAS case to stock size at matched PSNR. Four pairs still required more bytes with either check, with maxima of +0.521% on BAS and +0.443% on Kartverket. The results use the lower rate–distortion frontier of each independently decoded sweep and match the stock PSNR at quality 40 or 70. The additional search remains experimental pending matched-CPU and per-tile validation.

### Reusing luma ranges for partition search

The ramp prepass already computes exact 8×8 source extrema. The trial reuses them to check larger blocks instead of scanning the same pixels again, and computes the prepass in SIMD with a rolling three-row window. The encoder reads the same ramp counts, luma ranges and quantizer-dependent thresholds. An independent scalar reference agreed in 370,688 signed-overflow-trapped comparisons. The combined trial produced identical AVIFs in 4,600 map encodes and matched 288 independently decoded Kodak archives at four speed checkpoints.

At quality 35, five counterbalanced timing rounds on 115 map tiles showed median thread CPU savings relative to two stock copies of 8.8%, 6.7%, 3.6% and 0.4% on BAS at s1, s8, s32 and s99, and 1.8%, 2.5%, 1.6% and 0.4% on Kartverket. One s99 Kartverket tile recorded a 5.5% increase in a focused retest and a 0.1% increase in a separate retest. Other s32 and s99 individual readings also varied across runs. The optimization remains experimental pending consistent per-tile CPU measurements.

A diagnostic build switches implementations inside a single WASM instance. The three s99 outliers use only the direct range scan. None runs the ramp prepass or reads its cached extrema. The equivalent direct scan showed no clear slowdown in the shared instance. The separately compiled module took 8.74% more CPU on one BAS tile at s32 in a Liftoff-only comparison, while the combined shortcut in the shared instance moved −0.91% on that tile. All compared files were byte-identical.

### Measuring 32×32 prediction regions

The analysis uses the interleaved Kodak benchmark at 0.35 bpp and verifies the decoder's pre-filter reconstruction for each size bracket. At s8, Frostmapper used 32×32 predictions on 23.0% of the image area. Within those regions, libaom chose smaller square predictions for 43.2% of pixels. On that subset, Frostmapper's mean pre-filter luma squared error was 86.41 versus 76.14 for libaom, and its luma coefficient rate was 0.166 versus 0.146 bits per pixel. Where both encoders chose 32×32 prediction, their luma squared errors were 13.25 and 12.59.

At s32, smaller squares covered 39.4% of Frostmapper's 32×32 regions in libaom. At s1 the share was 1.9%. In the two intermediate comparisons, the gap is concentrated in regions where the encoders chose different geometries. These are measurements of the two encoded bitstreams. The local rate and distortion of replacing a Frostmapper parent depends on its available causal predictors and syntax costs.

The next trial selected one retained 32×32 prediction from each quartile of quantizer-normalized luma error on each of the 24 Kodak frames at s8 and s32. Each trial forced a single parent to search four 16×16 children using the normal predictors. All 192 encoded files matched the independent decoder's pre-filter reconstruction. At each speed, 94 of 96 trials emitted the split. Two at s8 and zero at s32 simultaneously reduced the block's coded bits and decoded RGB error.

The population-weighted cost was 28.9 additional coded bits per emitted split at s8 and 32.0 at s32. Luma and chroma prediction mode signaling accounted for 16.0 and 19.7 extra bits, respectively. The partition symbols themselves added 3.1 and 3.5 bits. Luma coefficients saved 4.7 bits at s8 and added 2.4 at s32. With the observed change in decoded RGB error converted to bits using each frame's measured rate–distortion slope, the mean whole-file cost was equivalent to adding 19.5 bits at s8 and 23.1 at s32.

The encoder's existing parent-versus-children cost ranks the measured local rate–distortion change reasonably well, with Spearman correlations of 0.86 at s8 and 0.68 at s32. Its rank correlation with the whole-file change is about 0.04 at both speeds. In the lowest-error quartile at s8, the whole-file result was equivalent to saving 14.0 bits even though the forced regions cost 22.4 equivalent bits. Replaying stock work feedback and stock probability estimates for subsequent superblock searches reversed the whole-file result to a cost of 39.0 equivalent bits. The AV1 writer used its live probabilities throughout the replay. These single-position probes show that later search decisions can dominate the file result. The measured local costs do not support enabling extra splits based on parent error.

A separate test tried the five AV1 filter-intra luma predictors at each sampled 32×32 position. This retains one prediction block. The control enables the sequence-level flag required by AV1 and uses the existing prediction search. The trial emitted 24 filter-intra predictions at s8 and 13 at s32. All 192 trial files and 48 enabled controls matched the independent decoder's pre-filter reconstruction. At positions where both encodes kept the 32×32 block, the local changes averaged a saving of 1.4 equivalent bits at s8 and 5.7 at s32. Across the full samples, weighted by the original populations and counting only comparable emitted 32×32 choices, the local effect was a cost of 0.24 equivalent bits per sampled parent at s8 and a saving of 0.76 at s32. These results are before matching CPU and do not establish a gain from enabling the additional search.

Repeating the filter-intra trials with the added work excluded from feedback restored 58 files at s8 and 37 at s32 to the control bytes. In those cases, neither encode emitted a filter-intra block. All 192 replay files matched the independent decoder. Among emitted predictions, mean whole-file changes were equivalent to saving 27.0 bits at s8 and spending 14.4 more at s32. Enabling the required sequence flag alone cost an average of 198.1 equivalent bits at s8 and saved 1.8 at s32 on the sampled frames. These figures describe independent trial encodes. Combining choices across a frame can change those results.

### Exact palette histogram trials

The 4×4 palette screen can count repeated values using SIMD equality masks. Its two implementations passed 151,552 comparisons each. This path saved at most 0.0014% of whole-encode Wasmtime instructions on the sampled production settings.

A separate trial groups four adjacent pixels when they have exactly the same palette value. It preserves first-occurrence order and updates the existing counts and pixel indices. All three histogram variants passed 99,044 direct comparisons each. Grouping and bulk clearing saved 1.5–2.5% of mean Wasmtime instructions on the selected map cases across four presets. The same variant increased instructions by up to 0.235% on a Kodak case and 0.500% on a map case. All 460 map and 72 Kodak outputs in the instruction tests matched the stock build byte-for-byte. The trials remain experimental.

A follow-up tests two groups within the current block for four equal palette values. When either group qualifies, it dispatches to the equivalent run-counting implementation. This version reproduced all 4,600 BAS and Kartverket encodes and the 72 Kodak instruction-count controls. Mean map instruction savings were 1.52–2.53% across s1, s8, s32 and s99. The highest Kodak instruction increase was 0.125%. Median calling-thread CPU fell across both layers and all four checkpoints at quality 35. Individual CPU increases remained in focused retests, including 5.0% on a Kartverket tile at s99. Switching between kernels in a shared WASM instance and forcing V8's optimized tier gave different results on that tile. Per-tile CPU neutrality is still unverified.

### Reusing luma trial buffers

The luma trial can use cached predictions directly and alternate two coefficient buffers as the best candidate changes. The combined variant reproduced all 4,600 BAS and Kartverket encodes and 72 Kodak controls. On the metered subset, mean Wasmtime instruction counts fell by 0.17–0.23% on maps and 0.20–0.46% on photos. V8 calling-thread time had mixed results, including a median increase of 0.92% on Kartverket at s32 and a median reduction of 1.16% on BAS at s99. A further variant retained the winning prediction in its cache and reduced Wasmtime instructions slightly more across the tested files. The buffer trials remain experimental.
