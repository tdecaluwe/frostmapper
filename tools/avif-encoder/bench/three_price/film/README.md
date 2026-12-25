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

## What SVT-AV1's tools bring it, and what they would bring us
SVT with one tool switched at a time (three source changes read switches; without any its files equal the unmodified ones). 12 tuning frames, size at equal PSNR / CPU time against the
same preset, %. Time: 6 frames, 2 qualities, SSE4.2, each run against the unswitched runs just before and after it, median; good to about 3 to 6 %.

| | preset 4 | 3 | 2 |
|---|---|---|---|
| filter intra off | +.31 / +1 | +.40 / -0 | +.38 / -2 |
| filter intra, all five kinds | -.13 / +5 | -.07 / -2 | -.18 / +0 |
| smaller transforms inside a block off | +1.45 / -17 | +2.13 / -38 | +2.23 / -49 |
| smaller transforms, one depth only |  | +.39 / -19 | +.49 / -25 |
| rectangles off |  | +1.16 / -22 | +1.50 / -34 |
| 4:1 rectangles off |  | +.08 / -4 | +.06 / -1 |
| A/B partitions on |  | -.04 / -1 | -.05 / +1 |
| rectangles down to 16 on | -.51 / +19 |  |  |
| intra edge filter on | -.18 / +4 | -.15 / +1 | -.20 / +1 |
| DCT only | +2.57 / -15 | +3.38 / -32 | +3.69 / -40 |
| all transform types tried | -.07 / +11 | -.15 / +26 | -.10 / +23 |
| chroma from luma off | +2.78 / -8 | +2.85 / -4 | +2.76 / -7 |
| chroma from luma, finer search | -.33 / +8 |  | -.23 / +6 |
| largest block 32 | +.13 / +2 | +.38 / +2 | +.35 / +1 |
| superblocks of 128 | -.13 / -0 | -.03 / +0 | -.09 / -3 |
| 4x4 off |  | +.05 / -2 | -.01 / -3 |
| 4x4 on | -.04 / -1 |  |  |
| CDEF off | +1.26 / -3 | +1.17 / -1 | +1.06 / -4 |
| Wiener filter off | +1.06 / -3 | +1.18 / -2 | +1.18 / +1 |
| self-guided filter on | -.11 / +32 |  | -.05 / +5 |
| coefficient refinement off | +4.56 / -12 | +4.05 / -9 | +3.99 / -15 |
| palettes on | -.03 / +49 |  | +.01 / +22 |
| smaller transforms, two depths | -1.02 / +32 |  |  |
| angled modes off | +3.69 / -34 |  | +3.87 / -25 |
| smaller transforms of rectangles, full search off |  | +.31 / -10 | +.54 / -16 |

So its slower presets gain by the depth of the search for transform sizes and types and for rectangles, not by tools we lack. The most that the ones we lack or use less could bring in our
encoder, bought everywhere at setting .25 on these frames, against a control that does the same work without the tool (moving the setting buys .023 % per 1 % work):

| | size, % | work, % | |
|---|---|---|---|
| A/B partitions | -.70 | +91 | no |
| filter intra, all kinds, 8x8 to 32x32 | -.10 per size | +7 per size | no |
| transforms of 16x16 cut to 4x4 | -.03 | +3 | no |
| transforms of 32x32 cut to 16x16 and 8x8 | -.10 | +2.7 | small, not built |
| Wiener filter forced everywhere | -.04 | 0 | nothing is lost there |
| 64x64 whole after its split | gains in the trials, none in the files | +3 | no |

Three things did pay. Size at equal PSNR, %, and counted work, %:

| | film, .5 | film, .25 | film, 0 | 20 held frames, .5 | 364 tiles, 1/.8/.5/0 |
|---|---|---|---|---|---|
| 16x16 and 32x32 whole after their parts, and four CDEF settings a superblock | -.61, +.7 | -.50, +.2 | -.42, +.4 | -.57, -.1 | -.08/-.09/-.13/-.11, -.5/+.5/+.9/+1.3 |
| the same on top of the harder rectangle search | -.52, +.2 | -.38, -.2 | -.35, -.1 | | |
| deblocking stronger at coarse steps, weaker at fine ones | -.18, 0 | | | -.21, 0 | -.07/-.09/-.08/not run, 0 |

The first two rows are over 12 frames, on which the CDEF sets and the trial's tables were also fitted. Modelled time of the first row on 30 tiles: -.6/+.3/-.3 % at 1/.8/.5; at 0 it was not measured, and
real WebAssembly time there had no valid run (it read +2.3 % with the control at +.5 %).
