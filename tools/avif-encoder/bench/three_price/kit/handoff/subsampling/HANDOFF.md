# Chroma subsampling in the three-price AVIF encoder: hand-over

State: the code is complete on commit 9f02195e of claude/any-size-three-price and passes the short exactness checks. The large
size matrix and the measurements at equal time have not been run on it. Nothing is committed or pushed.

## Goal and rules

- Subsampling is an option the caller sets: 4:4:4 (default), 4:2:2, 4:2:0. The encoder never chooses it from the image.
- The encoder weighs every stored sample the same. So luma : Cb : Cr is 1:1:1 in 4:4:4, 2:1:1 in 4:2:2, 4:1:1 in 4:2:0 (per pixel).
  No further weighting. measure.py calls the matching measure `opsnr`. 6:1:1 (`wpsnr`) is only a fixed ruler for reports. Give RGB
  PSNR beside it.
- Compare modes at equal modelled time, never at equal setting.
- Prices do not change with the mode. The budget may: one factor, in one place (`sampled_work` in body5.inc), applied to the
  speed budget and to nothing else.
- 4:4:4 output stays byte-identical to the base, lossy and lossless. The ordinary build (without TINY_THREE_PRICE) stays
  byte-identical. No C or C++ standard library in the module.
- Report 4:2:2's share of the module separately. About +2.4 KB for 4:2:0 was accepted earlier; the total should come down.
- Photos matter most (Kodak, ch-winter, ign-ortho, swisstopo). Maps are expected to lose from subsampling.

## What the patch does

`git apply subsample-9f02195e.patch` on 9f02195e. tiny/src/av1.c is generated: edit the .inc files, then run
`sh tiny/build_av1.sh` in tools/avif-encoder.

- API: `tiny_subsample(TINY_444 | TINY_422 | TINY_420)` (av1.h), `fm_subsample(0 | 1 | 2)` in the module, `TP_SUBSAMPLE=444|422|420`
  for the benchmark driver, `--subsample 0|1|2` for size_check.
- Lossless, alpha and grey frames stay as they are. A small transparent palette can still turn the image lossless, then it is 4:4:4.
- `rgb_is_smaller()` is skipped when subsampling is requested: G, B, R planes cannot be subsampled.
- Header: profile 0 / 1 / 2, chroma sample position 0 (unknown), av1C bits. 4:2:2 is profile 2, so it gets neither profile brand.
- Downsampling: [-1, 5, 5, -1] / 8 in each halved direction (`subsample_source` in frame.inc).
- Chroma planes keep the window's origin and stride; `plane_x`, `plane_y`, `has_chroma` in body1.inc convert positions.
- rect_tx.inc is new: transforms, `RectBlock` and residual coding, moved out of rect.inc, so that the chroma of square blocks in
  4:2:2 (twice as high as wide) can use them. `RectBlock::chroma()` gives the chroma block of any shape.
- A side of 4 shares its chroma with the block before it (8x4, 4x8, 16x4, 4x16 in 4:2:0; 4x4 in both modes). The chroma comes with
  the second block, is predicted from the luma of both, and the first block writes no chroma symbols and leaves the chroma contexts.
- 4:2:2 tries no tall shapes: the format has no chroma block for them (Subsampled_Size is BLOCK_INVALID).
- Chroma palettes in rectangles are tried only where the chroma block is at least 8x8. The format allows them from 8x8 luma on.

## Proven on 9f02195e with this patch

- 4:4:4: 210 files equal the base's (q15/45/75/100 at speed .4 and 1; q40/60 at speed 1 with effort 1). An earlier set of 200 with
  some transparent images was equal too.
- Ordinary module: byte-identical.
- Exactness, short set: 1,279 encodes per mode, 0 failures: libaom's planes equal the encoder's reconstruction (1x1 to 384x256, odd
  sizes, five kinds of source, speeds 0 to 1).
