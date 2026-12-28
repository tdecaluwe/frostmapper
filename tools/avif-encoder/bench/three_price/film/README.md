# Film frames against SVT-AV1: the method

Question: how close in size, at equal quality, does the three-price encoder come to SVT-AV1 presets 4, 3 and 2 on film material, and in how much time?

## Frames
`film.lst` lists 60 single frames (`get_film.py DIR` fetches them, for research only: never commit, publish or send on a frame, a crop or an encoded copy).
`tune`: 40 frames to work with. `held`: 20 frames, for final checks only, never to tune on. The 29 frames of `kit/frames.lst` are held out too.
Every frame is another shot, and none is a shot of `kit/frames.lst`. Some productions appear in more than one set with different scenes.
Live action first, then animation and grain; SD to 1080p, four in 4K. 4K sources are otherwise halved, which halves their noise.

## Input
Both encoders get the same 8-bit 4:2:0 planes: those this encoder makes from the RGB frame under TINY_420 (BT.601, full range). SVT-AV1 gets them as
`<name>.yuv`. So the conversion plays no part, and quality is measured on the coded planes.

## SVT-AV1
- v4.3.0 (e3d63405, November 2026), built from source with its own defaults (gcc, release, link-time optimisation), called in process by `svt_driver.c`.
- As avifenc would call it: one handle per picture, still-picture mode (`avif` = 1, so all intra), CRF, one thread (`level_of_parallelism` 1).
- `tune` 1 (PSNR). Off: film grain synthesis, variance boost, quantisation matrices, sharpness, luminance bias, AC bias. These are its defaults with
  tune 1. `aq-mode` stays at 2 and does nothing here: it needs lookahead, which all-intra coding has not (checked: the same files with 0).
- Two times: as shipped (up to AVX-512 on this machine), and limited to SSE4.2 (`asm`), since this encoder ships as WebAssembly with 128-bit SIMD.
  The files are the same.

## This encoder
- The bench build of the kit (`kit/bench.sh`): native code of the WebAssembly SIMD paths, up to SSE4.2. Speed and effort at the same setting.
- 4:2:0 through `TP_SUBSAMPLE=420`.

## Measures
- Size: the AV1 data, without container and temporal delimiter (an AVIF container is 270 bytes for either).
- Quality: PSNR of the decoded planes (dav1d) over all stored samples, so Y : Cb : Cr = 4 : 1 : 1.
- Eight qualities each: 4 to 88 here, CRF 62 to 8 there, which are the same quantiser steps. The size difference is the mean difference of log size over the
  PSNR range both curves cover, with monotone cubic interpolation, counted where the reference has .05 to 2 bits per pixel. Averages over frames are
  plain means, so each frame counts the same. Never at equal quality settings.
- Time: CPU time of the process, on one fixed core with nothing else running, encoders interleaved frame by frame, the fastest of the repeats. SVT's contains
  making and freeing its handle, as in avifenc; reading the file is outside for both. Ratios are means of log ratios at the same quantiser step.
- Work counts and modelled time are for tuning only.

## Use
    python3 get_film.py WORK/clips
    cc -O2 -flto -I SVT/Source/API svt_driver.c SVT/Bin/Release/libSvtAv1Enc.a -lm -lpthread -o WORK/svtdrv
    python3 film.py encode WORK/runs WORK/clips/tune.txt tip WORK/tip 1,0.8,0.5,0.25,0 4,16,28,40,52,64,76,88
    python3 film.py encode WORK/runs WORK/clips/tune.txt svt svt:WORK/svtdrv 6,4,3,2 8,15,22,30,38,46,54,62
    python3 film.py compare WORK/runs svt@4 tip@0.5 --list WORK/clips/tune.txt --clips
    python3 film.py time WORK/time.jsonl WORK/clips/tune.txt 76/15,52/30,28/46 3 2 tip=WORK/tip@1,0.5,0 svt=svt:WORK/svtdrv@6,4,3,2 svt128=svt:WORK/svtdrv:sse4_2@4,2

## Baseline (encoder 82499369; large blocks: 77500130)
Size on the 40 tuning frames against SVT preset 4 at equal PSNR, .05 to 2 bit per pixel; CPU time on 12 of them (3 qualities, one repeat) over preset 4 as shipped / limited to SSE4.2.

| | size, % | .05-.2 | .2-.6 | .6-2 | time as shipped | against SSE4.2 |
|---|---|---|---|---|---|---|
| SVT 6 | +8.3 | +10.7 | +7.5 | +5.4 | .26 | .25 (itself SSE4.2) |
| SVT 4 | 0 | 0 | 0 | 0 | 1 | 1 |
| SVT 3 | -2.5 | -3.1 | -2.2 | -2.0 | 1.97 | 1.80 |
| SVT 2 | -3.8 | -4.9 | -3.4 | -3.0 | 3.41 | 3.30 |
| ours 1 | +30.3 | +37.8 | +28.7 | +18.5 | .11 | .08 |
| ours .8 | +14.5 | +15.9 | +16.0 | +11.7 | .31 | .21 |
| ours .5 | +6.4 | +8.4 | +6.5 | +3.9 | 1.00 | .69 |
| ours .25 | +3.3 | +5.2 | +2.8 | +1.3 | 2.59 | 1.79 |
| ours 0 | +3.2 | +5.4 | +2.7 | +1.2 | 2.98 | 2.06 |

With the large blocks: 28.7, 13.9, 5.9, 2.3, 2.2 % at settings 1 to 0 for the same time within 3 to 8 %.

## Where the gap comes from

Tuning frames only. Size at equal PSNR in percent, 16 frames unless stated. Sizes of effects under about .2 % are noise.

**SVT preset 4 with one tool off** (its value to SVT), and the CPU time it takes (2 frames of at most 1.5 megapixels, best of 3 interleaved runs, native SIMD):

