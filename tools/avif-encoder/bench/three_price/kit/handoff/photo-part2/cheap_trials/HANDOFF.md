# Cheaper palette trials that lose, and the price controller

Base for everything here: commit 9f02195e ("all 2:1 shapes and the 1:4 shapes"). Work in `tools/avif-encoder`.
`tiny/src/av1.c` is generated from the `.inc` files by `sh tiny/build_av1.sh`; only its tail from `// === public API` is edited in
place. "Three-price" is the encoder under `-DTINY_THREE_PRICE`; the ordinary build must not change at all.

## Goal

The encoder decides once per image that it is a "photo" and then restricts palettes. Without that mark, two flat
game and screen frames get 25 and 43 % smaller at setting 1 at equal work, but aerial photos lose: about .85 % on swisstopo and .3 % on ch-winter
at equal modelled time (measured on the commit before the base; a softer start on marked images keeps 24 and 39 %).
Palette trials there cost more than they are charged for and rarely win. The mark should go; two things make that affordable:

1. a trial that cannot win ends early and is charged only what it did (this document);
2. a better start for the expected yield per block, from block features (separate work: `LeafOffer`, `reset_leaf_trials`,
   `three_price_trials.inc`, the class arguments of the two palette offers in `body4.inc`). No result of it is included here.

State: only the log below was made and replayed. **No exit has been implemented, and nothing was measured in time or on files.**

## What the log says

Tree: 9f02195e + `photo_mark_off.patch`. 34 tiles and 6 greyscale 1088x1080 frames, q40/60/80, settings 1 and .75 (speed and effort
together), only trials the encoder really bought. The last tile's two q80 encodes are missing. Work is in the model's units with the
refitted palette weights, not in measured instructions. The log also prices the colours of sizes the encoder rejects, which adds a
little work to its own numbers.

A trial has four phases: prep (`pal_prep`: count colours), search (`best_palette`: sizes, map fill, map price), then the tail:
finish (`smooth_palette_map`, `recentre_palette`) and code (mode bits, transform, coefficients).

| group | trials that win | bytes saved per 1000 units | losers' work: prep / search / tail, % of all palette work of the group and plane |
|---|---|---|---|
| flat frames, luma | 45 % | 109 | 2 / 12 / 8 |
| photo frames, luma | .8 % | 32 | 8 / 35 / 31 |
| aerial photos and Kodak, luma | 12.6 % | 2.5 | 2 / 23 / 45 |
| the same, chroma | 1.1 % | .2 | 3 / 69 / 20 |
| maps, luma | 52 % | 517 | 1 / 8 / 12 |
| maps, chroma | 35 % | 731 | 1 / 32 / 14 |

For scale: the price of work is 2^(e/16) bytes per unit. Effort's price asks for 3.9 bytes per 1000 units at setting 1 (e = -128) and .36 at
.75 (e = -183); left-over budget can lower it. Against these, photo luma as a whole does not pay at 1 but does at .75; photo chroma pays at neither.
The table mixes both settings, so split the log by setting before drawing a line.

