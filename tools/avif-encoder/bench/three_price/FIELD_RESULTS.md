# Three-price tuning: field results against 1b314b1

Branch `claude/three-price-tuning`, started from 9679f41. The baseline is the shipped encoder at 1b314b1.
"TP" is the three-price build (`-DTINY_THREE_PRICE`). All numbers come from the scripts in this directory.

## How the comparison is made

- **Matched cost.** For every tile and quality, the baseline's points at its speeds (0.3 to 1) are compared
  with TP's lower hull of (cost, equivalent bytes), interpolated to the baseline's cost (`evaluate.py`).
  - Equivalent bytes are bytes at equal RGB PSNR, using the per-quality slope k.
  - `<` marks a baseline faster than TP's fastest setting; TP is then extrapolated along its first hull
    segment.
  - `*` marks a baseline slower than TP's slowest setting; TP is then taken at its slowest point, which
    has less cost, so this favours the baseline.
  - The table entry is TP's equivalent-bytes change in percent. Negative means TP is smaller.
- **Two cost measures.**
  1. *Instructions* (callgrind Ir, `ir_bench.sh`): deterministic and load-free. 26 tiles, 2 per layer.
     These tiles appear in no calibration set.
  2. *Wall-clock CPU time*: 206 tiles. Baseline and TP run side by side under the same load, best of 2.
     The VM's timing noise is about ±15% per encode.
- **Grid.** Qualities 40–90, baseline speeds 0.3–1: 702 cells in each comparison.
- **Kodak.** TP is calibrated on central crops of kodim13–24. The Kodak row covers kodim01–12 only (held
  out); kodim13–24 appear separately as `kodak-calimg`.

Full per-cell tables: `results/instructions_vs_1b314b1.txt` and `results/wallclock_vs_1b314b1.txt`.

## 1. Bytes at matched cost

| | instructions | wall clock |
|---|---|---|
| mean over all cells | **−0.07 %** | **+0.10 %** |
| cells where TP is > 1 % larger | 134 / 702 | 134 / 702 |
| tiles where TP is no worse | 67.4 % | 64.5 % |

Per baseline speed (mean over layers and qualities):

| speed | 0.3 | 0.5 | 0.56 | 0.6 | 0.65 | 0.75 | 0.81 | 0.9 | 1 |
|---|---|---|---|---|---|---|---|---|---|
| instructions | −0.21 | −0.21 | +0.11 | −0.05 | −0.15 | −0.06 | +0.25 | +0.11 | −0.38 |
| wall clock | +0.34 | +0.33 | +0.35 | +0.19 | +0.02 | +0.32 | +0.52 | +0.00 | −1.09 |

Per layer (mean / best cell / worst cell / cells > 1 %, out of 54):

| layer | instructions | wall clock |
|---|---|---|
| bas | −3.16 / −15.6 / +10.0 / 9 | −0.21 / −7.7 / +1.9 / 8 |
| ch-relief | +0.41 / −2.4 / +4.1 / 14 | +0.12 / −2.4 / +2.2 / 10 |
| ch-winter | +0.28 / −5.3 / +2.6 / 15 | +0.27 / −3.5 / +2.1 / 10 |
| ign | +0.01 / −3.4 / +3.7 / 15 | −0.01 / −4.3 / +3.5 / 10 |
| ign-ortho | −0.28 / −1.5 / +0.9 / 0 | −0.17 / −1.1 / +0.3 / 0 |
| ign-slopes | +0.98 / −3.0 / +3.4 / 22 | +1.44 / −1.0 / +4.8 / 30 |
| kartverket | +0.13 / −2.4 / +1.9 / 10 | +0.24 / −3.2 / +1.7 / 13 |
| **kodak (held out)** | +0.55 / −1.8 / +2.9 / 12 | +0.40 / −2.7 / +2.5 / 17 |
| kodak-calimg | | +0.18 / −4.2 / +3.4 / 9 |
| kv-grey | +0.53 / −1.1 / +3.5 / 13 | −0.48 / −6.6 / +1.5 / 1 |
| ngi | −0.30 / −1.7 / +1.0 / 0 | −0.41 / −2.1 / +1.6 / 3 |
| nve-steep | −0.19 / −0.9 / +0.1 / 0 | +0.02 / −0.5 / +0.7 / 0 |
| otm | −0.14 / −2.8 / +1.5 / 9 | −0.32 / −4.5 / +1.7 / 3 |
| swisstopo | +0.33 / −3.8 / +2.2 / 8 | +0.47 / −3.5 / +2.3 / 20 |

Progress on the same wall-clock benchmark during this work:

| candidate | mean | cells > 1 % | worst layer cell |
|---|---|---|---|
| first field candidate | +2.52 % | 263 | +44.5 % (kartverket) |
| limited options, palette feature, price ceiling | +0.40 % | 165 | +16.3 % (kartverket) |
| this branch | +0.10 % | 134 | +4.8 % (ign-slopes) |