| tool | larger without | time saved without |
|---|---|---|
| quantisation by rate and distortion | 4.4 | 26 |
| all directional angles | 3.1 | 23 |
| transform types | 2.3 | 28 |
| chroma from luma | 2.0 | 9 |
| smaller transforms in a block | 1.5 | 24 |
| CDEF | 1.3 | 2 |
| Wiener filter | 1.15 | 0 |
| probabilities updated during the search | 1.0 | 4 |
| more candidates coded in full | .64 | 20 |
| deblocking | .46 | 0 |
| filter intra | .35 | 0 |
| blocks of 64x64 | .11 | not timed |

At preset 2: rectangles 1.5, Wiener 1.25, 4x4 blocks 0.

**Luma alone** (six frames made grey, setting 0 against preset 4, by adding one part after the other):

| both encoders with | ours |
|---|---|
| 16x16 blocks only, no filters | +5.3 |
| every partition, no filters | +1.4 |
| deblocking and CDEF | +2.4 |
| Wiener filter (SVT only) | +3.6 |

The full 4:2:0 pictures of these frames: +4.1. At equal size our chroma is .4 to .7 dB lower and luma level, but that is a matter of shares: other chroma quantiser offsets and rates
gave between +.08 and +.37 %, and trying every chroma mode but the smooth ones gave -.35 %.

**Forced in ours:** every luma mode with every transform type, by true cost, square blocks only: -2.9 with 16x16 blocks alone, -.6 with every partition. More types for the
winning mode alone: -.05; all angles of it: -.2. Trials at a hundredth of the price at setting 0: 0, so everything offered is bought there already. Lambda is right within .4 %.
Rate-distortion quantisation 1.2 times as strong: +.1. Deblocking 1.5 times as strong with CDEF's primary strength halved: -.6 (alone: -.2 and -.3), at no cost in time.
Skipping that quantisation where an estimate already exceeds the rival's cost by 1.2 times: 58 % of its coefficients saved for .5 % of the gain of the trials (from a log, not built).

**Filter strengths against the tiles** (all 364, 4:4:4, equal settings; film: 16 frames at setting .5). The one table for all pictures stays as it is:

| change | film | tiles at 1 / .8 / .5 / 0 | worst layer |
|---|---|---|---|
| deblocking x1.25 | -.15 | -.01 / +.01 / +.04 / +.05 | +.20 |
| deblocking x1.5 | -.21 (-.53 at setting 1) | .00 / +.06 / +.12 / +.15 | +.44 |
| CDEF primary x.5 | -.30 | +.15 / - / -.01 / - | +.55 |
| both (x1.5, x.5) | -.61 | +.12 / - / +.08 / - | +.43 |

What film wants, maps pay for. CDEF can carry several strengths and choose one per 64x64 block, which would settle it by content.

## Who does how much

Calls on one 704x576 frame (`city_4cif`), per 8x8 area, counted by callgrind; about the same quality. Before the change below:

| | SVT 6 | SVT 4 | ours at .5 |
|---|---|---|---|
| predictions built | 7 | 66 | 260 |
| candidates coded in full (ours: planes) | 2.4 | 10.5 | 60 |

SVT ranks by transformed differences and codes few in full; ours codes most of what it tries.

## Finishing a transform is an offer (`finish.inc`)

After plain quantisation the final cost can be estimated. 83 % of the coefficients refined on tiles, 94 % on film, belonged to transforms whose estimate was already above the rival's cost,
and brought 7 and 18 % of the gain. The refinement is now bought by the forecast of what it can still win against its work. Rectangles no longer count their bits a second time.
Against 147df9db, all 364 tiles in 4:4:4:

| setting | size | work | modelled time (28 tiles) | film size | film work |
|---|---|---|---|---|---|
| 1 | +.01 | -.2 | -.5 | -.09 | +.2 |
| .8 | .00 | -3.3 | -3.0 | | |
| .5 | -.02 | -4.5 | -3.1 | -.19 | -1.5 |
| 0 | .00 | -6.7 | -7.2 | -.10 | -4.3 |

Worst layer +.32 % (mapterhorn, six tiles, at .8), next +.18 %. Lossless files are the same size and exact. Compiled size +.7 kB (gzip); the ordinary build is unchanged.

## Ranking modes by transformed difference

Which modes get a full trial was decided by the sum of absolute differences.
The sum of absolute Hadamard coefficients (8x8, or 4x4 where a side is 4) plus the rate of the mode is a better judge.
Cost left on the table when only the best 1, 2 or 3 modes are coded, against coding all of them (setting .5, 91 tiles / 3 film frames, %):

| block | differences, 1 / 2 / 3 | transformed, 1 / 2 / 3 |
|---|---|---|
| tiles 4x4 | 6.6 / 3.3 / 2.0 | 4.4 / 1.9 / 1.0 |
| tiles 8x8 | 10.7 / 4.9 / 2.0 | 4.0 / 1.5 / .7 |
| tiles 16x16 | 7.3 / 2.3 / 1.3 | 3.3 / 1.4 / .7 |
| film 8x8 | 7.8 / 3.5 / 1.8 | 4.0 / 1.5 / .6 |
| film 16x16 | 7.6 / 3.8 / 2.0 | 4.1 / 1.6 / .7 |

Used for blocks, angles, split children and rectangles (`tiny/src/rank.inc`), against the step before:

| setting | 364 tiles, size | work | modelled time (28 tiles) | 6 film frames, size | work |
|---|---|---|---|---|---|
| 1 | -.67 | -2.0 | +.3 | -3.66 | -.9 |
| .8 | -.08 | -2.1 | -.2 | | |
| .5 | -.09 | -2.6 | -.3 | -.67 | -4.7 |
| 0 | -.08 | -1.8 | +1.3 | -.29 | -4.0 |

Counted work overstates the saving: go by the modelled time.
A first version charged 90/4096 unit per pixel for a sum that costs 100 to 330, and looked faster than it was.

On the merged base (0c80a799) the ranking gives -.58 / -.04 / -.04 / -.09 % on the 364 tiles at 1/.8/.5/0, worst layer +.24 %.