**The ranked cost tells most of it before the tail.** `best_palette` ranks by squared error + map bits + colour bits. Divided by
`limit` (the block's cost so far), the tail's yield in bytes per 1000 units of tail falls steadily:

| ranked / limit | under .7 | .7-1 | 1-1.2 | 1.2-1.5 | 1.5-2 | over 2 |
|---|---|---|---|---|---|---|
| flat frames | 412 | 8.5 | .78 | .23 | .09 | .04 |
| photo frames | 503 | 12 | 2.5 | .09 | .01 | 0 |
| aerial photos and Kodak, luma | 39 | 13 | 4.5 | 1.7 | .95 | .18 |
| aerial photos and Kodak, chroma | .88 | 4.5 | .04 | 0 | 0 | 0 |
| maps, luma | 2608 | 12 | 2.5 | 2.4 | 2.0 | .28 |
| maps, chroma | 3337 | 4.0 | 1.3 | .93 | 2.9 | 1.1 |

Replaying a fixed cut (no tail above ratio r) gives palette work saved / palette gain lost, per group and plane:

| r | flat frames | photo frames | photos, luma | photos, chroma | maps, luma | maps, chroma |
|---|---|---|---|---|---|---|
| 1.2 | 4.3 / .01 % | 29 / .03 % | 43 / 17.8 % | 10.9 / 0 % | 6.6 / .02 % | 2.6 / .01 % |
| 1.5 | 2.4 / 0 % | 21 / 0 % | 26 / 6.4 % | 5.8 / 0 % | 3.3 / .01 % | 1.5 / 0 % |
| 2.0 | 1.4 / 0 % | 12 / 0 % | 12 / .9 % | 1.4 / 0 % | 1.7 / 0 % | .9 / 0 % |

This is a replay with the encoder's own decisions held fixed; saved work would be spent elsewhere, and files would differ.
A winner can rank above the limit because the residual repairs error that the ranking counts in full.

## Ideas, most promising first

1. **Buy the tail as its own priced trial.** After `best_palette` has ranked (before `smooth_palette_map`), make an offer whose class
   is the ratio ranked / limit, as `size_offer` does inside `best_palette`. No fixed cut: going by the yields above, at
   setting 1 photo tails above about 1.2 would be dropped (they are 43 % of photo luma palette work, both settings together), at slow settings
   most would stay, and flat frames keep theirs because the ratio is low. Split `best_palette` in two, or pass the offer in; the luma caller is in `body4.inc` at "luma palette candidates",
   chroma at "chroma palette candidates". Every ending must call `learn` for what it did, so the outer trial is charged less too.
2. **Stop pricing a map once it is too dear.** Exact. `best_palette` drops a palette when its map bits reach `best` or `limit`, and
   costs only add up, so `pal_map_code` can return as soon as the running sum passes that bound (check per row). Trials that never find a
   palette under the limit are 26 % of the palette work on photo frames, 25 % of the chroma and 2 % of the luma palette work on photos.
   How much of that is the map price itself was not separated. It needs the bound as an argument;
   leave the path with a range coder and the 64x64 path alone, whose cached price must stay complete. Charge per row done.
3. **A lower bound before any map is filled.** For luma, `PaletteSizes` knows the squared error of each size without pixels. What is missing
   is a cheap lower bound on map bits, for example from the share of pixels equal to their left or upper neighbour, counted in
   `pal_collect`. Not tried. Matters most for photo chroma, where search is 69 % of the work.
4. **Cheaper prep.** On photo frames 69 % of luma offers, on photos 31 % of luma and 67 % of chroma offers end in prep, usually with more than
   128 colours. But prep is only 2 to 8 % of the work. A 16-sample test, `concentrated_palette_sample`, is still in `pal.inc`; it was tied to the photo mark.
5. **Reuse colour counts between block sizes.** Not tried; bounded by prep and `PaletteSizes::prepare`, so small.

Does not pay: skipping a size when its squared error plus the previous size's map price already reaches the best. It saves .1 to 1.6 % of
palette work and is not exact (up to .4 % of sizes skipped wrongly).

## Traps

- **Judge at equal modelled time (`bq.py run --ir`), not by work.** With the old weights palettes were undercharged about 1.6 times, and
  that hid the swisstopo loss. `photo_mark_off.patch` has refitted weights in `three_price_work.inc`. `pal_map_px` and `palette_rank_px` are 0
  there: pricing a map is folded into `pal_fill_px`. After exit 2 a fill no longer implies a full map price: refit with
  `bench/three_price/fit_work.py`, or give the map its own weight.
- Any change in what a trial costs changes the priors in `three_price_trials.inc` (`fit_trials.py`, a `-DTP_TRIAL_LOG` build), so fit those last.
- Where instructions go on photo tiles, q60, setting .75, share of the palette total: map fill 27 %, `PaletteSizes::merge` 17 %, `best_palette`
  12 %, map price 12 %, `PaletteSizes::build` 8 %. On maps the map price is first, about 30 %.
- `best_palette` is also called from `rect.inc` (2:1 and 1:4 shapes). Lossless and alpha use `pal_prep` too: guard with `E.lossless` and `E.aux`.
- Slow-end palette refinement elsewhere may touch the same functions. Do not depend on it.
- `photo_mark_off.patch` is more than removing the mark: it also moves two palette charges out of the split forecast (`tp_palette_work`),
  changes one flat-block threshold in `coarse_ok` (`body5.inc`) and refits the weights. Compare the newest base with these parts first; some may
  already be merged in another form.

## Rules for a change

- No image-wide probe, nothing decided per image from its content; decisions per block or superblock. No fallback encodes.
- Do not change option prices to hide a problem; a calibrated price may change when it is wrong.
- Compare at equal time or work, never only at equal settings. Fast settings must not suffer. Small isolated losses are fine for larger
  general gains; helping 5 tiles at .1 % for everyone is not.
- No C or C++ library calls in the encoder (freestanding WASM). Do not rely on `-ffp-contract=off`.
- Gates: equal modelled ms per layer; flat frames; all tiles by work (A and B below); lossless exact and identical; ordinary build
  byte-identical (compare the plain WASM hash with the base); size of the gzipped WASM stated.

# Controller

- **One price per image.** Work costs `price_q32(e)` = 2^(e/16) bytes per unit. Effort is that price. Speed is a budget: `Controller::solve`
  bisects for the price whose predicted work meets it, between `dearest` and `cheapest`. With both, effort's price is the dearest one
  allowed, and budget that is left over lowers it (at most by five octaves). Work left over in one block is not made up for later. The price is
  set before the first block and is not solved again. What still learns inside an image: trial yields, the split loop's correction and the
  parent-cost scale. The older controller solved again per superblock and scaled the model by observed bytes and work; removing that made most
  cases level or better at equal work.
- **Tables:** `three_price_settings.inc`, generated by `bench/three_price/settings_curve.py`. Do not edit by hand. To make them again: build the
  driver with `-DTP_SETTING_SWEEP` (a setting is then the raw table value), sweep with `TP_EFFORT=1`, run the script on that alone, build again,
  sweep the speed without it, run the script on both. Needed after any change that moves the work of a setting much, such as new candidates.
- **Fixed choices in that script:** effort starts at -128, the smallest budget is 37, a full scale spans 30 times the work (really about 9
  times, because the search runs out). -128 costs a little size at 1 for much less work.
- **End of the scale:** `price_end` (-110) is the dearest price speed may use: the point where 1 % less work costs .25 % size. Past about -100
  single tiles blow up (worst tile 12 % larger instead of 3-4 %).
- **Settings mean different work at different quality.** At q5-20 the model predicts 2 to 6 times too many bytes, so a setting does less work
  there. Correcting only the bytes moved the settings along the curve and cost up to .5 % at q20.

## Shelved: `shelved_fine_quality_rates.patch`

Above about 43 dB the calibrated rates are too low. Real over predicted bytes: 1.01 at q85, 1.09 at q90, 1.25 at q95, 1.57 at q99, nearly the
same at settings 1 and .7. With one price per image nothing corrects this, so the search stops too early. The patch multiplies all predicted
rates by one ramp over dB, 1 at 42.7 to 1.6 at 53.2. Made on dc0945f5; it also applies to 9f02195e, where it was not measured.

Against the controller before dc0945f5, mean over map layers, 364 tiles, A at settings 1 / .9 / .8 / .7: q95 from +.23 +.13 +.03 +.07 to
+.02 -.01 +.03 +.08; q99 from +.36 +.17 +.07 +.11 to -.22 -.19 +.00 +.04. Nothing changes below 42.7 dB. +175 B gzipped.

**Why it is shelved:** ign-ortho pays (q95 at .8: +.22 to +1.10; q99 at .8: -.30 to +.67). The error is not one factor: real over predicted at
q95 (medians over a few tiles) is 1.65 on ngi, 1.56 on ign, 1.29 on bas, 1.10 on ch-winter, .81 on ign-ortho and .43 on nve-steep. One factor is right on average and wrong for both ends.
**Better: refit the rate model over the whole quality range.** Its features can tell those blocks apart. The model has knots at qindex 164, 88
and 12 only and is constant outside, while q5 to q20 use qindex 240 to 200 and q99 uses 4. So calibrate (`calibrate.py`) with points at both ends
and move or add knots. Expect the work of settings to shift, so make the settings tables again afterwards.

## Known

- Near setting 1 single tiles can be worse than with the old controller at equal work: one detailed ign tile about 1 % at q60, one bas tile
  11 to 17 % larger at q95-99 for 10 % less work. By .9 both are level or better.
- Plots: straight lines between settings 1 and .9 overstate sizes by up to 2 %; add .95 and .975. Take time over the same tiles and quality
  range as the bytes: time at q20 against sizes over .2-.5 bit per pixel showed a loss of 2 % that was not there.

# Files

- `photo_mark_off.patch`: 9f02195e to the tree of the log. Apply in `tools/avif-encoder` with `patch -p1`, then `sh tiny/build_av1.sh`.
- `palette_log.patch`: on top of it, prints one line per bought palette trial. Measurement only. Add `-include stdio.h`.
- `shelved_fine_quality_rates.patch`: apply at the repository root with `git apply`. Includes `av1.c`.
- `scripts/palette_log.sh BIN TILES OUT [qualities] [settings]`: makes the log. `WORK` sets the temporary folder.
- `scripts/palette_exits.py LOG [NAME=substring,... ...]`: shares of work, wins and yields per group.
- `scripts/equal_work.py [--ms] OLD NEW`: size at equal PSNR and equal work or time per layer; A = layer total, B = tile by tile.

Drivers are built from `bench/three_price/bench_driver.cpp`. In it `TP_WITH_EFFORT=x` sets effort beside speed, `TP_EFFORT=1` means effort
alone, neither means speed alone. Compare with the first; it is what the public setting does. Pass 100 as the last argument to keep alpha exact.
Tiles are not included: use your own, as raw RGBA, named `layer__zZ_X_Y` so that `equal_work.py` can group and weight them.