**Not yet met.** The goal says "keeps up on almost every encode". TP is level on average and has no large
losses left. Still, about one cell in five is more than 1 % larger. The remaining losses:

- ign-slopes q70–90 in the middle speeds: +1 to +3 %.
- Photo-like layers (Kodak, swisstopo, ch-winter, ch-relief) at q50–80 and speeds 0.56–0.81: +1 to +2.5 %.
- One extrapolated instruction-count cell: bas q40 at s = 1, +10 %.

## 2. Effort

- **No clock.** The encoder never reads a clock. Cost is the fitted sum of deterministic kernel counters
  (`three_price_work.inc`). The weights come from a robust paired fit against reference CPU time
  (`fit_work.py`); one work unit is about 11 ns on this machine.
- **Machine independence.** WASM output is byte-identical to native for both encoders on every pair
  (572 encodes). So the effort a setting buys is the same on any machine, and only its duration scales.
- **Variation across tiles** (CV of cost across tiles × qualities), at roughly matched mean cost:

| TP setting (instructions) | baseline setting | TP CV | baseline CV |
|---|---|---|---|
| s = 0.5, 290 M | s = 0.65, 311 M | 0.23 | 0.28 |
| s = 0.6, 229 M | s = 0.75, 215 M | 0.22 | 0.31 |
| s = 0.7, 185 M | s = 0.81, 180 M | 0.29 | 0.37 |
| s = 0.85, 150 M | s = 0.9, 153 M | 0.45 | 0.47 |
| s = 1, 139 M | s = 1, 126 M | 0.48 | 0.46 |

- TP's effort varies less than the baseline's from s = 0 to about 0.85, which covers the app's range of
  roughly 0.5–0.81. The wall-clock run agrees: TP s = 0.5 has CV 0.25 against 0.32 for baseline s = 0.65.
- At the fast end the two are level. There s = 1 is by design the cheapest search of 90 % of tiles, so
  cost there follows the content, as it does for the baseline.
  - This is a trade-off. A fixed fast budget (the previous design) gave lower variation. But easy tiles
    then overspent by about 45 % at s = 1, and TP lost the fast end at matched cost.
- **Speed curve.** Budgets are fixed at compile time at three points: s = 0, ½ and 1. The curve is
  logarithmic between them (`calibration.budget_*`).
  - Speed sweep, 26 tiles × 2 qualities in 0.05 steps: work never rises with speed (0 of 1,040 steps).
  - Work change per step: median 6.2 %, p95 20 %, max 30 %.
  - Bytes change per step: median 0.05 %, p95 1.7 %.

## 3. Continuous content model

- **Features.** Each 8×8 unit carries additive features, and summed-area tables give any block's sums in
  four reads:
  - area;
  - luma and chroma gradient energy, on a 2×2 subsampled grid;
  - edges and flat pixels;
  - distinct colours;
  - tile palette context, log2 of the tile's colour count;
  - grey (mono);
  - palette coverage, the pixels covered by the unit's top-4 colours;
  - `mixed`, palette coverage × colour count. This one is new on this branch. It captures antialiased
    lines and text, where the full search's saving over the cheap search was under-predicted by half.
- **Tables.** Each option's rate and work changes are linear in the per-pixel features. They are held in
  compile-time Q24 tables at 7 quality grid points, interpolated linearly between them and never snapped.
- **No discrete classes.** There are no Map/LowColour/Photo/Mono labels and no fallback presets.
- **Quality sweep** (q30–95 in steps of 1, s = 0.6, 26 tiles):
  - The largest step is about the same for both: 24.9 % TP, 22.5 % baseline. That size comes from the
    quantiser mapping.
  - TP shows more small byte reversals than the baseline: 277 of 1,690 steps against 202, the worst
    −3.9 % against −2.4 %. These come from option choices shifting between quality grid points. This is
    weaker than the goal's "no jumps".

## 4. Per-block adaptation

- **Every depth.** The decision runs at every partition depth from 64×64 down to 8×8. 4×4 leaves keep
  their parent's choice.
- **Shared price.** Each block takes the option with the least ρ·ΔR + μ·ΔW for its own features. All
  blocks of a tile share one work price μ, dithered by ±½ octave per block so option shares move
  continuously.
- **Solving μ.** The controller re-solves μ before each superblock by integer bisection, so that the
  remaining modelled work equals the remaining budget.
- **Price ceiling.** μ is capped at R/(2W): the dearest work a tile buys is 0.5 % of its bytes per 1 % of
  work.
  - With the ceiling at 1 % per 1 %, line and text maps fell back to the cheap search wherever their
    budget was out of reach. That cost +12 to +46 % at the fast end, on kartverket and kv-grey.
  - Halving it: mean +0.28 % → +0.06 %, s = 1 +0.40 % → −0.52 %.