## Mode and transform type together: the ceiling

The mode is chosen with one transform type or its own, the other types are tried on the winner only.
What trying them together could bring, with the extra trials not charged (setting .5; nothing of this is built):

| extra trials | 91 tiles, size | total work (30 tiles) | 6 film frames, size | total work (3 frames) |
|---|---|---|---|---|
| squares to 16x16: every mode with every type | -.51 | | -.37 | |
| squares to 16x16: the 3 best ranked modes with every type | -.44 | +41 % | -.21 | +33 % |
| rectangles to 16: every type for the modes offered | -.09 | +7 % | -.42 | +13 % |
| rectangles: 8 further modes, with every type to 16 | -.10 | +34 % | -.50 | +61 % |
| all of it | -.67 | | -1.31 | |

The size alone misleads. Moving the setting buys, per 1 % of work, about .03 % on tiles between .8 and .5, .012 % between .5 and 0, and .023 % on film between .5 and 0.
Only the types of the rectangles' offered modes beat that, and only on film (.03 %).

Tried for the squares and dropped: two priced trials for each rival of the winning mode, the identity (forecast by the spikes of its residual) and the ADST along its residual's energy (forecast by the mode's distance from the winner).
The forecasts were good, the gain was not: at .5, 91 tiles +.07 % and film -.10 % for 2.6 and 4.2 % more work; at 0, +.04 and -.16 % for 3.6 and 3.9 %.
Either trial alone gave -.02 to -.05 % on tiles for 1 to 2 % more work.

## Real time of the ranking at the fast end

WebAssembly, 122 tiles, interleaved in one process, best of 12 rounds (setting 1) and 7 (.8), against the main branch at 4d2a9043:

| setting | q20 | q40 | q60 | q80 | the same module twice |
|---|---|---|---|---|---|
| 1 | +.3 | +.8 | +.4 | +.2 | +.3 to +.4 |
| .8 | -.3 | -1.0 | +.2 | +1.6 | -.2 to +.3 |

So the time is unchanged, except perhaps at .8, q80. Sixteen tiles are too few for this: two of them, at +23 and +26 %, made it look 2 % slower.

## What the bought trials forecast and bring

Gain over forecast of the trials bought, from the tables alone, before and after the new ranking (91 tiles, 6 film frames):

| trial | tiles, 1 | tiles, .8 | film, 1 | film, .8 |
|---|---|---|---|---|
| mode | .51, .48 | .62, .55 | .48, .32 | 1.04, .64 |
| further mode | 1.54, 1.53 | 1.85, 2.48 | .72, .55 | 1.19, .84 |
| small split | 1.49, 1.74 | 1.31, 1.43 | .49, .48 | not usable, see below |
| directions, CfL, palettes | unchanged | unchanged | unchanged | unchanged |

So the mode trials do promise too much after the ranking, as their first pick is better.
Refitting both mode tables on all offers at 1, .8 and .5, tiles and film together, moved them by one to four quarter octaves and brought nothing (tiles +.05/+.02/-.02 %, film +.02/-.06/-.03 % at 1/.8/.5): not taken. What an image's own trials teach corrects them already.

The log showed two faults in that learning, both fixed, neither visible in size (364 tiles +.01/.00/.00/.00 %):
an identity transform offered before any other type was finished counted as a saving of 1e28 bytes and taught a yield of 100 % (28000 times on the six frames at .8), and the first mode of a small split could learn a negative amount of work, wrapped to 2^52 units.

## Second baseline: large blocks, Wiener filter, ranking (a2b2c2dd)
Size as before (40 tuning frames); time on 12 of them, 3 qualities, the best of 3 interleaved repeats (the second best lies 2 % above), over preset 4.

| | size, % | .05-.2 | .2-.6 | .6-2 | time as shipped | against SSE4.2 |
|---|---|---|---|---|---|---|
| SVT 6 | +8.3 | +10.7 | +7.5 | +5.4 | .26 | .24 |
| SVT 4 | 0 | 0 | 0 | 0 | 1 | 1 |
| SVT 3 | -2.5 | -3.1 | -2.2 | -2.0 | 1.91 | 1.82 |
| SVT 2 | -3.8 | -4.9 | -3.4 | -3.0 | 3.40 | 3.21 |
| ours 1 | +23.8 | +29.3 | +22.8 | +15.0 | .11 | .08 |
| ours .8 | +9.0 | +10.5 | +9.2 | +7.5 | .39 | .27 |
| ours .5 | +2.9 | +4.6 | +2.5 | +1.3 | 1.16 | .82 |
| ours .25 | +.3 | +1.8 | -.5 | -.9 | 2.67 | 1.88 |
| ours 0 | +.2 | +1.8 | -.6 | -1.0 | 2.97 | 2.10 |

With the further modes at their right price (next section): +9.1 at .8 and +3.0 at .5, for 2 and 8 % less time.
So preset 4's size is reached, in twice its time with the same SIMD width. Below .2 bit per pixel we lose, above it we win slightly.

## Is every kind of trial bought at the same price?
If the forecasts are right, buying more or less of one kind trades size for work as moving the price of all does.
Each kind's forecast times 3 and times 1/3, setting .5, 91 tiles and 6 film frames. "Net" is the size left after paying for the work at the rate of all kinds together.
Only the further luma modes (beyond the usual ones, `further_mode_trial`) stood out:

| forecast | tiles: size, work, net | film: size, work, net |
|---|---|---|
| x 3 | -.13, +5.0, -.04 | -.21, +9.9, +.14 |
| x 1/3 | +.02, -5.1, -.12 | +.02, -6.5, -.31 |

What one of them saves in its block, other trials would mostly have found: a fifth of it now counts as lasting, not four fifths.
The other 23 kinds lie within about twice their standard error of the common rate, but for the chroma screen on tiles (x 3: -.13 % for +2.3 % work, net -.08), which is open.

