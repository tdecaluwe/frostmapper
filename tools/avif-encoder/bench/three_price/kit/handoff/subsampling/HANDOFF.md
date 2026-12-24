# Chroma subsampling in the three-price AVIF encoder

State: done, in the tree. `tiny_subsample(TINY_444 | TINY_422 | TINY_420)` (av1.h), `fm_subsample(0 | 1 | 2)` in the module,
`TP_SUBSAMPLE=444|422|420` for the benchmark driver, `--subsample 0|1|2` for size_check. 4:4:4 is the default.

## Rules

- The caller sets the mode. The encoder never chooses it from the image.
- Every stored sample weighs the same: luma : Cb : Cr is 1:1:1 in 4:4:4, 2:1:1 in 4:2:2, 4:1:1 in 4:2:0 (per pixel); `opsnr` in
  measure.py. 6:1:1 (`wpsnr`) is only the fixed ruler of the reports, with RGB PSNR beside it.
- Prices do not change with the mode. The time target does, by one factor in one place: `sampled_work` in body5.inc, 7/8 for 4:2:0 and
  15/16 for 4:2:2. It is the work at equal prices against 4:4:4 (29 photo tiles, settings 1 / .8 / .5): .82 / .86 / .93 and .94 / .95 / .92.
- 4:4:4, lossless files and the ordinary build stay byte-identical to 9f02195e, but for the fix below.

## Results (56 tiles, both knobs together; b = base 9f02195e)

Size in % against our own 4:4:4 at EQUAL MODELLED TIME, settings 1 / .8 / .5:

|            | 4:2:0, 4:1:1       | 4:2:0, 6:1:1       | 4:2:0, RGB PSNR    | 4:2:2, 2:1:1       | 4:2:2, 6:1:1       | 4:2:2, RGB PSNR    |
|------------|--------------------|--------------------|--------------------|--------------------|--------------------|--------------------|
| Kodak      | -3.9 / -2.6 / -2.1 | -5.3 / -4.0 / -3.5 | +3.5 / +4.8 / +5.5 | +.3 / +.9 / +1.5   | -2.7 / -2.2 / -1.8 | +1.1 / +1.7 / +2.4 |
| ch-winter  | -3.1 / -2.8 / -2.9 | -3.9 / -3.7 / -3.8 | +1.1 / +1.8 / +2.2 | -.3 / -.5 / -.4    | -1.9 / -2.2 / -2.3 | +.2 / +.1 / +.3    |
| ign-ortho  | -1.3 / -1.0 / -.6  | -2.0 / -1.6 / -1.2 | +3.1 / +3.1 / +3.6 | +.3 / -.4 / +.1    | -.6 / -1.0 / -.7   | +.9 / .0 / +.5     |
| swisstopo  | -4.7 / -3.7 / -3.7 | -5.5 / -4.7 / -4.7 | -.3 / +1.5 / +1.8  | -1.1 / -.7 / -.7   | -2.6 / -2.5 / -2.6 | -.2 / +.3 / +.5    |
| four, mean | -3.3 / -2.5 / -2.3 | -4.2 / -3.5 / -3.3 | +1.8 / +2.8 / +3.3 | -.2 / -.2 / +.1    | -2.0 / -2.0 / -1.8 | +.5 / +.5 / +.9    |
| maps, mean | +3.0 / +4.1 / +4.5 | +.4 / +1.3 / +1.5  | +14 / +18 / +19    | +7.4 / +7.3 / +6.7 | see eqt.py         | +13 / +12 / +12    |

ch-winter and swisstopo are shaded map drawings stored as JPEG, not camera pictures.

- 4:2:2 breaks even on its own weighting. That is the format, not this encoder: libaom's 4:2:2 against its own 4:4:4 gives -.4 / -.2 / +.1 on
  the same four layers at speeds 9 / 7 / 6. libaom's 4:2:0 gains 2.4 / 2.3 / 2.7 there, ours as much.