- dav1d gives the same planes as libaom: 6 files per mode here; 216 per mode, with odd sizes and alpha, on 1d768eb3.
- Coverage (scripts/shapes.sh, 21 tiles): 4:2:0 chooses all ten shapes, 4:2:2 all five wide ones, with DC, angled and
  chroma-from-luma prediction and with coefficients. 4:2:2's tall blocks are all in grey images.
- Sanitizer (address, undefined), reduced set of 182 encodes per mode, 1x1 to 129x127: 0 failures and one report, which is in the base
  too: `RectBlock::cut()` shifts by -1 at depth 0 and throws the value away (rect.inc:72 in 9f02195e). Not fixed here.
- Module, gzip -9: 137,343 -> 140,811 (+3,468): 4:2:0 alone +2,538, 4:2:2 +930.

## Measured on older bases: take as expectation, not as result

- Work at equal price against 4:4:4 (counted work, 15 photo tiles, mean of three settings, 34c00d74): 4:2:0 .927, 4:2:2 .910. Hence
  the factor 59/64 for both. On dc0945f5 at one quality: 4:2:0 .835 (setting 1), .924 (.6); 4:2:2 .921, .937.
- Scaling the controller's forecast as well as the budget: 0.1 to 0.2 % smaller for about 5 % more work at .6 (dc0945f5). It only moves
  along the curve, so the rule above stands.
- 15 photo tiles, mean of settings 1 and .6, equal SETTING, dc0945f5: 4:2:0 -2.6 % on 4:1:1 (Kodak -2.5, ch-winter -2.9, ign-ortho -1.1,
  swisstopo -3.8). 4:2:2 -.25 % on 2:1:1 (Kodak +1.1, the others -.3 to -1.5).
- libaom 3.15.3 speed 6, 4:2:0 against its own 4:4:4, 4:1:1, 29 photo tiles: -2.5 % (Kodak -3.0, ch-winter -2.4, ign-ortho -1.6, swisstopo -3.1).
- Maps lose: 6 to 9 % on 6:1:1 for three map layers (first version of the code). Photos lose 4 to 8 % on RGB PSNR there.
- Filter, 4:2:0 at equal 4:1:1: the plain mean of 2 is .5 % larger; [-2, 6, 6, -2] .16 % smaller but worse for decoders that repeat samples.
  Chromium's decode of one 4:2:0 file equalled dav1d with libyuv's bilinear upsampling.
- Chroma step offset, chroma rate weight, deblocking and chroma CDEF refitted per mode: all within about .3 %, so 4:4:4's values stay.
- measure.py: right mode for 432 files; its opsnr is within .05 dB of one computed from dav1d's planes (6 tiles).

## Not proven

1. Any size at equal modelled time, for either mode. A trial run of the scripts on two to six tiles is no result, but it showed one
   thing to check first: at setting 1, 4:2:2 took MORE modelled time than 4:4:4 (5.0 against 4.4 ms, two tiles) although its counted
   work is lower. The probable cause is the plain scalar transform code for tall chroma blocks. That is a guess.
2. How far the reached opsnr is from the dB asked for. In the trial (6 photo tiles) the mean was 2 to 3.7 dB above the request in all
   three modes, 4:2:0 highest.
3. The large size matrix, and the sanitizer on the full short set.
4. Our 4:2:0 against libaom's 4:2:0 at equal time.
5. The span of times between setting 1 and 0 per mode.
6. libaom 4:2:2: the reference encoder's front end has only 4:4:4 and 4:2:0.

## Next steps

Set the variables in scripts/env.sh, then in scripts/: `. ./env.sh; sh mklists.sh`.
Budget the coordinator gave for the measurements: about 2,500 core-seconds in all. The numbers below are estimates.