Against a2b2c2dd: 40 film frames +.12 % at .8 and +.11 % at .5 for 2.2 and 7.9 % less real time;
364 tiles .00/+.12/+.04 % at 1/.8/.5, and in WebAssembly (122 tiles) 0/-3.6/-4.7 % real time. Setting 0 does not change.

On the next base (f1092248) the same change gives, on 91 tiles, +.14 % at .8 and +.04 % at .5 for 2.5 and 3.4 % less WebAssembly time, and on 6 film frames +.05 and +.12 % for 5 % less work: a gain at .5, even at .8 on tiles.

## Where the losing work is, and what of it can be saved (setting .5)
Share of all counted work, 30 to 46 tiles and 6 film frames, qualities 20, 50 and 75.

| | tiles, % | film, % |
|---|---|---|
| squares: codings that improved their block | 13.9 | 12.5 |
| squares: codings that lost | 14.1 | 14.6 |
| squares: the first coding of a block | 8.1 | 6.2 |
| squares: chroma | 6.7 | 2.9 |
| rectangles that lost | 10 | 24 |
| rectangles that won | 3 | 14 |

An oracle that skipped every losing trial would save 24 % on tiles and 38 % on film; that is the ceiling for "fewer full codings".

- Coding a mode with one of its two transform types first, and the second only by offer: no gain (tiles +.02 %, film +.02 % for +.4/-1.4 % work at .5; stricter: film +.05 to +.31 %).
  The refinement is already skipped for 42 (tiles) and 61 % (film) of the losing 4x4 codings, so the second type costs little where it is hopeless. Dropped.
- Stopping a rectangle after its first part, by a forecast of the rest (its share of the node's error and activity): 1.1 to 1.6 % of film's work for .5 to 1 % of what rectangles bring. Small; not built.
- The share of a further luma mode's saving that lasts depends neither on the block size (8, 16, 32) nor on the setting (.8, .5, .25): .05 and .5 instead of .2 leave at most .04 % net on tiles, and on 16 film frames at most .15 % (standard error .07), without a pattern.
- Two trials inside a rectangle ran unpriced: cutting its luma into square transforms (film 5.7 % of all work, a win in 10 %), and searching a palette where no block around has one (film 2.7 % of all work for no gain, tiles .9 %).
  Both are offers now (`FURTHER_CUT`, `FURTHER_PALETTE`). What a cut brings per work grows a thousandfold with the bits per pixel, which its forecast knows.

The two offers: 40 film frames -.11/-.23/+.01 % size at .8/.5/.25, real time -2.2/-3.7 % at .8/.5;
364 tiles .00/+.01/.00/+.01 % at 1/.8/.5/0 for 0/-.2/-.8/-1.2 % counted work, WebAssembly time unchanged; lossless identical.
On the next base (148463c3): 40 film frames +.01/-.19 % at .8/.5 for 1.3 % less counted work, worst frame +2.1 % (Noise_AnimationCrayon at .8); 91 tiles .00/-.01/-.02/.00 % at 1/.8/.5/0. So a gain at .5, no more than a little time at .8.

Repeated on 04d800af, whose rectangles search harder: 40 film frames -.02/-.27 % at .8/.5, real time -3.6/-2.4 % (12 frames, 3 repeats, second copy of the base -.1/-.1 %);
364 tiles .00/+.01/.00/+.01 % at 1/.8/.5/0, work .0/-.2/-.9/-1.7 %, worst layer mapterhorn +.28 % at .5; lossless files of 91 tiles and the ordinary build unchanged, 203 bytes more gzipped.
Against SVT-AV1 4.3 at equal PSNR (40 frames for size, 12 for time):

| setting | against preset 6: size, time | against preset 4: size, time |
|---|---|---|
| .8 | -1.1 %, 1.42 | +8.8 %, .37 |
| .5 | -6.6 %, 4.05 | +2.7 %, 1.06 |

## How SVT-AV1 4.3 chooses block sizes in still pictures
From its source (Source/Lib/Codec) and an instrumented build; 16 film frames, crf 15 to 58.

- **First pass (PD0)**, `svt_aom_pick_partition_pd0` and `md_encode_block_pd0` (product_coding_loop.c): every square from 64x64 to 8x8 (4x4 too up to preset 3) with one candidate only,
  DC (`inject_intra_candidates_pd0`, mode_decision.c) from *source* neighbours (`pd0_use_src_samples`), luma only, one DCT, quantised, estimated coefficient rate, no refinement (`full_loop_core_pd0`). No ranking of modes, no other shapes.
  All-intra presets 0 to 8 use this same pass (`set_pic_pd0_lvl_allintra`: level 0 or 1); from 9 on an even lighter one.
- **Second depth**, `perform_pred_depth_refinement` (enc_dec_process.c), level by preset in `svt_aom_sig_deriv_mode_decision_config_allintra`: presets 0 to 4 the same level 6, preset 5 level 9, preset 6 and up level 10 = the first pass decides alone.
  Level 6 adds at most one depth up and one down, each only where the first pass's costs are close: parent within 15 % of four times the block, children within 15 % of it (only the children's limit is scaled with qp);
  no parent above the superblock's largest chosen size and no child below its smallest; no child where the split flag alone costs over 3 % of the block.
- **Early exit** going down, `test_split_partition` and `_pd0`: before each quarter, stop when the split's cost so far reaches the parent's; before the first already when the split flag costs 5 % of it (`set_depth_early_exit_ctrls` level 1).
- Presets 4 and up code no rectangles in still pictures (`svt_aom_get_nsq_search_level_allintra`: 0).

| preset | first pass, share of block search | final size = first pass's, share of the area | area with a second depth |
|---|---|---|---|
| 6 | 11 to 18 % (9 % of all time) | 100 % | 0 |
| 5 | 4 to 7 % | 84 to 99.6 % | 1 to 34 % |
| 4 | 2 to 3 % | 67 to 80 % | 52 to 89 % |
| 2 | .4 to 2 % | 63 to 80 % | 52 to 89 % |