- Time against 4:4:4 at equal settings 1 / .8 / .5, all 16 tiles, then photos. Modelled: 4:2:0 .81 / .70 / .81, 4:2:2 .94 / .83 / .83.
  Real, in WASM: 4:2:0 .84 / .73 / .82 and .90 / .73 / .83; 4:2:2 1.00 / .87 / .85 and 1.08 / .94 / .93. So 4:2:2 costs photos 8 % more
  time than 4:4:4 at setting 1: its tall chroma goes through rect_tx.inc, compiled for size. Without that attribute: 1.5 to 3 % faster, +760 bytes.
- Against libaom 3.15.3 in the same mode at equal modelled time (speeds 9 / 7 / 6: 6.7 / 21 / 50 ms in 4:4:4), size in %, on the mode's weights:

|            | 4:4:4                 | 4:2:0                 | 4:2:2                 |
|------------|-----------------------|-----------------------|-----------------------|
| Kodak      | -1.5 / -.1 / -.6      | -.8 / .0 / -.3        | -.7 / +.3 / +.7       |
| ch-winter  | -14.9 / -2.3 / -2.7   | -15.6 / -3.1 / -3.8   | -15.0 / -2.8 / -3.9   |
| ign-ortho  | -11.8 / -3.9 / -2.1   | -11.3 / -2.3 / -1.2   | -11.3 / -3.2 / -1.4   |
| swisstopo  | -15.7 / -3.4 / -2.9   | -17.6 / -4.0 / -4.9   | -16.3 / -3.6 / -4.4   |
| four, mean | -11.1 / -2.4 / -2.1   | -11.6 / -2.4 / -2.6   | -11.0 / -2.4 / -2.3   |
| maps, mean | -55 / -19 / -20       | -39 / -13 / -13       | -42 / -14 / -15       |

  libaom's speed 5 (157 ms in 4:4:4, 128 in 4:2:0) is beyond our setting 0 (110 and 90 ms). At .7 of its time we are +.3 % (4:4:4) and -.7 %
  (4:2:0) on the four layers, Kodak +1.9 and +1.3. The front end of libaom here halves chroma by plain means of 2 x 2 pixels, which costs it part of this.
  mapterhorn (heights in RGB) looks 9 to 36 % worse than libaom in 4:2:0. There subsampling itself holds opsnr at 22 to 26 dB whatever
  the size, so a size at equal opsnr says nothing.
- Quality reached less the dB asked for (30 / 35 / 40 / 45), photo mean at setting 1: 4:4:4 +1.5 / 2.3 / 2.3 / 1.4, 4:2:0 +1.8 / 2.7 / 3.0 / 2.6, 4:2:2 +1.6 / 2.4 /
  2.7 / 1.8. Tiles below the request, of 29: 9 / 2 / 2 / 9, 8 / 1 / 1 / 1, 8 / 2 / 2 / 5, by at most 1.6 dB, in 4:2:2 at 45 dB 2.4. Stored planes
  against the encoder's own source (reach.py) give the same picture, so no mode needs a shift of its own. On maps opsnr can stay 20 dB below a
  request of 45: colour that subsampling throws away.
- Planes: 4:4:4 still chooses between Y'CbCr and G, B, R (`rgb_is_smaller`), subsampled modes always code Y'CbCr. Both forced on 56 tiles, settings
  1 and .5: no photo chooses RGB, which would cost them 16 to 23 %; 6 map tiles do, and gain 32 %; wrong choices cost the maps 1.2 to 1.4 %, the
  photos nothing. The 3.8 dB shift fits less well: at equal request RGB files end 2.2 to 3.5 dB below Y'CbCr ones on photos, level to 1.2 dB below on maps. Neither is new with subsampling.
  Tiles that would choose RGB lose much more by subsampling itself than by the planes. The caller asked for the mode, so it is not overruled.
- Module, gzip -9: 137,343 -> 138,726 (+1,383; the first version +3,468): 4:2:0 alone +960, 4:2:2 +423.
- 4:4:4 against b in real time, one module per process: +1.6 / +1.2 / +.6 % at settings 1 / .8 / .5 (first version +2.6 / +1.9 / +1.2). About half is
  the shifts being variables. For the rest no single cause was found: giving back the old square inverse, rectangle transforms, block
  writer or chroma search, one at a time, won back no more than .2 %.

## Checks on the final code

