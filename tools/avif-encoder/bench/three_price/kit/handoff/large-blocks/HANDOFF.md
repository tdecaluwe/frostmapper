# 64x64 transform and blocks with a side of 64: hand-over

All in `tools/avif-encoder` (below `enc/`), three-price build only. The patches are against 9f02195e.

**State: built, on branch claude/avif-large-blocks, base 9bdfcf8e.** The section "Final version" is what is in the code. Everything from
"Goal" on is the older hand-over, against 9f02195e: its patch 1 is replaced by the code, its patch 2 is kept for the 4:1 shapes only.

## Final version

What is in, in 4:4:4, 4:2:2 and 4:2:0:
- the residual of 64x64 blocks that are kept whole anyway (`search_whole64()` in whole64.inc): nearly all of the gain at setting 1;
- halves of 64x64 blocks (64x32, 32x64) as a priced trial, the sixth kind of shape in `decide_rect()`: the gain from .8 down.

What is not in, and why:
- Quarters (64x16, 16x64): forced on, halves brought -1.7 % on smooth frames at .5, quarters nothing more.
- Buying a whole 64x64 block before its quarters (`whole64_pays()`, in until 9d25d6d): it saves on the same blocks as the halves. On 19 colour
  crops of clips that no fit has seen, with it / without it: -.46 / -.59 at .8, -.51 / -.57 at .7, -.45 / -.43 at .5, -.28 / -.26 at 0. While it
  was in, a whole block that lost still changed its quarters by +.27 % (they stopped early, and it taught the tile's other trials). If it ever
  comes back: it must not enter `tp_race`, nor teach.

### Forecast and charge

- The halves' forecast is a regression on the block's features (`halves64_forecast()`, the form of split_log2()), fitted by scripts/fit_halves64.py
  on every 64x64 node of 168 tiles and crops of 10 clips. A table by bits per pixel, as the other shapes have it, finds .5 of the 3.0 points there are (saving less price x
  work, summed over tiles and frames at three settings), the regression 2.7. Tiles hardly get an offer now, smooth frames nearly always.
- About 78 % of what the halves save on paper is left in the whole picture: later blocks predict from what they leave. rect_keep (.65) covers it.
- Work of each step from its own modelled time (whole64.inc: `rect_work()`, `recount()`). New steps against the rest of the encoder, ns per unit on 10
  colour crops: 10.25 / 10.09 / 9.99 against 10.47 / 10.24 / 10.17 at .8 / .5 / .2.
- Buffers of the rectangles had grown fourfold with 64x32 and every small rectangle copied them whole. Copies now have the size of the block, which makes the
  small shapes 3.5 to 6 % faster than in the base in modelled time; their `rect_extra` falls by as much (13 5 5 8 9 -> 11 3 4 6 7). Real WASM time does not confirm it, see below.
- Time per counted unit against the base at .8 / .5 / .2 / 0: 10 tiles +.29 / +.07 / -.05 / +.09 %; 3 colour crops +.49 / -1.00 / -.74 / -.74; 10 crops -.91 / -.88 /
  -1.09. What is left on frames is not the new steps but the small shapes, which gained more there than on tiles.
- `trial_share` was not refitted. fit_trial_work.py proposes 5 to 10 % more for the base as well, so that is not of this branch.

### Results, 9bdfcf8e against the branch, equal PSNR, %

| | 1 | .8 | .7 | .5 | .25 | 0 |
|---|---|---|---|---|---|---|
| 14 grey frames, full size | -5.65 | -2.80 | -3.12 | -2.89 | -2.84 | -2.84 |
| 10 colour crops of the fit, 1152x704 | -4.52 | -1.88 | -1.73 | -1.42 | -1.38 | -1.17 |
| 19 colour crops, clips no fit has seen | -.35 | -.69 | -.59 | -.52 | -.33 | -.26 |
| maps | -.01 | .00 | .00 | -.02 | -.03 | -.03 |
| Kodak | +.02 | -.04 | -.05 | -.20 | -.10 | -.09 |
| Mapterhorn | +.12 | .00 | +.02 | +.03 | +.01 | -.02 |
| worst other layer | +.06 | +.03 | +.03 | +.04 | -.01 | .00 |

Counted work, 364 tiles; per layer and per clip in results/*_9bdfcf8e.txt. At 0, and at 1 on frames where the residual saves work, the point lies
beyond the base's curve.

Equal modelled time, a subset (10 of the 19 unseen crops and 13 tiles; settings .25 and 0 were not run; results/modelled_time_9bdfcf8e.txt), with equal work on the same
pictures behind it:

| | 1 | .8 | .7 | .5 |
|---|---|---|---|---|
| 10 colour crops | -.93 (-1.01) | -1.17 (-1.22) | -1.16 (-1.19) | -.98 (-.98) |
| 13 tiles | -.02 (-.06) | +.04 (.00) | -.03 (-.04) | -.07 (-.06) |

- Time per counted unit on them: crops +.68 / +.33 / +.19 / -.46 %, tiles +.34 / +.48 / +.29 / -.11 %. So the tables at equal work are good to about .1 % in size.
- Worst single pictures at equal time: crop fr24 +.45 at .8, kodim23 +.43 at .7.
- Cosmos as a colour crop seemed to lose .7 to 1.6 % from .8 to .5. That was the scoring: size/PSNR curves were compared with the base's fastest setting over the range each
  pair shares. Here the candidate starts at 37.2 dB and the base at 36.5, where that setting is very poor, so the base got credit for a range the candidate lacks. Over one range for
  all curves (scripts/equal_work_common.py) it is -3.4 / -3.5 / -3.6 / -3.9 / -3.9 % from .8 to 0. The means of that scoring: 14 grey frames -5.33 / -2.69 / -3.04 /
  -2.83 / -2.75 / -2.77, 10 colour crops of the fit -4.15 / -2.25 / -2.10 / -1.81 / -1.67 / -1.49, 19 unseen ones -.26 / -.63 / -.52 / -.43 / -.29 / -.22.

### Checks

- libaom gives exactly the encoder's reconstruction: 18126 encodes, 0 failures. Sizes 1x1 to 1x5000 and 4096x65, all three samplings, alpha,
  grey, noise, smooth crops, plain and SIMD code, and builds with the halves of every block forced.
- bench/test_correctness.py on 365 files (the 364 tiles and an empty one) at three settings: passes; its Chromium part on 101 files, 40 of them pieces of colour
  frames: the same pixels as avifdec.
- Ordinary WASM byte-identical. 28 lossless files (14 tiles, 2 settings) identical. test_speed_curve.mjs passes.
- WASM memory at 4096x2160 69533696 -> 69664768 bytes. Deepest stack 184324 -> 183348.
- Not run: Firefox and Safari, memory_check.cpp, sanitizers, test_cfl.sh, the size gain in 4:2:2 and 4:2:0 (only that they decode).

### Size, gzip

| | base | with large blocks |
|---|---|---|
| single module | 143068 | 149868 (+6800) |
| first part | 135142 | 136053 (+911) |
| later part | 9800 | 15547 (+5747) |

**The first part grows by about .3 to .7 KB; gzip cannot say it closer.** Raw it is 392 bytes. After gzip the result depends on where the program ends its blocks: the same files
differ by up to 1 KB between `gzip -9` and zlib. So neither the +911 above nor any other single number is the cost. First part, bytes, with the split tool of
claude/avif-loading-in-parts, whose list of entries leaves the chroma modes in the first part:

| | raw | gzip -9 | zlib | brotli 11 |
|---|---|---|---|---|
| base | 302395 | 136987 | 137249 | 118022 |
| with large blocks | 302803 (+408) | 138426 (+1439) | 138086 (+837) | 118354 (+332) |
| base, functions ordered | 302421 | 135327 | 135906 | 117230 |
| with large blocks, functions ordered | 302991 (+570) | 137600 (+2273) | 136574 (+668) | 117795 (+565) |

Later part, brotli: 6906 -> 12000 (ordered).

- What stays first is the writer for several chroma transforms (184 bytes compressed), the wider scan and coefficient code (about 200) and the two calls into the later part. All of the
  search, the transforms and the coefficient tables are in the later part. The writer could follow, for 200 bytes at most, but then the first part could no longer write every block by
  itself. Not worth it.
- **Ordered functions make every first part smaller, with or without this branch**: by .6 to 1.7 KB in the table, about .5 % with brotli. gzip looks back 32 KB, and the linker leaves relatives apart (v_idct32 was 200 KB from v_idct16:
  +370 bytes for the same code). split-order.patch adds this to split_wasm.py of claude/avif-loading-in-parts; 5 seconds, no change to the encoder. That branch's
  bench/test_parts.sh passes with it, on its encoder and on this one; 380 more encodes of tiles and crops give the same files at the same speed.
- The patch also mends a race in bench/test_parts_browser.cjs: it loaded the later part when a counter of two workers was exactly 3, and ran for ever when it jumped past.

Entries for split_wasm.py: decide_rect, open_node, reset_rect_trials, chroma_modes, cfl_slopes, and for this branch search_whole64, rect_forward64,
rect_inverse64. The last two because the first part's rectangle coder also serves subsampled chroma and names them. The loader's `shapes_for_sale` test
belongs at `divisible` and at the call of `search_whole64()`.

### Real WASM time, 4d2a9043 (without) against 66854839 (with large blocks)

16 tiles, q 20 and 60, kit/time_layouts.py, only runs whose control stayed within .4 %. Change in time by the large blocks, mean of the tiles:

| | 1 | .8 | .5 |
|---|---|---|---|
| quiet runs | 4 | 1 | 1 |
| all tiles | +.45 (.38 to .50) | +3.5 | +5.6 |
| tiles whose file kept its size | +.13 | +.6 | +2.1 |

- **The charge of the 64-wide work is right.** Same code at .5, that work switched on or off: time +3.43 %, counted work +3.48 % (sums). It is search that was bought, on few tiles.
- **The surcharge of the small rectangles is too low in WASM.** With the 64-wide work off, against 4d2a9043: time +.2 %, counted work -.7 %. rect_extra went from 13 5 5 8 9 to 11 3 4 6 7 because modelled time showed the small
  shapes 3.5 to 6 % faster after their copies became smaller; real time does not show it. That is the .9 % the counter misses at .5. Refit it on WASM time.
- Per tile, with the counted units: results/wasm_time_per_tile_66854839.txt. The units are of the native build; in 6 of the 96 encodes its file has another size than the WASM one.
- Buffers and copies are not the cause. Two byte-identical changes brought nothing (four quiet runs at 1, one at .8, one at .5): buffers of rect_code() and rect_forward() as large as the block +.05 / +.03 / -.03 %, together with
  `NodeState` kept per part, only what the part overwrites, -.02 / -.08 / -.04 %. Not merged.

Two ways to be wrong, both of which happened here: on this shared machine the same code differs by up to 2 % from itself in a disturbed run, which looks like an effect of the memory layout; and V8 shares the machine code of
byte-identical modules, so a base that is loaded twice looks .5 % faster than everything else. The script has a control for the first and names every module differently against the second.

### Two single tiles that looked bad

- nve-steep z15_17140_9210, +2.4 % at .5 on 93945e37: scoring. At equal settings the files are no larger and take up to half the work. At q80 the base's PSNR
  jumps between 51.4, 54.6 and 53.1 dB at nearly the same bytes, so the curve at equal work compares different steps.
- ign-slopes z16_34018_23335, +.8 % at 1 (+1.4 in time): a file of 1.1 KB, 99 % transparent. The residual corrects the fill colour in
  superblocks without a visible pixel: 8 bytes. Over the 124 tiles with transparency it is +.014 % of the bytes at 1, against +.009 % for the opaque ones.
  Not fixed: it would need to know in the search which superblocks are hidden.

## Goal

On dark, smooth film frames SVT-AV1 was 12 to 19 % smaller at equal luma PSNR. The encoder had 64x64 blocks but only
predicted them, without a residual. The task: real 64-point transforms, then 64x32, 32x64, 64x16 and 16x64 blocks, bought like
every other candidate.

Decided by the user or the coordinator:
- Only the priced trial decides; no separate rule for small ranges (it brought nothing on top).
- The four-32x32-transforms variant of a 64x64 block is dropped.
- All of this belongs to the slow-end part that loads later: behind one call, in its own file. It must never harm settings 1 to .7.

## Rules

- A candidate has an expected saving and a true charge, and the price decides, per block, from what is already computed. No
  image-wide probe, no decision by content class, no gate by setting, no fallback. Do not change prices to hide a problem.
- Compare at equal modelled time (`bq.py run --ir`) or equal work, at equal PSNR, never at equal settings.
- Maps and Kodak must stay level, per layer.
- Every file must decode, with a real decoder, to exactly the encoder's reconstruction.
- The build without TINY_THREE_PRICE stays byte-identical. Freestanding: no C or C++ standard library.
- Never commit or publish the film and game clips, crops of them or encoded copies. Clip names are fine; a script of the kit
  downloads them for research.

## State

| | patch 1: 64x64 transform | patch 2: large shapes, FORCED |
|---|---|---|
| file | 1-transform-64x64.patch | 2-large-shapes-forced.patch, on top of 1 |
| what | luma as one 64-point transform (32x32 corner coded), chroma as four 32x32, a priced trial | 64x32, 32x64, 64x16, 16x64 with their transforms, tried on every 64x64 node; switch in the environment |
| gain | about 5 to 6 % on smooth clips, .3 to .6 % on others, 0 on maps and Kodak | NOT MEASURED |
| gzip on 9f02195e | 137343 -> 141367 (+4024) | 142543 (+1176) with the switch compiled out |
| decoding | exact, see below | exact, see below |
| ready | works; still inside eval_leaf(), not yet a separate later part | experiment for the estimate only, not mergeable |

After applying a patch run `enc/tiny/build_av1.sh`: the generated `av1.c` is left out.

## How patch 1 works

- `tx64.inc`: forward transform (fdct64), exact inverse (v_idct64, butterflies of the specification 7.13.2.3), `code_plane64` (luma),
  `code_chroma64` (4:4:4 chroma: the format has no 64-point chroma transform, so four 32x32 per plane).
- `eval_leaf()`: after the mode loop the residual of the winning prediction is coded, unless its energy is below the smallest coefficient.
  This has no price of its own: it happens whenever a 64x64 block is tried whole.
- `whole64_pays()` in body5.inc is the priced trial: is a 64x64 block tried whole before its quarters? Expected saving = modelled bytes of the
  block x a yield by luma range in quantiser steps (8 classes of half an octave). Charge: 400 units per 8x8 block. The quarters
  are always searched as well after such a trial (`tried64`): the split-stop model stopped too readily after one and lost 1 to
  1.5 % on clips at q60 and above.
- The table is fixed, not corrected by the tile's own trials: wins are too rare for that.
- `default_cdfs.txt` had zeros for the coefficient contexts of transform size 4; the true defaults are added. pack_cdfs.py now writes
  two tables, so the ordinary build keeps its old one.
- Also in the patch: two zero tests for 32x32 blocks compared with 2 steps where .5 is right. No measurable effect.

## Results

Base commits differ, and dc0945f5 later changed what a speed setting means. **Nothing was measured on 9f02195e except size and
decoding.** Read the numbers as an estimate.

Seven smooth clips (nocturne, Skater227, cosmos, meridian, sintel, Crosswalk, sunflower; grey, full size), mean size change at equal
work. They were chosen because they are smooth.

| base | 1 | .8 | .5 | .25 | 0 |
|---|---|---|---|---|---|
| b253d4eb + flat-offset fix, rule only | -4.9 | -4.9 | -4.6 | -4.5 | -4.1 |
| same, rule + trial | -4.7 | -5.0 | -5.0 | -4.9 | -4.9 |
| same, trial only (chosen) | -4.8 | -5.0 | -4.9 | -4.9 | -5.0 |
| 3ea3f246, trial only | -5.2 | -5.7 | -5.6 | -5.8 | -5.8 |

- By clip on 3ea3f246 at .5: nocturne -10.8, cosmos -8.6, sintel -5.3, Skater227 -5.2, Crosswalk -4.3, meridian -3.4, sunflower -1.6.
- Work at the same setting falls to .77 at .5 and .89 at 0: a good whole block stops the search inside it.
- Seven other clips, trial only, first base: -.6 / -.3 / -.5 at 1 / .5 / 0. The other 15 clips were not run.
- The first estimate, -13 % on the smooth clips, was mostly a separate bug: blocks with a flat offset counted as accurate. Its fix
  (0cd632de, merged) alone gives -6.4 / -8.4 / -8.5 % at 1 / .8 / .5.

78 tiles (12 map layers, 6 Mapterhorn crops, Kodak), trial only, b253d4eb + flat-offset fix, equal work:

| | 1 | .8 | .5 | .25 | 0 |
|---|---|---|---|---|---|
| maps | -.03 | .00 | +.11 | +.02 | +.01 |
| kartverket | -.03 | +.22 | +.25 | -.02 | +.11 |
| Kodak | .00 | +.02 | +.06 | +.02 | -.06 |
| bas | -.32 | -.01 | -.03 | -.16 | -.20 |
| ngi | +.01 | +.05 | +.56 | +.79 | +.65 |
| nve-steep | +.19 | +.25 | -.07 | +.01 | +.01 |
| Mapterhorn | -.10 | +.01 | +.35 | +.25 | +.21 |

- **Maps gain nothing.** Per tile the changes go both ways with a median of 0; the ngi and Mapterhorn losses come mostly from a few
  tiles. That reading rests on 78 tiles, so check ngi, kartverket and nve-steep on the full set, above all at 1 to .7.
- The trial costs 1 % more work on maps at .5 and 5 % at 0 (Kodak 7 %), for no gain there.
- libaom at cpu-used 4 loses .12 % on 78 grey tiles without 64-point transforms (bas 1.7 %), and 2.5 % on 17 clip crops. So a gain of 0 on maps is
  what to expect.
- The four-32x32 variant: +.3 % on maps and +.9 % on Kodak on top of the 64-point one, and no gain on clips.

Size: with the search stubbed out, +895 bytes gzip remain (writer, contexts, cost table; 567 bytes of that before compression are the
default CDFs), measured on 3ea3f246 where the whole patch cost 4004. So about 3.1 KB can load later. Memory: +64 KB at every size tried, up to
4096x2304 (on 3ea3f246).

## Decoder checks (libaom, exact reconstruction, colour and grey, alpha, noise, flat, palettes)

- Patch 1 as in this folder: 592 encodes, 0 failures. 416 of them with every 64x64 block tried whole. Sizes 1x65 to 1024x70, and two clip crops.
- The same code on 3ea3f246: 2176 encodes, 0 failures.
- Patch 2 as in this folder, shapes forced: 304 encodes, 0 failures, of which 128 on four clip crops. On crops like these thousands of the
  shapes were chosen; on the synthetic pictures of size_check almost none, so always include smooth crops.
- Address and undefined-behaviour sanitizer: nothing new from either patch. 9f02195e itself has one: `RectBlock::cut()` shifts by -1 for depth 0
  (harmless, the result is not used).
- NOT run: the full default sweep of bench/test_sizes.sh, sizes such as 1x5000 or 4096x65, thousands of encodes on 9f02195e.

## Not measured

- **Everything about the gain and work of the large shapes.** The runs were queued and never got a turn.
- Both patches at equal modelled time (`--ir`): no such run was ever made. The charge of 400 units is the logged work of whole trials
  (maps 487, clips 278), not fitted to time.
- Patch 1 on the new controller (dc0945f5 and later), on the full tile set, on full 512x512 Mapterhorn tiles, on colour clips
  (all clip runs were grey), on the 15 remaining clips.
- WASM memory and stack with patch 2. It raises RECT_AREA from 512 to 2048, and several buffers of that size are on the stack.

## Pitfalls

- 4:4:4 chroma transforms end at 32: a 64x32 block has two 32x32 per plane, 64x16 two 32x16. Their skip context starts at 10, not 7.
  Chroma from luma is not allowed with a side of 64 and the chroma mode then uses the CDF without it.
- 64x32 is coded like 32x32, but its base context offsets follow the real shape (as 2:1), and the transform context too. 64x64 uses those
  of 32x32. Range contexts of size 4 use size 3.
- `tx_scan()` has a fixed store. The first version was too small by one scan, overwrote memory, and showed only on larger pictures.
- Dequantiser shift and the shift after the rows: 64x64 2 and 2, 64x32 2 and 1, 64x16 1 and 2.
- The high frequencies that are not coded are an error too: rect_code() adds them from the energy.
- `r_model` is in 2^-32 bytes. Read as 2^-16 it made the first trials look 65536 times better and taught the tile nonsense.
- g++ is stricter about vector types than clang. The module is built with clang, but bench/test_sizes.sh uses g++ by default.
- Equal PSNR needs a curve per clip: scripts/equal_work.py. The scorer of bq.py takes 256x256 tiles only.
- After q was replaced by a target in dB, the benches still take q through bench/quality_scale.

## Next steps, in order

1. Estimate the large shapes with patch 2: environment R64 = 0 off, 1 halves, 2 quarters, 3 both, on the seven smooth clips, seven others and
   about 13 map and Kodak tiles. Reference R64=0 at .8, .5 and .35; candidates at .5 (commands below). Report gain, work and KB before anything
   else. libaom loses 16 to 34 % on nocturne, Skater227, cosmos and sintel without rectangles, but that is all rectangles, not the large ones.
2. Repeat patch 1 on the current commit: smooth clips at 1, .7, .5 and 0, then all tiles at the same settings, then `--ir` on 28 tiles. Refit the
   charge to modelled time. If a layer loses at 1 to .7, the forecast is wrong; look at ngi, kartverket and nve-steep first.
3. Put it behind one call in its own file for the later part, following the progressive-loading hand-over. Now three functions are called from
   shared code: whole64_pays, code_plane64 and code_chroma64. Until the part is loaded, 64x64 blocks stay predicted only, as today. The first part needs the writer,
   the contexts and the CDFs. The transforms can be shared with the large shapes.
4. If the estimate is good: give the large shapes their own kinds in rect_trials with fitted yields and charges (they borrow the 32x32 rows now),
   palettes, and a check of the WASM stack. They plug into decide_rect(), open_node(), reset_rect_trials() and approach().
5. Full decoder sweep, memory, ordinary build, gzip.

## Files

- `log-whole-blocks.patch` (on top of patch 1): tries every 64x64 and 32x32 block whole, searches the split fully too, and prints one line per block to stderr.
  `scripts/fit_yield.py` makes the table of whole64_pays() from it. From the old logs it gives 28 35 35 35 35 38 48 54; the patch has 29 35 35 35 35 39 49 54
  from the same logs with small ranges left out.
- `split-order.patch`: order of the functions, against claude/avif-loading-in-parts.
- `scripts/fit_halves64.py`: the forecast of the halves in the final version.
- `scripts/frames.py`, `scripts/equal_work.py`: clips. `scripts/tiles_equal_work.py`: tiles, on rows of bq.py.
- `results/`: the tables behind the numbers above.

Native bench: `enc/bench/three_price/build.sh enc/tiny/src OUT -DTINY_THREE_PRICE`. Work counts and files come from it; modelled time needs bq.py with `--ir`.

    for v in 0 1 2 3; do python3 scripts/frames.py BENCH nocturne.txt 25,40,55,70 0.5 runs/r${v}_0.5.nocturne R64=$v; done
    python3 scripts/frames.py BENCH nocturne.txt 25,40,55,70 0.8 runs/r0_0.8.nocturne R64=0      # and 0.35
    python3 scripts/equal_work.py runs r0 r1,r2,r3 0.8,0.5,0.35 nocturne,cosmos

To force every 64x64 trial for decoder checks, remove `&& whole64_pays(x, y)` in body5.inc.