At preset 4, 16 frames, equal PSNR: without the second depth 3.2 % larger, with nearly every depth .3 % smaller (block search 1.4 times as long at crf 30). At preset 2 without it 3.0 % larger.

## Would such a light look help our split forecast?
`split_look/`: a patch to the split log and `evaluate.py`. 101000 blocks of 30 tiles, 298000 of 6 film frames, coded both ways at setting .5; the forecast refitted with and without the look, each group of pictures judged by a fit on the others.
Look: the block whole and its four quarters, predicted from the encoder's own reconstruction.

| look | units per pixel (16x16) | cycles | savings found with 40 % of the split work, 16x16: tiles / film |
|---|---|---|---|
| none | 0 | 0 | 64.3 / 69.1 % |
| transformed difference, DC | .10 | 5 | 65.3 / 70.6 |
| transformed difference, best of 13 modes | 2.3 to 2.8 | 47 to 59 | 68.6 / 71.1 |
| **DC and one DCT, estimated bits (as SVT)** | **.70** | **14 to 16** | **70.5 / 75.4** |
| the same for the best of 5 modes | about 1.6 (estimated) | | 71.0 / 76.6 |

A 16x16 split costs 64 units per pixel on tiles, 30 on film. Net of its own price, the DC and DCT look is worth, bought only where the free forecast lies within one octave of break-even:

| price of work, about that of | tiles: 8, 16, 32 | film: 8, 16, 32 |
|---|---|---|
| setting .5 (5e-5) | .04, .04, .02 % | .00, .04, .02 % |
| setting .8 (2e-4) | .05, .34, .11 % | .00, .08, .07 % |
| setting 1 (4e-3) | not evaluated; at 1.5e-3 .01, .00, .16 % | .00, .00, .00 % |

Bought for every block it is worth less, at high prices nothing or a loss. The model counts what a split seems to save, not what lasts in the file, and all blocks were logged at setting .5, so the real gain is still to be shown.

## Which blocks try a rectangle (`RectInputs` in `rect.inc`, `fit_rect.py`)
Logged for every node what each shape would have saved and cost, and whether the node was still there once the superblock was decided (91 tiles, 16 film frames).
On film 38 (setting .5) to 52 % (.8) of the work on halves of 16x16 went to nodes a larger block then replaced.
The old forecast knew the bits per pixel, rows against columns of the source, palettes, and three classes of the race with the blocks around.

Net value of halves of 16x16, saving minus priced work, % of the bytes, on pictures the fit had not seen (simulation):

| inputs | tiles .5 | film .5 | tiles .8 | film .8 |
|---|---|---|---|---|
| the old forecast in the encoder, with what it learns in the picture | .166 | .787 | .011 | .264 |
| all 46 inputs, no learning in the picture | .208 | .919 | .043 | .376 |
| without the node's own race of whole and quarters | .171 | .884 | .032 | .332 |
| without rows against columns of the source | .193 | .813 | .034 | .301 |
| without the content densities | .165 | .911 | .042 | .360 |
| without: palettes, steps of the residual, error by half, the block's mode | within .003 of all | | | |

- One regression for "saves and lasts" beats a saving times a chance of lasting. What a trial teaches the picture counts only if its node lasted, so lessons wait for the end of the superblock.
- If one direction fails at its first part, the other is 2 to 3 times as likely to pay at 16x16 as forecast alone; if it fails at the end or wins, half or a quarter.
- Quarters add nothing in simulation at .5 and .8, but at 0 the encoder without them is .2 % larger and 12 to 15 % slower.
- Setting 0: work is nearly free, so everything was tried. A random floor (`RECT_FLOOR`) removes what hardly pays.
- `RECT_KEEP` .8: .65 and 1 are no better at equal work at .5 and .8 together.
- WebAssembly time follows the counted work if both runs use the same mode: `both`, not `effort`, in the jobs of `time_encodes.mjs` equals `TP_WITH_EFFORT`.

Against 40c85256: 364 tiles -.01/-.15/-.19/+.04 % at 1/.8/.5/0 for +.6/+2.1/-.1/-15.6 % counted work; 40 film frames -1.12/-.21 % at .8/.5 for +6.0/-2.9 %.
Of these 24 were not in the fit: -1.12/-.19 %. Real time on film, one base earlier (12 frames, 3 repeats, control +.2/+.4 %): +4.8 % at .8, -8.2 % at .5. 2451 bytes more gzipped.
Against SVT-AV1 4.3: .5 is 2.5 % larger than preset 4 in .96 of its time, 5.3 % larger than preset 3 and 6.8 % than preset 2; .8 is 2.2 % smaller than preset 6 in 1.35 times its time.

### The same forecast with fewer inputs
What each input is worth (net value as above, sum over node sizes, half of the blocks; refitted without it) and its bytes gzipped:

| left out | tiles | film | bytes |
|---|---|---|---|
| nothing | .058 | .414 | |
| rows against columns | .044 | .304 | not measured |
| race of whole and quarters | .048 | .390 | not measured |
| imbalance of the quarters | .053 | .404 | 136 |
| content densities | .051 | .405 | 190 |
| activity imbalance | .057 | .407 | 200 |
| equal modes of quarters | .047 | .415 | 238 |
| the block around | .058 | .412 | 86 |
| error, quantiser, how near the block around is to winning | .059 | .419 | 206 |
| own slopes for quarters (they keep a constant) | .051 | .422 | |

Kept: bits, race, imbalance, equal modes, rows against columns, shared slopes: 746 bytes less. 91 tiles -.04/.00 %, 40 film frames +.10/+.07 % for 2.2/1.0 % less work at .8/.5.