1. `sh build.sh $SUB_NEW new; sh build.sh $SUB_BASE base; sh identity.sh; sh exact.sh build; sh exact.sh short 2; sh exact.sh short 1` (a few minutes).
2. `sh exact.sh full` (34 jobs, est. 340). `sh exact.sh build san; queued 240 sh exact.sh short 2 san`, the same with 1.
3. `sh measure.sh ours` (est. 700), `python3 eqt.py`. Look at the modelled ms of 4:2:2 first (point 1 above). If they do not agree with
   counted work, count that work properly or make the code faster; do not hide it in `sampled_work`. Confirm 59/64 in ms.
4. `sh measure.sh db` (est. 170), `python3 db.py`. The price counts squared error over all stored samples, so it already follows each
   mode's weights; the question is only how far off it lands.
5. `sh measure.sh aom` (est. 900), `python3 eqt.py`: libaom's own gain and ours against it. If ours gains clearly less than libaom's
   on photos, find out why before running more.
6. Plane decisions: 4:4:4 keeps `rgb_is_smaller()` with its 3.8 dB shift, subsampled modes never use RGB planes. Check on the photos and
   the maps that skipping it costs only what subsampling itself costs; the caller asked for the mode, so it is not overruled.
7. Shrink the module (`sh share422.sh` after each step). Where it grew most, in bytes of code before compression: eval_chroma +1,070,
   encode_frame +730, decide_block +490, cfl_ac_chroma +290, write_plane and write_chroma +500, RectBlock helpers +500. Ideas not tried: write_block's
   own coefficient loops through write_plane; one squared-error function with width and height; one chroma-from-luma average.

## Pitfalls

- Never compare `opsnr` of files in different modes: its weights follow the file. eqt.py converts both sides to the same weights.
- A halved budget for 4:2:0 cost it its whole gain at setting .8. The budget must follow the work of the same choices.
- 4:2:2 has a direction map for chroma CDEF, chroma transforms up to 16x32, and a 64x64 block's chroma is two 32x32 transforms
  whose all-zero contexts start at 10 instead of 7.
- In 4:2:2 the 1:2 chroma sides scale by 1 / sqrt 2; blocks above 256 samples have half the step.
- The ordinary build stays identical only because `ss_x`, `plane_x`, `has_chroma` and others are constants or macros there (body1.inc).
  The gzip size without -n includes the file name; compare modules with cmp.
- bq.py: jobs submitted within 10 s are one batch. A small job sent together with large ones waits with them.
- Times without --ir are taken under load and are not comparable.
- TP_DB=1 makes the driver read qualities as tenths of a dB; without it they are the old 0 to 100 scale (bench/quality_scale.h).
- Lists: k1 to k22 are 256x256 centre crops of the Kodak photos of that number, the rest are map or aerial tiles by layer and z_x_y.
  The tile set may name some differently: mklists.sh prints what is missing. exact.sh takes tiles 11, 14 and 18 of L1 as sources.

## Files

- subsample-9f02195e.patch: `git diff --binary` against 9f02195e.
- scripts/env.sh: variables, and `queued SECONDS COMMAND`. scripts/lists/*.ids: L4 56 tiles, all layers; T1 16 for modelled time;
  L1 21 for checks; P4, P2, P1: 29, 15 and 6 photos.
- scripts/build.sh, identity.sh, exact.sh, dav1d.py, shapes.sh, share422.sh: builds and checks. scripts/measure.sh, aomr.py, aom_cli.c, eqt.py,
  db.py: measurements.
- aom_cli.c is the reference encoder's front end: link it with tools/avif-encoder/src/fmavif.c and a native libaom 3.15.3 (version and
  checksum in tools/avif-encoder/build.sh).
- Needs besides the repository: clang with wasm-ld, SIMDe, libaom with a decoder, ffmpeg with dav1d and libaom, valgrind, Python with numpy,
  scipy and an AVIF-capable Pillow.

All scripts were run on a small sample except `exact.sh full`, `exact.sh short` with san and measure.sh at full size.