- 4:4:4 against b: 3,640 module encodes (364 tiles, ten settings, three of them lossless) and 210 native files, 0 differ. Ordinary module identical.
- Size matrix with transparency (exact.sh full, 34 jobs): 10,746 encodes in 4:2:0 and 4:2:2, 0 failures. Short set: 0 failures.
- Address and undefined-behaviour sanitizer on the short set, 1,264 encodes per mode: 0 failures, no reports.
- dav1d and libaom decode the same planes: 228 files per mode, 1x1 to 256x256, odd sizes, with and without alpha.
- test_speed_curve.mjs passes. test_cfl.sh does not build its WASM half, on b neither: it lacks -DTINY_MAX_MEMORY. With it, it passes.
- Bug in b, fixed: `tp_race` kept the last image's values, and blocks cut by the image's edge read them. So bytes could depend on the
  image encoded before. Files of images whose sides are not multiples of 64 can differ from b's for this reason alone.

## How it works

- Lossless, alpha and grey frames stay as they are. A small transparent palette can still turn the image lossless, then it is 4:4:4.
- Header: profile 0 / 1 / 2, chroma sample position 0 (unknown), av1C bits. 4:2:2 is profile 2, so it gets neither profile brand.
- Downsampling: [-1, 5, 5, -1] / 8 in each halved direction (`subsample_source` in frame.inc). The plain mean of 2 is .5 % larger.
- Chroma planes keep the window's origin and stride; `plane_x`, `plane_y`, `has_chroma` in body1.inc convert positions. In the ordinary build they
  are constants or macros.
- rect_tx.inc: transforms, `RectBlock` and residual coding for blocks whose sides differ, also the chroma of square blocks in 4:2:2 (twice as
  high as wide). `RectBlock::chroma()` gives the chroma block of any shape. 4:4:4 must keep the rounding of plain matrix products there;
  subsampled chroma takes the fast transform (`fast`).
- A side of 4 shares its chroma with the block before it. The chroma comes with the second block, is predicted from the luma of both, and
  the first block writes no chroma symbols and leaves the chroma contexts.
- 4:2:2 tries no tall shapes: the format has no chroma block for them. It has its own direction map for chroma CDEF, chroma transforms up to
  16x32, and a 64x64 block's chroma is two 32x32 transforms whose all-zero contexts start at 10 instead of 7.
- Chroma palettes in rectangles are tried only where the chroma block is at least 8x8.

## Pitfalls

- Never compare `opsnr` of files in different modes: its weights follow the file. eqt.py converts both sides to the same weights.
- Modelled time comes from a native build at -O2, but rect_tx.inc is compiled for size in the module. So the model flatters 4:2:2 by up to
  7 % on photos at setting 1.
- Real time: one module per process (wasm_ms.sh). Modules that share a process speed each other up, the more alike the more.
- bq.py: jobs submitted within 10 s are one batch. Times without --ir are taken under load and are not comparable.
- k1 to k22 are 256x256 centre crops of the Kodak photos of that number, the rest are map or aerial tiles by layer and z_x_y. Eight of them and four
  mapterhorn tiles were fetched again for these results and may differ from earlier ones. exact.sh takes tiles 11, 14 and 18 of L1.

## Scripts

Set the variables in scripts/env.sh, then in scripts/: `. ./env.sh; sh mklists.sh; sh build.sh $SUB_NEW new; sh build.sh $SUB_BASE base`.

- Checks: identity.sh, exact.sh (build, short, full; san), dav1d.py, wasm_same.mjs, shapes.sh. Size: share422.sh.
- Measurements: measure.sh with eqt.py (`ours`, `aom`), db.py and reach.py (`db`); wasm_ms.sh.
- aom_cli.c is libaom's front end: link it with tools/avif-encoder/src/fmavif.c and a native libaom 3.15.3 (version and checksum in
  tools/avif-encoder/build.sh). For 4:2:2 apply fmavif_422.patch to a copy of fmavif.c.
- Lists: L4 56 tiles, all layers; T1 16 for modelled time; L1 21 for checks; P4, P2, P1: 29, 15 and 6 photos.
- Needs clang with wasm-ld, SIMDe, libaom with a decoder, ffmpeg with dav1d and libaom, valgrind, Node, Python with numpy, scipy and an
  AVIF-capable Pillow.