## The price of a palette map (`pal_map_code`)
kv-grey z14_8515_4600 lost 1.3 dB at quality 20, setting .5: one 8x8 palette, worth half a byte, had a noisy map. It taught the map tables that colours
change often, and every later 32x32 palette was priced at two to three times its cost: 17.9 bytes in one run, 45.9 in the other, same block, same two colours.
The coder adapts within a few dozen symbols; the price did not. Only 64x64 maps were replayed.
Now all maps are priced from their symbol counts: own entropy, plus the excess of the tables as they stand fading with the symbols, plus learning.
Against replays the error on contexts of 256 symbols and more is 12 bits instead of 74. Replaying every map costs 7 to 13 % real time on tiles, this none we could measure.
Lossless keeps the old price: with the new one its files were .02 % larger.

## Four qualities do not judge a picture (`fine_ladder.py`)
Tiles with few colours have curves jagged by 2 to 4 %, with every version. At 20/40/60/80 the previous step had 0/4/4 tiles over +1 % at 1/.8/.5; over 22 qualities it has none.
Tiles named as worst: kv-grey z14_8515_4600 +3.2 % is +.1 %, kartverket z16_34060_18403 +2.1 % is +.2 %.

Both steps with the rectangle forecast, against 40c85256: 364 tiles over 22 qualities -.10/-.30/-.30 % at 1/.8/.5 (3 tiles over +1 % at each, 14/41/23 under -1 %), over four qualities .00 % at 0,
for +1.6/+1.8/+2.7/-9.9 % counted work. 40 film frames -1.03/-.11 % at .8/.5; real time on 12 of them +2.8/-8.0 %, control -.8/+.7 %. 1634 bytes more gzipped.

## The gap by rate
40 frames, setting .5 against preset 4, by the bits per pixel of preset 4: under .05 +11.2 %, to .1 +3.7, to .2 +2.7, to .4 +1.6, above +1.3 to +1.5.
`tears_6200`, the largest gap (+8.2 %), is mostly a low-rate frame: +12.0, +9.7, +6.9, +3.0 % in the first four.
Its gap and those of `blue_sky` and `city_4cif` under .1 bits per pixel fall by a third to two thirds at setting 0: trials that are not bought at .5.

Size at equal PSNR and CPU time over that of preset 4 (12 frames, native, best of 2; its time interpolated at the same PSNR), by our quality and setting:

| quality | .5 | .35 | .25 | 0 |
|---|---|---|---|---|
| 76 | +1.6 % at 1.35 | +.1 at 2.46 | -.4 at 3.69 | -.6 at 4.74 |
| 52 | +2.6 at .79 | +.4 at 1.46 | -.3 at 2.52 | -.5 at 3.92 |
| 28 | +5.8 at .60 | +3.9 at 1.01 | +3.4 at 1.68 | +3.1 at 2.49 |
| 16 | +8.5 at .41 | +6.0 at .71 | +5.2 at 1.21 | +4.9 at 1.85 |

One setting spends 1.35 times the time of preset 4 at quality 76 and .4 times at 16. At low quality 3 to 5 % remain whatever is bought: tools or decisions we lack there.

### Which blocks lose on `tears_6200`
Setting .5 against 0, same quality index, costs by superblock: halves of 64x64 blocks cover 45 / 35 / 32 % of the picture at 0 and .3 / .8 / about 1.5 % at .5 (quality 16 / 28 / 40).
The quarter of the superblocks with the least change between pixels has 10 % of the cost and 20 % of the gain; the rest of the gain is spread evenly.

One kind of offer at a time at a sixteenth of its price, setting .5, qualities 10 to 52 (size % / counted work %):

| offers | tears_6200 | blue_sky | mean of 6 low-rate frames |
|---|---|---|---|
| halves of 64x64 | -1.96 / +7 | -.22 / +10 | -.43 / +5 |
| other rectangles | -1.59 / +75 | -1.32 / +108 | -1.43 / +87 |
| modes, palettes and types of squares | -.62 / +14 | -.40 / +38 | -.54 / +27 |
| finishing a transform | -.15 / 0 | -.17 / +4 | -.15 / +1 |
| further search of a rectangle | -.10 / +2 | -.22 / +5 | -.19 / +5 |
| chroma | -.04 / +7 | -.13 / +13 | -.17 / +8 |
| both kinds of rectangles | -4.57 / +142 | -2.48 / +197 | -2.53 / +149 |
| setting 0 | -6.21 / +423 | -3.73 / +515 | -3.60 / +385 |

The halves of 64x64 are worth their work on this frame five times over and hardly on `blue_sky`: their forecast (`halves64_forecast`) does not know which.

## Halves of 64x64 in the rectangle forecast (prepared; final fit after the new work weights)
Base: claude/any-size-three-price 5084357c, the rectangle and palette steps, claude/avif-subsampling 4943fe7d. A row of `rect_forecast.inc` replaces `halves64_forecast` and its table: -239 bytes gzip.
Fitted on 91 tiles and 16 film frames, 4 or 3 qualities, .5 and .8, 71000 nodes of 64x64 (`fit_rect.py` with a `TP_RECT_LOG` build).
Same sizes for more or less the same work, so far: 40 film frames -.23 % at .8 with +3.5 % counted work, +.03 % at .5 with -.4 %; 91 tiles 0, -.02, 0, 0 % at 1, .8, .5, 0 with +.5, +.7, +.4, -.9 %.

The halves are no longer what `tears_6200` lacks. At a sixteenth of their price they save .5 % there and .2 % over 40 frames (counted work +14 %), where they saved 2 % before whole 64x64 blocks were searched with several modes.

By bits per pixel of SVT (`rate_bands.py`, 40 frames, mean over the common PSNR range, which weights low rates more than the averages above):

| against | setting | .02-.05 | -.1 | -.2 | -.4 | -.8 | -2 |
|---|---|---|---|---|---|---|---|
| preset 4 | .5 | +5.3 | +4.0 | +2.9 | +1.5 | +1.3 | +1.4 |
| preset 4 | 0 | +1.5 | +.5 | -.2 | -1.6 | -1.8 | -1.3 |
| preset 3 | .5 | +9.6 | +7.9 | +5.8 | +4.1 | +3.5 | +2.9 |
| preset 3 | 0 | +5.7 | +4.3 | +2.6 | +1.0 | +.3 | +.2 |
| preset 2 | .5 | +12.5 | +10.0 | +7.5 | +5.5 | +4.6 | +3.9 |
| preset 2 | 0 | +8.5 | +6.3 | +4.3 | +2.3 | +1.3 | +1.2 |

