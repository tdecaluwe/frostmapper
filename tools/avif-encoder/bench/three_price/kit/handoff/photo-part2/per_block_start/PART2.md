# Palettes without the photo mark: start from the block

Goal: the three-price build buys palette trials by the block's own prospects; no per-image "photo" decision.
Judge at equal *modelled time* (`bq.py run ... --ir`, then `scripts/compare_ms.py`), from the first test on.

## Starting point (all against 9f02195e, apply in this order with `git apply`)
1. `part1.diff`: palettes open on photo-marked images too, starting 3 octaves lower there; a 16x16 block spanning up to
   3 quantiser steps is tried whole; palette work no longer counts in the forecast of a split's work.
   Its final checks on 9f02195e were still running when this was written: use the merged version once there is one.
2. `true_charge.diff`: refitted palette weights (below).
3. `trial_log.diff`: logging only, never merge it.
The mark to remove is one line in `reset_leaf_trials` (tiny/src/body1.inc): `if (g_photo && ...) level -= 48;` (sixteenths
of an octave). After editing a fragment run `sh tiny/build_av1.sh`. The ordinary build must stay byte-identical.

## What is known
Measured on dc0945f5, equal modelled time, 27 photo tiles, q60/80, size against the tip (sum per layer; .5 left out, it needs
a slower reference):

| | swisstopo s1 / .75 | ch-winter | Kodak | ign-ortho |
|---|---|---|---|---|
| no mark, one start | +.85 / +.83 % | +.30 / +.31 | -.17 / +.46 | 0 / 0 |
| no mark, true charge | +.72 / +.84 % | +.24 / +.16 | -.15 / +.43 | 0 / 0 |
| mark (part 1) | +.19 / +.25 % | +.10 / 0 | -.12 / +.11 | +.05 / 0 |

- In work units the version without the mark looked level (within .3 % per layer). Work units hid the loss.
- So the true charge alone does not replace the mark: palettes earn too little on these tiles.
- Lowering the start for *all* images fails: mapterhorn +6 to +21 %, kartverket, ign and otm up to +1.2 % (equal work).
  Lowering only chroma: mapterhorn up to +9.7 %. Only luma: +.8 %.
- Screen content needs the palettes: two game screens shrink by 20 to 40 %. Two more flat screens are a useful test.
- Gradient as an extra class: on images without the mark it predicts no better than the present class (best quarter of the
  work holds 48-59 % of the savings against 48-61 %). On marked images hardly better either (old logs, old charge).
- Large 64x64 palettes of 2 or 3 colours win on dark smooth pictures. Failed trials there used to double the forecast split
  work, so splits were dropped (one picture +20 % at s1). Part 1 fixes that.

## True charge
Instructions of the palette functions over their charge in 34 encodes (q40-80, s1-.4, 14 layers): median 1.58, range .84 to
12.3. By layer: swisstopo 1.65, ch-winter 1.75, ch-relief 1.77, kv-grey 1.62, bas 1.47, otm 1.43, ign 1.13, Kodak .89.
Least-squares fit (Q12 weights, old -> new): pal_prep_px 467 -> 752, pal_build_ops 501 -> 306, pal_fill_px 1045 -> 1957,
palette_smooth 1080 -> 3223, palette_rank_px 380 -> 0, pal_map_px 0 -> 0. Afterwards most layers are at .9-1.1, but
swisstopo 1.39 and ch-winter 1.37: a counter is still missing, probably the merging of colour sets (PaletteSizes::merge)
and the coding of the map. three_price_work.inc says "generated, do not edit": refit it properly before merging.
On 26 tiles of all layers the new weights were slightly worse than the old at s1 (-.29 against -.55 % against the tip, one
ign tile +1.9 %), so they are not in part 1.
Largest palette costs, share of palette instructions: photo tiles pal_map_fill 27 %, PaletteSizes::merge 17, best_palette 12,
pal_map 12, PaletteSizes::build 8; maps pal_map about 30.

## Logs
Build with the bench driver: `bench/three_price/build.sh tiny/src OUT -DTINY_THREE_PRICE -DTP_TRIAL_LOG`
(every offer is then taken and printed). `scripts/make_logs.py OUT LIST LOG`. `scripts/fit_start.py LOG...`.
Columns: tile, q, kind (4 luma, 5 chroma), block size, present class, qindex, cost offered (bytes), saved (bytes), work
(units), photo mark, then per pixel in 1/1000: grad_y grad_c edges flat colours context mono palette mixed (Features in
three_price.hpp), then distinct luma values, span (max - min), runs of adjacent used values, share of the 2 / 4 / 8 commonest
values, share equal to the left pixel (all in 1/1000), distinct chroma pairs, share of the 4 commonest pairs, area.
NOT TESTED YET: no log has been written with this patch and fit_start.py has never seen data. Check the first lines by hand.

## What I was going to fit (hypotheses, none tested)
Expected yield from the present class (coverage by the cells' four commonest colours) times ONE more measure:
- fill = distinct values / (span + 1), and runs of adjacent values: camera noise fills every level, drawings use few, far apart;
- cost per pixel of the best mode so far: a palette cannot save much where little is spent;
- share equal to the left pixel; distinct chroma pairs per pixel.
fit_start.py compares these, held out by tile, with today's class, the class plus the mark, and boosted trees as an upper
bound. If the trees do not beat "class + mark" on photos without losing on maps, no such measure exists: say so.
Counting distinct values has a cost: pal_prep already does it, but only once the trial is bought.
Limits: a forced log shows savings per block, not what lasts in the file; confirm with files.

## From the agent that looked at the cost of losing trials (its log, not checked here)
Nothing changed in pal.inc or the weights. The ranked cost over the limit, known after `best_palette`, predicts what smoothing
and coding still yield (photo luma, bytes per 1000 units: 39 below .7, 4.5 at 1-1.2, 1.7 at 1.2-1.5, .18 above 2), so that
part could become an offer of its own with this ratio as its class. The start values then need a refit. See its handoff.