- **Runtime cost per block** is a feature read plus 15 dot-product comparisons. Measured overhead in
  instructions:
  - features: 1.6 %;
  - controller (`plan`): 0.5 %;
  - block decision: about 0.3 %.
- **Finding: per-block savings spill over.** Forcing the full search on one superblock of a kv-grey tile
  saved 684 B. The same superblock saved only 482 B inside a whole-tile forced encode. Better-coded
  blocks improve their neighbours' prediction and contexts, which a per-block model cannot see.
  - The opt-in per-superblock calibration path (`TINY_TP_SB_STATS`, `TP_SB_DATA`) halves held-out
    per-superblock decision regret. It did not improve those tiles' real encodes for this reason.
  - The installed tables are therefore tile-fitted.

## 5. Closed loop

- **What exists.** After every superblock, β (measured / modelled work) and ρ (measured / modelled bytes)
  are updated as Q16 ratios. Each has a prior worth one superblock. The blocks still to come are priced
  with them, and μ is re-solved against the corrected remaining budget.
- **What is missing.** ρ scales the whole rate term. There is no separate correction of the predicted
  savings: of a costlier option over the reference, with the reference-rate error removed.
  - The data above shows why one would help. Savings on line and text maps are under-predicted about 1.6×.
  - Per-superblock averaging hides the within-tile contrast the dither creates. A per-block saving
    estimate needs per-block byte attribution, which isn't built.

## 6. Developer workflow

- **Add a proposal** as one line in `tiny/src/three_price_proposals.def`:

  ```
  TP_PROPOSAL(ExtraLumaDirection, 0.05, 0.002, Bind{luma_directional_candidates, scale(1)})
  ```

  The two numbers are the estimated extra work and the byte saving, as fractions.
- **Measure it.** `calibrate_proposals.py` encodes the forced proposal masks at two option points and
  writes the measured work and saving to `three_price_measured.def`.
- **Compile-time merge.** A proposal that can never pay is compiled out (`live` mask). Otherwise every
  block enables it when its priced saving beats its priced work under the tile's μ. The budget per speed
  is fixed, so a proposal competes for work instead of slowing a setting down.
- **Demo on this branch.** The line above:
  - measured −3 to −5 % work, 0.02–0.16 % saving;
  - moved work per speed by ±0.2 %, so the speed curve was unchanged;
  - bytes −0.04 to +0.16 %.
  - It was neutral, so it was not kept.
- **Recalibrating after encoder changes** (all scripts in this directory):
  1. Forced encodes of the 131 joint configurations (`TP_CONFIGS=131`) from a `TINY_WK_PROFILE` build.
  2. `score.py`.
  3. `fit_work.py` (work weights).
  4. Features (`TP_FEATURES=1`).
  5. `calibrate.py`, which selects 16 hull options and writes `three_price_tables.inc` with budgets and
     held-out regret.
  6. `tiny/build_av1.sh`.

## 7. Size and speed

| | baseline | TP |
|---|---|---|
| native `.text` (av1.c, -O2) | 270.7 KB (same source, TP off) | 292.5 KB (+8.0 %) |
| WASM | 222,752 B / 92,037 B gzip | 244,778 B (+9.9 %) / 103,792 B gzip (+12.8 %) |
| WASM vs native output | identical | identical (572/572 encodes checked) |

WASM CPU time per encode (Node, 26 tiles × q50/80, best of 2):

| speed | 1 | 0.9 | 0.81 | 0.75 | 0.65 | 0.5 | 0.3 | 0 |
|---|---|---|---|---|---|---|---|---|
| baseline ms | 11.6 | 13.6 | 16.2 | 19.8 | 28.5 | 39.8 | 39.9 | 39.8 |
| TP ms | 13.8 | 14.0 | 15.1 | 16.2 | 19.6 | 28.1 | 36.7 | 45.5 |

- The two speed axes differ. TP's curve is flatter in the middle and spans more at the slow end.
- Speed numbers are not comparable across encoders. Section 1 compares at matched cost instead.
- WASM time per native instruction: 0.092 ms per million (baseline) and 0.099 (TP). The log–log
  correlation for encodes ≥ 10 ms is 0.92 for the baseline and 0.96 for TP, so the instruction-count
  results carry over to WASM, give or take ~7 %.

## Commits on this branch since the previous evidence

| commit | change |
|---|---|
| 356e7a5 | speed curve through three measured budgets; s = 1 is the cheap search of 90 % of tiles |
| c5acd65 | `mixed` feature (palette coverage × colour count) |
| 8a200a3 | per-superblock calibration tooling (compiled out of shipped builds) |
| e97f358 | price ceiling one octave lower |
| c3a9c39 | Kodak photographs in the calibration set (kodim13–24) |