## The rectangle and palette steps on tip 2a78d244 (f1750fe8, 86f81016)
Without the row for the halves of 64x64, which is parked in 63c5d685 until the work weights are corrected.

Causes of the tiles that lost with bd5e68b9, each part alone on 5084357c:
- Setting 1, and most at .8: the new price of palette maps, and there chroma maps. An exact replay of the adaptation loses on the same tiles, so the price is not wrong for the block; what the extra chroma palettes do to the rest of the picture is not understood.
  With luma maps only the mean over 364 tiles stays (-.08 / -.26 % at 1 / .8) and the sure losers over .7 % go from 2 to 1 and from 6 to 0.
- Setting .5: the rectangle forecast, where it spends 6 to 12 % less work (`mapterhorn__10_533_358`, `kartverket__z16_35061_18453`, `kv-grey__z15_17099_9022`). With twice the offers they lose .3, .7 and -.1 % at +5, -4 and +6 % work.

364 tiles, 44 qualities from 6 to 92, size at equal PSNR with each quality counted once; real time in WASM, 16 tiles, control within .35 %:

| setting | size | counted work | real time | over 1 dB better / worse at the same quality |
|---|---|---|---|---|
| 1 | -.07 % | +.9 % | +2.3 % | 55 / 3 |
| .8 | -.26 % | +2.2 % | +2.3 % | 51 / 11 |
| .5 | -.31 % | +2.4 % | +3.0 % | 43 / 6 |
| 0 (91 tiles) | -.10 % | -11.0 % | -8.6 % | 17 / 5 |

40 film frames, 4:2:0: -.99 % at .8 (counted work +3.8 %), -.09 % at .5 (-3.5 %). Six low-rate frames at 0: +.07 %.

## With the corrected work weights and the halves of 64x64 forecast like the others (c1dbbaeb)
Against ae66551b: 40 film frames -.35 % at .8 (counted work +2.8 %), -.06 % at .5 (-.1 %); 364 tiles 0 / -.05 / -.02 % at 1 / .8 / .5 (+.2 / +1.5 / +1.8 %).
Real WASM time, control within 1 %: tiles +2.1 / +.3 %, film crops +7.0 / +1.7 % at .8 / .5; counted work on the same crops +7.3 / +2.8 %.

Average size at equal PSNR against SVT-AV1, 40 tuning frames / 20 frames kept aside, used here for the first time:

| setting | preset 4 | preset 3 | preset 2 |
|---|---|---|---|
| .8 | +7.2 / +7.2 % | +10.2 / +10.0 | +11.9 / +11.7 |
| .5 | +2.3 / +2.5 | +5.2 / +5.1 | +6.8 / +6.7 |
| 0 | -.6 / -.4 | +2.1 / +2.2 | +3.7 / +3.7 |

Size and single-threaded CPU time over SVT's at the PSNR our file reaches (`time_at_psnr.py`): 12 frames, four qualities, native builds, best of 2 repeats, interleaved.
Time over SVT as shipped / limited to SSE4.2. The machine was not quiet: the second repeat is 13 % above the best (median). A copy of our encoder as control: 0 % on average, -4 to +7 % by quality.

| ours | against | quality 76 | 52 | 28 | 16 | all |
|---|---|---|---|---|---|---|
| .5 | preset 4 | +1.7 % at 1.32 / 1.02 | +2.5 at .88 / .55 | +4.9 at .65 / .39 | +5.5 at .45 / .26 | +3.6 % at .77 / .49 |
| 0 | preset 4 | -.6 at 4.94 / 3.83 | -.8 at 4.20 / 2.60 | +2.0 at 2.74 / 1.62 | +1.7 at 1.93 / 1.12 | +.6 at 3.24 / 2.06 |
| .5 | preset 3 | +3.4 at .71 / .58 | +4.7 at .44 / .32 | +7.6 at .33 / .22 | +9.4 at .22 / .14 | +6.3 at .39 / .27 |
| 0 | preset 3 | +1.2 at 2.65 / 2.18 | +1.4 at 2.09 / 1.53 | +4.6 at 1.39 / .92 | +5.6 at .92 / .59 | +3.2 at 1.63 / 1.16 |
| .5 | preset 2 | +4.5 at .49 / .40 | +5.7 at .24 / .18 | +9.4 at .14 / .09 | +12.3 at .07 / .04 | +8.0 at .19 / .13 |
| 0 | preset 2 | +2.2 at 1.84 / 1.50 | +2.5 at 1.14 / .85 | +6.3 at .61 / .39 | +8.6 at .30 / .18 | +4.9 at .78 / .55 |

`swisstopo__z14_8580_5737` at .8, 1.1 dB worse at quality 14 since 86f81016: the first 32x32 split misses by 9 bytes instead of gaining 3, and `SplitLoop::correction` then lowers all later split forecasts by 1.5 to 2 octaves, so nothing is split and no palette tried.
A softer start (prior of two trials that came true) cures it, but costs over all tiles about what it saves.

### The 29 frames of `kit/frames.lst` (never tuned on), 4:2:0
c1dbbaeb against the tip 2a78d244 (four commits, corrected weights included; time not measured on these frames), nine qualities: +.14 / -1.16 / -.37 / -.09 % at 1 / .8 / .5 / 0.
Frames over +1 %: STARCRAFT +1.5 and sintel_trailer +1.2 at setting 1, Crosswalk +1.3 at .8. With 19 qualities STARCRAFT is +1.3, nearly all of it from the corrected weights (ae66551b), and Crosswalk +.6, from c1dbbaeb.

Average size at equal PSNR against SVT-AV1, all 29 frames / the 22 without games and screen content:

| setting | preset 4 | preset 3 | preset 2 |
|---|---|---|---|
| .8 | +6.1 / +6.8 % | +9.3 / +9.6 | +11.1 / +11.2 |
| .5 | +.3 / +1.2 | +3.3 / +3.8 | +5.1 / +5.3 |
| 0 | -2.4 / -1.5 | +.5 / +1.1 | +2.2 / +2.5 |

The extremes are no film: MissionControlClip3 (screen) +18.5 %, CSGO (game) -14.0 % at .5 against preset 4.

### Memory (`memory.mjs`, WASM, a fresh module per encode)
Same as the tip in all 42 cases: 7.0 to 7.2 MB at 300x200, 20.9 to 27.6 MB at 1920x1080, 71.8 to 102.2 MB at 4096x2304, the largest size allowed. The most is lossless with alpha. All 84 files decode.

## The Rust port with filters after coding, December 2026
The port (avifenc, 4:2:0, qualities 24 to 52 dB in steps of 4) with its Wiener units of 256, self-guided filter and CDEF by block, against the same SVT files.
The planes are the same byte for byte in all 60 frames. The port aims at the samples before rounding, SVT at the rounded planes that are measured: that costs the port
up to 2.5 % on dark frames (.1 to 1 on most) and is not a loss in the picture. Time: 12 frames, 3 qualities, one core, interleaved, the best of 2, over preset 4.

Size: SVT at 19 qualities, CRF 5 to 62, the port at 11, 22 to 52 dB in steps of 3. An earlier version of this table had 8 points for SVT. On dark frames one step went from 31 to 174 KB
there, and the curve drawn through it flattered SVT: by .7 to .9 % on average at preset 4, by 7 % on the worst frame. Times are from before the last changes of the port.

| | size, 40 tuning frames | .05-.2 | .2-.6 | .6-2 | time as shipped | against SSE4.2 |
|---|---|---|---|---|---|---|
| SVT 4 | 0 | 0 | 0 | 0 | 1 | 1 |
| SVT 3 | -2.4 | -3.1 | -2.2 | -1.9 | 1.83 | 1.8 |
| SVT 2 | -3.6 | -4.9 | -3.4 | -2.7 | 3.22 | 3.2 |
| port .5 | +1.2 | +.3 | +1.3 | +1.8 | .60 | .44 |
| port 0 | -2.7 | -2.7 | -3.5 | -2.3 | 3.28 | 2.37 |

At equal PSNR the port at 0 is .4 % smaller than preset 3 and .8 % larger than preset 2; at .5 it is 3.6 and 4.8 % larger.

**Filters of the slow presets**, forced into preset 4 (29 frames up to 1080p; instructions of one SD frame, AVX2):

| | presets | size | instructions |
|---|---|---|---|
| deblocking level searched without early exit (1 for 2) | 3 to -1 | -.02 | +1.3 |
| Wiener taps refined (3 for 4) | 3 to -1 | -.03 | +.4 |
| CDEF: more strengths (3 for 5) | 3 to 1 | -.17 | +3 |
| CDEF: more still (2) | 0 | -.23 | +10 |
| CDEF: all strengths (1) | -1 | -.27 | +25 |
| self-guided filter, all sets | -1 | -.18 | +11 |
| all of preset 0 | 0 | -.28 | +12 |
| all of preset -1 | -1 | -.40 | +38 |

What presets 3 and 2 add to preset 4, by its source: blocks of 4 to 1 and of 4x4, both of which the port has; probabilities updated at every block of the search rather than less often;
more candidates coded in full (preset 2). The self-guided filter and the partitions into three come only with its research presets.

What is left, by expected gain per work (values from the ablations above, not new measurements unless said):
1. Dark scenes: most of what stood here came from the few points of SVT's curve. Against dense points at setting 0: Dancers +3.7 % (luma alone -.4), nocturne_23820 +1.3 (-9.9), BarScene +.2 (-2.7):
   what is left is colour.
2. Deblocking by block: not promising any more. With the new filters the best level for each picture saves .09 % on 30 tiles and .05 % on 40 film crops at setting .5.
3. Filter intra: worth .35 % to SVT for no measurable time; the port has the code switched off, since the flag cost the tiles what it saved.
4. Probabilities updated within a superblock: 1.0 % for 4 % of the time is what SVT gains over none at all; the port follows them from superblock to superblock, so expect a part.
5. Every transform type for the modes that rectangles try: -.42 % on film for 13 % more work at .5.
6. More chroma modes: -.35 % with all of them, work not measured.
7. More candidates in full: .64 % for 20 % of the time to SVT.

## What perfect filters would give

`filter_ceiling` takes a finished file and finds the best filters for it: deblocking levels, all 64 CDEF strengths for luma and chroma per
superblock with the best 1, 2, 4 or 8 of them, Wiener and guided restoration with the exact choice per unit. All are chosen with the
source at hand, and their bits count. It applies a file's own filters to the bit as the decoder does, but for one clip whose size is no multiple of 8.

17 frames of the tuning set at 1080p, kinds alike, size at equal PSNR 4:1:1 in % against the file as it is; ours at speed 0 at the PSNR of
SVT-AV1 preset 1 at CRF 45, 35 and 25:

| | ours 45 | 35 | 25 | SVT 45 | 35 | 25 |
|---|---|---|---|---|---|---|
| no filters | +8.5 | +7.6 | +5.6 | +8.5 | +7.0 | +4.9 |
| best restoration | -.21 | -.20 | -.18 | -.28 | -.33 | -.35 |
| and best CDEF | -.45 | -.53 | -.58 | -.38 | -.43 | -.44 |
| and best deblocking levels, about ten sets tried | -.58 | -.66 | -.81 | -.58 | -.71 | -.80 |

So the filters are not where SVT is ahead. Of our CDEF's part, the frame's best single setting has about .2 and a choice per superblock .02 to
.2 more. A table fitted without restoration looks .3 % better in the middle, but is no better once restoration follows.
