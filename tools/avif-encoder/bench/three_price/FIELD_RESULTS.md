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
  2. *Wall-clock CPU time*: 206 tiles, best of 2. Baseline and TP alternate tile by tile in two streams
     (`wallclock_interleaved.sh`), so both see the same machine conditions. The VM's timing noise is about
     ±15 % per encode. Earlier runs put each encoder in its own processes, four at once; with the lists
     sorted by layer, contention then biased whole layers by up to ±10 % in time.
- **Grid.** Qualities 40–90, baseline speeds 0.3–1: 702 cells in each comparison.
- **Kodak.** TP is calibrated on central crops of kodim13–24. The Kodak row covers kodim01–12 only (held
  out); kodim13–24 appear separately as `kodak-calimg`.

Full per-cell tables: `results/instructions_vs_1b314b1.txt` and `results/wallclock_vs_1b314b1.txt`.

## 1. Bytes at matched cost

| | instructions (c6257fb, current) | wall clock (c6257fb, interleaved) |
|---|---|---|
| mean over all cells | **−0.60 %** | **−0.18 %** |
| cells where TP is > 1 % larger | 75 / 702 | 95 / 756 |
| tiles where TP is no worse | 73.6 % | 68.8 % |

The instruction column is the current encoder: the fitted split rule and its savings loop (§5n, §5o),
the closed-loop ceiling (§5p) and the heavy-tile tilt (§5q). Both columns are this build. On wall clock the
photo layers lose more than on instructions (swisstopo +0.84 %, 23 cells; Kodak +0.39 %, 13; ign-slopes
+0.72 %, 17), and the map layers gain less. Effort in time: s0.5 25.3 ms, CV 0.27 (baseline 39.3 ms, CV
0.52); s1 9.8 ms, CV 0.56 (baseline 10.2 ms, CV 0.54).

The wall-clock run has 756 cells because it adds the `kodak-calimg` row.

Per baseline speed (mean over layers and qualities):

| speed | 0.3 | 0.5 | 0.56 | 0.6 | 0.65 | 0.75 | 0.81 | 0.9 | 1 |
|---|---|---|---|---|---|---|---|---|---|
| instructions | −0.82 | −0.82 | −0.54 | −0.71 | −0.74 | −0.47 | −0.25 | −0.50 | −0.61 |
| wall clock | −0.07 | −0.06 | −0.02 | −0.14 | −0.28 | +0.08 | +0.26 | −0.24 | −1.15 |

Per layer (mean / best cell / worst cell / cells > 1 %, out of 54):

| layer | instructions | wall clock |
|---|---|---|
| bas | −2.96 / −16.2 / +5.0 / 8 | −0.82 / −9.1 / +0.8 / 0 |
| ch-relief | −0.24 / −2.3 / +1.7 / 7 | −0.18 / −2.3 / +1.1 / 3 |
| ch-winter | +0.30 / −4.1 / +5.6 / 9 | +0.26 / −4.1 / +6.3 / 12 |
| ign | −0.63 / −4.6 / +2.8 / 9 | −0.92 / −5.1 / +3.7 / 5 |
| ign-ortho | −0.29 / −1.5 / +1.0 / 0 | −0.17 / −1.1 / +0.4 / 0 |
| ign-slopes | −0.02 / −2.4 / +3.4 / 6 | +0.72 / −1.8 / +3.9 / 17 |
| kartverket | −0.49 / −3.2 / +1.3 / 2 | −0.19 / −3.0 / +1.5 / 6 |
| **kodak (held out)** | +0.07 / −2.1 / +2.2 / 6 | +0.39 / −2.5 / +2.5 / 13 |
| kodak-calimg |  | −0.23 / −4.3 / +1.5 / 2 |
| kv-grey | +0.48 / −1.7 / +2.8 / 13 | −0.67 / −8.3 / +1.4 / 2 |
| ngi | −0.56 / −1.7 / +0.5 / 0 | −0.55 / −2.0 / +0.9 / 0 |
| nve-steep | −3.66 / −6.2 / −2.6 / 0 | −0.93 / −1.9 / −0.2 / 0 |
| otm | −0.13 / −2.9 / +1.1 / 2 | −0.08 / −4.0 / +1.4 / 4 |
| swisstopo | +0.28 / −3.6 / +3.4 / 7 | +0.84 / −4.3 / +7.0 / 23 |

The previous wall-clock run (ac9f92b, encoders in separate concurrent processes) had three artefact
cells of +12.8 to +34.5 % at s0.9–1; with interleaving the worst wall-clock cell is +7.0 % (swisstopo).
The bas extremes on instructions (−16.2 % and +5.0 %) are tiles of 300–600 B, so a few bytes change the
percentage.

Progress on the instruction-count benchmark during this work:

| candidate | mean | cells > 1 % | tiles no worse |
|---|---|---|---|
| speed curve through three budgets (356e7a5) | +0.29 % | 190 | |
| price ceiling one octave lower (e97f358) | +0.06 % | 175 | |
| Kodak in the calibration (c3a9c39) | −0.07 % | 134 | 67.4 % |
| savings loop (5d0cda3) | −0.05 % | 139 | 66.7 % |
| parent coupling (53b71f4) | −0.16 % | 95 | 74.4 % |
| work premium (ac9f92b, this report) | −0.17 % | 99 | 74.9 % |

The same progress on wall clock: +0.11 % and 148 / 756 cells at c3a9c39, now +0.06 % and 93 / 756.

**Not fully met.** About one cell in ten is more than 1 % larger (75 / 702), 4 are more than 3 %
larger, and TP is smaller on average at every speed from 0.3 to 1. The remaining losses, by cause:

- **kv-grey (13 cells).** Every option saves about 5 points more than modelled against the cheap
  search on this layer. The offset is shared by all options, and neither content features nor the
  reference encode's measured bytes explain it (§5q).
- **Photo-like layers (Kodak, swisstopo, ch-winter, ign; 19 cells) at q40–60 and s = 0.6–0.9.** The
  per-option errors here differ by option and by layer. Interaction terms fix them offline but not in
  the encoder (§5r). TP's fast end also saturates on these layers: Kodak s0.85–1 all take about 85 ms.
- **bas at s = 0.81–1 (10 cells).** The baseline's efficient s0.9 point on tiles of a few hundred bytes.
- **s = 0.3 and 0.5 (11 cells).** These are the same baseline encode, so each loss there is counted twice.

## 2. Effort

- **No clock.** The encoder never reads a clock. Cost is the fitted sum of deterministic kernel counters
  (`three_price_work.inc`). The weights come from a robust paired fit against reference CPU time
  (`fit_work.py`); one work unit is about 11 ns on this machine.
- **Machine independence.** WASM output is byte-identical to native for both encoders on every pair
  (572 encodes). So the effort a setting buys is the same on any machine, and only its duration scales.
- **Variation across tiles** (CV of cost across tiles × qualities), at roughly matched mean cost:

| TP setting (instructions) | baseline setting | TP CV | baseline CV |
|---|---|---|---|
| s = 0.5, 298 M | s = 0.65, 311 M | 0.21 | 0.28 |
| s = 0.6, 234 M | s = 0.75, 215 M | 0.22 | 0.31 |
| s = 0.7, 188 M | s = 0.81, 180 M | 0.29 | 0.37 |
| s = 0.85, 151 M | s = 0.9, 153 M | 0.45 | 0.47 |
| s = 1, 139 M | s = 1, 126 M | 0.49 | 0.46 |
| s = 0.2, 449 M | s = 0.3, 438 M | 0.29 | 0.46 |

- **How constant effort is**, at matched mean cost (instructions; p95 / mean and the ratio of the
  dearest to the cheapest layer mean):

| TP setting | p95 / mean | layer spread | baseline setting | p95 / mean | layer spread |
|---|---|---|---|---|---|
| s = 0.2, 449 M | 1.27 | 2.9× | s = 0.3, 438 M | 1.82 | 6.1× |
| s = 0.5, 298 M | 1.16 | 2.1× | s = 0.65, 311 M | 1.48 | 3.0× |
| s = 0.6, 234 M | 1.41 | 2.3× | s = 0.75, 215 M | 1.74 | 3.1× |
| s = 1, 139 M | 2.13 | 4.3× | s = 1, 126 M | 1.82 | 3.8× |

  - From s = 0 to 0.6, 95 % of encodes stay within 1.16–1.41× the mean.
  - The fast end isn't constant for either encoder. There TP's cost follows the cheapest search, which
    is the floor of what any tile can cost.

- TP's effort varies less than the baseline's from s = 0 to about 0.85, which covers the app's range of
  roughly 0.5–0.81. The wall-clock run agrees: TP s = 0.5 has CV 0.25 against 0.35 for baseline s = 0.65.
- At the fast end the two are level. There s = 1 is by design the cheapest search of 90 % of tiles, so
  cost there follows the content, as it does for the baseline.
  - This is a trade-off. A fixed fast budget (the previous design) gave lower variation. But easy tiles
    then overspent by about 45 % at s = 1, and TP lost the fast end at matched cost.
- **Speed curve.** Budgets are fixed at compile time at three points: s = 0, ½ and 1. The curve is
  logarithmic between them (`calibration.budget_*`).
  - Speed sweep, 26 tiles × 2 qualities in 0.05 steps: work rises with speed in 1 of 1,040 steps, by
    0.04 %.
  - Work change per step: median 8.4 %, p95 21 %, max 32 %.
  - Flat steps: on many tiles the price reaches zero in the slow half, and slower settings then buy
    nothing more. The work premium (section 4) reduced the share of slow-half steps (s ≤ 0.5) that change
    work by less than 0.1 % from 44 % to 37.5 %.
  - Those still flat are tiles where even the premium's cap, or the costliest option everywhere, stays
    below the budget.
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
  - TP shows more byte reversals than the baseline, where a higher quality gives a smaller file: 245 of
    1,690 steps against 202. Above 0.5 %: 47 against 31. Above 1 %: 18 against 8. Above 2 %: 5 against 1.
  - The largest are on tiles of 300–600 B. For example, bas-coast q85→86 drops from 469 B to 442 B, and
    TP is still smaller than the baseline there.
  - They come from option choices shifting between neighbouring qualities. They're smaller than before
    the coupling: 277 / 44 / 15 / 6 at c3a9c39, and the quality interpolation of the price did not
    change the count. This is still weaker than the goal's "no jumps".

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
  - Halving it once more (`TP_CEILING_OCTAVES=2`) on top of the coupling and the work premium: neutral
    (mean −0.17 %, 99 cells > 1 %, either way). The default stays at one octave.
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
- **Parent coupling** (`TP_COUPLING`, κ = 0.5).
  - A block that takes an option other than its parent's pays κ · ρ · its modelled reference rate in
    the Lagrangian. This prices the spillover above: a block coded unlike its surroundings degrades
    their prediction and contexts.
  - A free per-block mix was measurably worse than a uniform choice. On ign-slopes at q90 and s = 0.4,
    TP spent 3,306 k work for 43,427 B. Forcing one option (configuration 0) everywhere spent 3,301 k for 41,243 B.
  - The coupling is continuous: a block still deviates when its own priced gain exceeds the coupling.
    Hard inheritance (16×16 and below copy the parent) was tried first. It gained less (−0.8 % on four
    test tiles, against −1.3 % for κ = 0.5) and would remove per-block choice below 32×32.
  - κ sweep: total bytes on four test tiles (ign-slopes, kv-grey, Kodak, kartverket city) at q50 and 90
    and s = 1, 0.6 and 0.4. Total work stays within 1 %. Relative to κ = 0: 0.02 +0.0 %, 0.04 −0.5 %,
    0.25 −0.8 %, 0.5 −1.3 %, 1 −1.3 %.
  - Instruction-count benchmark: cells > 1 % from 139 to 95, mean −0.05 % → −0.16 %.
- **Parent cost** (`TP_PARENT_RATE`, on).
  - Every block tried whole at 16×16 or larger has its coded cost J/(8λ) before its children are
    decided. The ratio of that cost to the block's modelled reference rate, divided by the tile's running
    mean ratio and clamped to [½, 2], scales the modelled reference rate of its children. That rate scales
    each option's saving and the coupling. A block not tried whole passes its own scale on.
  - The tile's mean is divided out, because a common factor only moves μ (§5t). What remains moves work
    between blocks: toward children of parents that cost more than modelled.
  - Runtime cost is one division and one comparison per parent. Native and WASM output are identical
    (72/72). WASM 253,546 B (106,988 B gzip).
  - Screen: γ = ½ (square root of the ratio, not kept: it needs `pow`) +0.003 %; γ = 1 −0.001 %, Kodak
    −0.04 %. Held out against 1b314b1: −0.61 % (from −0.60 %), 74 cells >1 % (from 75), per-tile
    no-worse share 74.1 % (from 73.6 %). Per layer (mean / cells): bas −2.97/8, ch-relief −0.27/7,
    ch-winter +0.26/9, ign −0.57/10, ign-ortho −0.30/0, ign-slopes +0.01/9, kartverket −0.52/2,
    kodak +0.06/5, kv-grey +0.46/13, ngi −0.56/0, nve-steep −3.66/0, otm −0.17/2, swisstopo +0.25/6.
  - Carried across superblocks, not kept: each superblock's coded cost ratio set the next superblock's
    scale (its left neighbour in raster order). Screen against the kept build: +0.094 %, 102 worse and 37
    better of 1785 cells; Kodak +0.03 %. Superblocks are too different from their neighbours for one
    superblock's model error to predict the next.
  - Among siblings, not kept: as each child finishes, its coded cost over its modelled rate (relative to
    the tile's mean) updates the scale of the siblings still to be coded, with the parent's scale as one
    prior child. Screen against the kept build: weight 1 +0.017 % (18 worse / 12 better), weight ½
    +0.023 %; Kodak +0.03 % and +0.00 %. Once the parent's cost is used, a coded sibling adds no
    information about the next.
- **Work premium** (`TP_PREMIUM_OCTAVES`, 5).
  - When the remaining budget exceeds the modelled work at μ = 0, μ is solved below zero by the same
    bisection, capped at R / (2^6 W). Where predicted savings are within the cap of each other, the
    deeper search is taken, up to the budget.
  - Before this, slow settings stopped where the model saw no further saving. On ch-relief glacier at
    q50, every speed from 0 to 0.5 gave the same encode: 12,452 B at 32.44 dB for 1.58 M work.
  - The model there ranks the 5-level partition ladder (option 127) below the shallow one (31). Forced
    encodes show the opposite: +0.4 dB at +1.4 % bytes.
  - Now s = 0 spends 4.85 M work for 12,629 B at 32.87 dB. The baseline's slowest setting gives
    12,632 B at 32.83 dB.
  - On the instruction-count benchmark, the `*` cells (baseline slower than TP's slowest point) drop
    from 123 to 64, and ch-relief q50 at s = 0.3 improves from +3.4 % to +1.5 %.

## 5. Closed loop

- **Cost and rate.** After every superblock, β (measured / modelled work) and ρ (measured / modelled
  bytes) are updated as Q16 ratios. Each has a prior worth one superblock. The blocks still to come are
  priced with them, and μ is re-solved against the corrected remaining budget.
- **Savings** (σ).
  - As the write pass codes each leaf, its bits are attributed to the option it ran. An 8×8 leaf counts
    with its 4×4 split.
  - Only *marginal* leaves are tallied: those whose option the ±½-octave price dither decided. Within
    that set, whether a leaf ran the reference or a costlier option depends on dither position alone,
    so the two groups hold the same kind of content.
  - The reference group measures how far the modelled reference rate is off (φ).
  - A leaf that ran a costlier option would have cost φ × its modelled reference. So φ × model − bits is
    its realised saving, compared with its modelled saving φ × (−ΔR).
  - σ = realised / modelled, with a prior of an eighth of a superblock's bytes saved as modelled,
    clamped to one octave either way. It multiplies the rate weight of every option change, in the
    planning cells and in the per-block decision. A tile whose savings are over-predicted therefore
    buys less search for its remaining blocks, and one that is under-predicted buys more.
  - Tallying every leaf instead of marginal ones only was tried first. It biased σ: reference blocks
    were under-modelled about twice as much as the rest, because the decision picks them by content.
  - Traces: on kv-grey tiles σ rises to about 1.2 within the tile. On the kartverket city tile traced,
    it stays near 1.
- **Tried and not kept: per-option savings corrections.** These aim to let a misordered pair of options
  correct itself within the tile. On kv-grey city at q50, for example, the model sees no extra saving
  for option 8 over option 0 (−20.7 % against −20.3 % relative to the cheap search). Measured, option 8
  saves a further 1.6 % for 15 % more work, so it is the best next step from option 0.
  - Variants: a leaf counts as marginal when the dither moved it between *any* two options. Each option
    has its own σ, pooled towards the global one. The realised saving is measured in bits or in
    rate–distortion cost J = bits + SSE/λ.
  - Results, instruction counts at q40/60/80 (351 cells):

| variant | mean | cells > 1 % |
|---|---|---|
| committed loop (pooled σ, reference vs other) | −0.17 % | 50 |
| marginal between any two options, pooled σ | −0.15 % | 53 |
| per-option σ, prior one superblock's bytes | −0.14 % | 52 |
| per-option σ, prior four superblocks' bytes | −0.14 % | 53 |
| per-option σ in J, prior one superblock | −0.10 % | 57 |

  - A 256×256 tile has too few marginal leaves per option to separate savings of 1–2 %.
  - Where the price is at its floor, no leaf is marginal at all. The work premium (section 4) covers
    that case instead.
  - **Criterion 5 therefore holds for cost, rate and the pooled saving, but not per option.** A
    misordered pair of options isn't corrected within one tile. It is corrected only through the pooled
    σ, which moves every option's rate weight together.

## 5b. Better offline fits that did not transfer

Two calibrations improved the offline decision regret but made the encoder worse. Both were measured on
the full instruction-count benchmark against the installed tables (mean −0.17 %, 99 cells > 1 %).

| tables | offline held-out regret | encoder mean | cells > 1 % |
|---|---|---|---|
| decision-regret refinement (`TP_REGRET=1e-3`) | tile level, mean over prices and qualities ≈ 1.0 % → 0.65 % | −0.05 % | 135 |
| superblock-fitted option changes (`TP_SB_DATA`, regenerated for the current options, Kodak included) | superblock level, e.g. q45 at the fastest price 8.7 % → 2.7 % | +0.04 % | 128 |

- **Decision-regret refinement.** After the ridge fit, the per-option rate coefficients are moved to
  minimise a smoothed (softmin) realised cost over the per-tile oracle. This is done at six prices,
  with a penalty on the distance from the ridge solution.
- **Why neither carried over.** The offline check scores one decision per tile or per superblock at a
  fixed price. The encoder decides per block at every depth. Those decisions are coupled to their parent
  and priced by a controller that re-solves μ for the budget. A fit that sharpens rankings on averaged
  features extrapolates worse on single blocks.
- **What closing criterion 1 would need.** An offline evaluator that replays the encoder's own block
  decisions (per-block features from `TINY_TP_SB_STATS`-style dumps at every depth, the controller and
  the coupling), so that calibration targets what the encoder actually does. This isn't built.

## 5c. Per-option savings measured over the whole corpus

- **Idea.** Per tile there are too few marginal leaves per option, so pool the savings loop's estimator
  over all 156 calibration tiles. That is 5,460 encodes at the seven grid qualities and five speeds,
  with a 4× wider exploration dither in the measuring build only. The measured per-option scale would
  then go into a compile-time table.
- **Result.** The estimator is ill-conditioned.
  - The realised saving is φ × modelled reference − actual cost: a 1–5 % difference of two large terms.
  - φ, the marginal reference leaves' cost per modelled byte, is itself 1.2–1.6 in bits and 2.0–3.1 in
    J = bits + SSE/λ. Those leaves are badly under-modelled, and the tile-level ρ isn't a valid stand-in
    for them, because they are a selected subset.
  - With φ per tile, every option's scale hit the ½ bound. With φ pooled per quality, the scales swung
    between ½ and 2, with tile-bootstrap spreads of ±0.5 to ±1.
- **Consequence for criterion 5.** Correcting one option against another needs *paired* measurements:
  the same block coded both ways, not two groups of blocks.
  - Inside an encode that means coding each marginal block twice, a runtime cost the goal rules out.
  - Offline, the paired superblock data (section 5b) is exactly that, and it didn't carry over to the
    encoder's block-level decisions.
  - The closed loop therefore stays on cost, rate and the pooled saving σ. The tooling was removed again,
    so the runtime holds only what is used.

## 5d. Per-option scales searched on the encoder's own encodes

- **Idea.** Use the encoder itself as the objective instead of an offline proxy. Each option's modelled
  saving was given a compile-time scale. The 15 scales were searched by coordinate descent (steps ×1.5,
  then ×1.2).
  - Objective: mean ln(equivalent bytes) + 0.1 × ln(work), over 52 calibration tiles × q40/60/80 ×
    speeds 0.2–1. The speed budgets fix the work wherever a tile spends its budget.
  - The encodes are paired by construction: the same tiles in every evaluation.
- **Result.** The installed tables are a local optimum.
  - No single-option step gained more than 0.017 %. Larger trust in any option cost +0.02 to +0.42 %.
  - Scaling all options together by 0.9, 0.8 or 0.67 cost +0.03 %, +0.07 % and +0.17 %.
- **Reading.** The remaining losses against 1b314b1 are not a bias of any option as a whole, which a
  compile-time scale or an in-tile per-option loop could remove. They depend on content within an
  option, beyond what the ten features resolve, so closing criterion 1 needs new information in the
  features rather than a different correction.

## 5e. New content features, screened in the encoder

- **Candidates.** Two features, aimed at the remaining losses:
  - `lines`: luma second differences ≥ 48, horizontally or vertically. These are thin strokes and
    antialiased line art, which the step-edge count misses (kv-grey, kartverket).
  - `smooth`: pixels with a small non-zero gradient, as in shaded relief and soft photo areas.
- **Method.** Refit on the same calibration encodes (only the feature dump changes). Then a paired
  screen against the installed tables on the 26 held-out benchmark tiles: q40/60/80 × s 0.2–1, 390
  cells, objective ln(equivalent bytes) + 0.1 × ln(work).

| candidate | offline held-out regret | screen vs installed | cells worse / better by > 1 % | kv-grey |
|---|---|---|---|---|
| `lines` + `smooth` | about unchanged | +0.065 % | 22 / 17 | +0.28 % |
| `lines` only | | +0.051 % | 13 / 11 | +0.13 % |
| `smooth` only | | +0.036 % | 19 / 15 | +0.24 % |

- **Not kept.** Neither moves the targeted layers the right way. The features describe the content
  well enough, but a linear tile-level fit of more features adds variance faster than it removes
  misranking.

## 5f. Is the model or the search the limit? (offline, option 3)

Scripts in `model_analysis/` (TP_SCRATCH points at the forced-encode data). All regrets are held out:
fit on half the calibration tiles, chosen per tile at five prices from fast (3x the tile's bytes per
work) to slow (0.03x), and measured as realised R_eq + price x W over the per-tile oracle.

**The search space is sufficient.** `oracle.py`: all 129 lattice configurations forced on the 26 IR
tiles at q40/60/80 (instruction counts from a per-tile IR-on-work fit of the TP encodes). Picking the
best *single* configuration per tile, with no per-block mixing, beats 1b314b1 at matched instructions
in 307 of the 311 cells it can reach: mean -1.40 %, 4 cells > 1 %, 2 > 2 %. (40 cells are n/a: the
baseline there is faster than the cheapest lattice configuration.) TP itself is at -0.17 % with 99 cells > 1 %.
So the loss is in the decision, not in the options.

**The decision error is the whole gap.** The model's choices lose 1.0-1.2 % against the per-tile
oracle (`heldout.py`, `measure.py`), the same size as the distance between TP and the oracle. The error
splits in two (`measure.py`):

| decision uses | fast 3 | 1 | 0.3 | 0.1 | slow 0.03 | mean |
|---|---|---|---|---|---|---|
| features for rate and work (as shipped) | 1.16 | 0.88 | 0.93 | 1.35 | 1.62 | 1.19 |
| the tile's own per-knob rate effects | 1.29 | 0.81 | 0.61 | 0.78 | 0.49 | 0.80 |
| the tile's true rate | 1.22 | 0.79 | 0.67 | 0.73 | 0.27 | 0.74 |
| the tile's true work | 0.10 | 0.29 | 0.70 | 1.02 | 1.62 | 0.75 |

At the fast end the work ratios between options are the error: the features explain about half their
spread across tiles (`workerr.py`; for example option 98's work ratio at q75 has a 65 % spread and a 55 %
residual). At the slow end it is the rate savings: a 7-11 % spread with a 5 % residual.

**Factored per-knob ladders** (`additive.py`, `heldout.py`). The four knobs' rung effects plus pairwise
interactions reproduce all 128 configurations per tile with a 0.2-0.6 % residual on a 3-5 % spread
(decisions from that fit lose 0.01-0.14 %). Fitted from features, they match the 16 joint fits held
out (1.07 against 1.00 with the same option set; better at the fast prices, worse at the slow ones). The
form is more readable and makes a per-knob savings loop well-posed, but such a loop has little to win:
even each tile's own least-squares knob scales take the regret only 0.91 -> 0.89 against the pooled scale
(`loopbound.py`).

**Paired probes** (`probe.py`, superblock data). Searching the runner-up option as well on a sample of
superblocks and keeping the better gives exact paired savings and work. As information it is worth
little (1.01 -> 0.84 even if the second search were free), and at superblock granularity it costs
+25 % work for one superblock in four. Not pursued.

**The useful error is not low-rank** (`workpca.py`, `twofactor.py`). Per tile, one factor carries
70-82 % of the work residual and 78-90 % of the rate residual across options. But even knowing each tile's
dominant factor exactly takes the regret only 0.90 -> 0.69, and rescaling the predicted savings alone
does nothing (0.99). The variance-dominant error moves all options together; the decisions turn on the
small option-specific part. That is why every savings-loop variant in 5-5d was neutral: no tile-level
loop with a few parameters can reach it.

**Fewer or more options** (`optcount.py`, against the oracle over all 129): 2 options 1.17, 4 1.09,
8 0.96, 16 1.00, 32 1.02. Fewer options help the fast end (less winner's curse) and hurt the slow end;
nothing is gained overall. The option set is not the limit either: the per-tile oracle restricted to the
16 shipped options still beats 1b314b1 by 1.16 % (`oracle_set.py`; 4 cells > 1 %).

**Per-block mixing against tile-uniform options** (`mixeff_lin.py`). Each TP encode on the IR tiles sits
+0.69 % (median +0.32, p90 +2.2) above the time-sharing hull of the 16 options forced uniformly on the
same tile and quality, at the same work counter, and +0.99 % above that of all 129. That is the decision
regret above, seen in the encoder, not an extra loss from mixing options within a tile. Blending each
block's relative-change features toward the tile's (a compile-time share alpha; the reference rate and
work stay per block) was screened at alpha 0.5 and 1 on the 26 IR tiles: -0.02 % and -0.03 % (13 and 20
of 390 cells worse > 1 %), within noise. Not kept.

**Measuring instead of predicting is bounded too.** The paired-probe simulation counted free is exactly
what a search instrumented per knob could learn from the blocks already coded: the realised outcomes of
the top options on earlier superblocks. It reaches 0.84-0.93 from 1.01, because blocks within a tile
differ in which option pays. Nested, instrumented ladders would cost a redesign of the search for
about 0.1-0.2 points of regret. Not pursued.

Where this leaves criterion 1: the cells TP loses by > 1 % are those where the lattice's own margin
over 1b314b1 is thin (their per-tile oracle averages -1.03 %, against -1.40 % overall) and TP's
decision regret (mean 1.3 %, p90 3.1 % in the encoder) exceeds it. Closing them needs either a larger
margin there (search options that beat the baseline by more on those tiles: proposals) or decision
information this encoder does not have at a cost it can pay.

What is left: savings and work that only the search itself knows. The work of a rung is the trials it
enables, and its saving is the cost gap to the best candidate the lower rung would have kept. Both are
exact by-products of a search instrumented per knob, where the ladders enable nested trials.

## 5g. Fixed overhead and the fast end

The per-tile oracle (5f) showed that in 40 cells 1b314b1's s1 is faster than any lattice configuration,
and that TP's s1 spends 1.3-1.44x the baseline's instructions on bas, ign, kv-grey and ign-slopes. Two
causes, both fixed without touching the decision model:

- **The fast budget.** A fixed work budget at s1 buys more search than easy tiles need. Above s = 13/16
  (the app's fastest setting) the budget now falls one further octave by s = 1, linearly in octaves;
  the app's range is unchanged. The price ceiling keeps a budget below the cheapest search that pays
  from buying the cheap search where it costs more than it saves (it costs +23-52 % on map layers).
  Half an octave: 95 cells > 1 %; one octave: 96 (screened), 95 in the full run, s1 -0.31 -> -0.47 %.
  The price: s1 effort CV 0.49 -> 0.52 (baseline 0.46), as more tiles sit at that floor.
- **TP's own instructions.** Profiled on fast encodes, the feature pass was 3-7 % of an encode (more on
  near-flat 300-byte tiles), the price planner 1.2 %, block decisions 0.5 %. Exact rewrites (byte-
  identical encodes): the planner gallops from the previous superblock's price (2.7M -> 2.0M per two
  encodes), and the feature pass runs as row loops and settles one-colour units with 24 row compares
  (7.1M -> 4.3M on kv-grey, 7.0M -> 3.8M on bas). Then the gradient features were sampled on every
  4th row and column instead of every 2nd and the tables refitted: held-out decision regret 1.016
  against 1.000, screened neutral on bytes at equal work (+0.03 %), and in the IR benchmark mean
  -0.21 -> -0.25 %, cells > 1 % 95 -> 84, instructions -0.3 % at s <= 0.5 and -0.9 % at s1. Sampling
  the colours sparsely as well cost kv-grey 0.8 % (thin lines fall between samples): colours stay dense.

## 5h. Larger calibration and nonlinear terms (fd5a3ef)

Section 5f found that decision regret is the whole gap and that the model, not the search, is the
limit. Two changes followed:

- **More calibration data** (30ad62d): 78 → 275 tiles, adding 119 tiles from the wall-clock set (so the
  wall-clock benchmark is no longer held out; the 26 instruction-count tiles still are). Offline held-
  out regret 0.958 → 0.793 at 197 tiles. Budgets were kept at their previous values so the speed axis
  does not move.
- **Eight nonlinear terms** (fd5a3ef): log-features `log2(1 + f/area)` in Q4 and products of two of
  them, chosen greedily on one third of the tiles and validated on an untouched third (regret 0.709 →
  0.522). In the encoder a term is one integer log per feature and one multiply per block; no clock,
  no floats, still additive over children before the log is taken. Cost about 0.4 M instructions per
  encode; TP WASM 249,987 → 259,302 B (105,558 → 111,304 gzip).

The paired screen at equal work was slightly positive for the terms (−0.05 %, 11 worse / 19 better), but
the held-out instruction-count benchmark against 1b314b1 separates the two changes:

| | e13eb50 | 30ad62d (275 tiles) | fd5a3ef (+ terms) |
|---|---|---|---|
| mean over all cells | −0.25 % | **−0.31 %** | −0.26 % |
| cells > 1 % / > 2 % / > 3 % | 84 / 20 / 8 | **78** | 92 / 23 / 12 |
| tiles no worse | 74.5 % | **75.4 %** | 74.8 % |
| s0.3 | −0.40 | −0.52 | −0.47 |
| s0.56 | −0.15 | −0.25 | −0.24 |
| s0.75 | −0.12 | −0.15 | −0.04 |
| s0.81 | +0.13 | +0.10 | +0.22 |
| s1 | −0.62 | −0.64 | −0.56 |

- **More data helps everywhere**: 30ad62d is the best model so far on every speed but s1 (where it ties).
- **The terms reshuffle**: on top of it they improve line maps (kartverket 6 → 4 cells, ngi −0.42 →
  −0.63 %) and lose on relief and photo layers (ch-relief −0.10 → +0.18 %, ch-winter 8 → 12 cells, bas
  9 → 14). The offline regret gain holds on the calibration distribution and does not transfer.
- **Dropped** (d23a232). `calibrate.py` keeps support for extra feature columns, so a term can be tried
  again as one line once the calibration set covers relief and photo content better.

## 5i. A cheaper fast end, and the price ceiling

At s1, 1b314b1 is cheaper than any TP option on heavy tiles (ign-slopes glacier q60: 211 M instructions
against 245 M for TP's cheap search). Instrumenting both encoders shows the same search settings but 998
against 1,665 leaf evaluations: at s1 the baseline stops 16x16 -> 8x8 split trials by a work price
(`split_work_price` 10.8, `lossy_cutback` 1), which TP had turned off.

- **Tried: cheap search with a 16x16 / 32x32 minimum partition** as two more options, calibrated like
  the others (forced encodes on all 275 tiles) and priced by mu per block. 16x16: 188 M on that tile,
  below the baseline. Offline they are on the per-tile hull in 821 and 1,879 of 1,925 cells, but their
  rate change ranges from -1.5 % (nve-steep, 32x32, at -33 % work) to +74 % (kv-grey). Held out:

  | variant | mean | cells > 1 % | s1 |
  |---|---|---|---|
  | both options | +0.21 % | 157 | +1.36 % |
  | 16x16 only | -0.22 % | 89 | -0.30 % |
  | both + loss loop + ceiling 2 octaves | -0.13 % | 117 | -0.16 % |
  | ceiling 2 octaves alone (kept) | **-0.33 %** | **73** | -0.64 % |

  At s >= 0.9 TP sits at its price ceiling, which under one octave accepts 1 % of bytes for 2 % of work.
  With the new options that trade is available, and it is too generous against a baseline whose curve is
  flat there (otm-city: +4.7 % bytes for -9.5 % work). A loss loop (sigma for options that cost bytes,
  measured on the leaves the dither places between them and the reference) did not change it: no block
  was marginal, and the model was right about the trade; the exchange rate was wrong. Not kept.
- **Kept: the price ceiling two octaves below the 1 %-for-1 % point** (1 % of bytes for 4 % of work).
  On the current options it is a small gain everywhere: s0.75 -0.15 -> -0.19 %, s0.81 +0.10 -> +0.05 %,
  ch-winter 8 -> 6 cells, ign-slopes 6 -> 5, ign-ortho 1 -> 0. Effort at s1 +1.7 % (CV 0.53).
- **Tried: CfL residual reuse** (`ucs = 85`, as in 1b314b1's cheap floor) as two more options, the cheap
  search and ladder c0 with reuse. Forced on the cheap search it is nearly free where effort is high
  (ign-slopes -0.15 % bytes at -19 % counted work, nve-steep 0 % at -23 %) and poor on photos (+1 % at
  -2 %). The counters overstate its saving 1.5-2x against instructions (ign-slopes glacier q60: -17 %
  counted, -12 % instructions), so the model buys it where it does not pay. Held out: mean -0.30 %, 82
  cells > 1 % (ign-slopes 5 -> 3, s1 CV 0.53 -> 0.51; kartverket 6 -> 8, Kodak +0.11 -> +0.26 %). Not
  kept; worth retrying after refitting the work weights on encodes that include it.

## 5j. Work weights fitted on instruction counts

The CfL experiment showed the work counters overstating a saving 1.5-2x. Measured directly (callgrind
instruction counts and counters for the 16 live options, 52 calibration tiles, none held out, q40/60/80;
`results/wkir_raw.jsonl.gz`), the CPU-time weights were biased by configuration and by layer:

- full searches (options 102, 126, 127, 130) over-counted about 10 % against the cheap reference, the
  c0 ladder under-counted 4-6 %;
- instructions per work unit from 113 (ign-slopes) to 140 (bas), so equal work budgets were unequal
  effort.

`TP_FIT_TARGET=ir fit_work.py` refits the weights on instruction counts. On tiles outside the fit:
error per encode 9.6 % -> 2.8 % rms (p95 17.3 % -> 5.4 %), worst/best configuration bias 1.175 ->
1.031x. Tables refitted; budgets converted to the new units (the previous speed axis). Held out against
1b314b1:

| | 799f932 | IR weights |
|---|---|---|
| mean over all cells | -0.33 % | **-0.37 %** |
| cells > 1 % / > 2 % / > 3 % | 73 | **71** / 18 / 4 |
| tiles no worse | 75.9 % | 76.2 % |
| s0.81 / s0.9 / s1 | +0.05 / -0.11 / -0.64 | +0.02 / -0.19 / **-0.87** |

Best layers: otm 2 -> 0 cells, ch-relief 10 -> 7, bas 11 -> 8; kv-grey 12 -> 14. Effort at s0.5 is
4 % lower in instructions (285 against 297 ms-IR) for the same budget, since the units changed; s1 CV
0.54. The weights now follow instruction counts rather than CPU time: still deterministic and
machine-independent, and the yardstick of this benchmark; the wall-clock column (section 1) predates
them.

CfL reuse retried with these weights (same two options, refitted): mean -0.27 %, 94 cells > 1 %, s1
CV 0.51. It still helps where effort is high (ign-slopes 5 -> 3 cells, s1 -0.89 %) and still loses on
photographs (Kodak +0.08 -> +0.64 %, ch-winter 6 -> 16 cells): the linear content model does not separate
the blocks where skipping the DC trial is free. Not kept.

## 5k. Per-option savings loop

The savings correction sigma was pooled over all options. Now each option o has its own sigma_o: its
realised over modelled saving on the marginal leaves that ran it (phi from the reference leaves as
before), with the pooled sigma as a prior worth an eighth of a superblock's bytes, clamped to an octave
either way. Block decisions and the controller's plan weight option o's rate change by rho x sigma_o, so
an option the model over-sells on a tile loses its share within that tile while the others keep theirs.

Held out against 1b314b1: mean -0.36 % (105eb87: -0.37 %), cells > 1 % 72 (71), > 2 % 17 (18), > 3 % 4
(4), tiles no worse 76.4 % (76.2 %). Neutral: few leaves are marginal per option within one tile, so
most sigma_o stay near the pooled value. Kept, at no measurable cost.

**Correction: in the current build the savings loop is nearly inactive.** A trace of kv-grey city (q50,
s0.7) shows no leaf tallied at all: 11 of about 500 block decisions are marginal under the definition
above (reference wins at the dearest dithered price), and those are blocks that are then split, while
only leaves are tallied. sigma and every sigma_o stay at 1, so both "neutral" results above measure an
idle loop. (Section 5's traces, sigma about 1.2 on kv-grey, date from builds with fewer options taking
over from the reference.) Made active, by counting a block as marginal when the dither decides between
any two options and tallying the bits of the outermost marginal block's whole subtree (a partition
option's saving lies in its children), sigma moves (0.5 at s0.7, 1.66 at s0.9 on that tile) but does not
pay:

| variant | screen, 119 tiles | held out vs 1b314b1 |
|---|---|---|
| committed (idle loop) | reference | -0.36 %, 72 cells > 1 % |
| active, prior an eighth of a superblock | +0.064 %, 88 worse / 44 better | |
| active, prior half a superblock, clamp half an octave | +0.026 %, 52 / 29 | -0.33 %, 80 cells |

The model's mean savings are about right, and per-tile groups (a few thousand bytes) are too small to
measure a 1-2 % misorder, so a live correction mostly adds noise. **Criterion 5 is therefore met for
cost and rate (beta, rho), but not for savings: the savings loop exists, and works when made active,
but an active one is worse than none on these tiles.**

## 5l. Offline gate for a log-space, per-block curve model

Question: would a nonlinear model, fitted the way the encoder applies it, choose better options?
The candidate puts each option's log rate ratio and log work ratio, relative to the cheap search,
as a sum of monotone piecewise-linear curves in log2(1 + 16·x) over the nine per-pixel features
(knots at 1, 2, 4, 6). The tile prediction is the rate-weighted sum of the 64 32×32 cell
predictions, the same aggregation the encoder would use. Script: `logmodel_gate.py`, data from
471 calibration tiles: 325 to train, 146 held out by hash. Layers are weighted equally. The
measure is regret: the realised cost of the chosen option over the best of the 16 options, at
relative work prices 1/32 to 1/4.

| model | held out | in-sample |
|---|---|---|
| A: linear on tile means (current form) | 1.23 % | 1.08 % |
| D: curves on tile means | 1.11–1.17 % | 0.94 % |
| C: curves per cell, summed | 1.12–1.15 % | 0.93 % |

The ranges cover ridge strengths 1e-3 to 3e-2. On held-out tiles the curves remove about 0.1
point of the 1.23 % regret, less than the earlier nonlinear terms gained offline (§5h), and
those did not carry over to the encoder. Even fitted to the test tiles themselves, the curves
leave 0.93 % regret. So most of the regret is information the features do not carry, not a
wrong functional form. Not wired into the encoder.

## 5m. Measured split stop

The baseline's fast end has a rule TP lacked. A block skips its split trial when its own coded cost,
known once it has been evaluated unsplit, is too small to repay the trial. That is the measured,
per-block signal §5l found missing. TP now prices the rule with its own μ, at every depth from 64×64
down to 8×8. The saving a split can still buy is taken as a share of the block's coded cost
jn/(8λ) bytes. The trial's work is taken as a multiple of the work counted while the block was
evaluated. The split is tried only when ρ × share × jn/(8λ) > μ × multiple × own work. The only knob
is share/multiple (`TP_SPLIT_RETURN_Q16`). Everything else is measured on the block, and the
comparison is integer.

| share / multiple | screen vs 66c3e7e (119 tiles) | held out vs 1b314b1 | cells >1 % |
|---|---|---|---|
| none (66c3e7e) | 0 | −0.36 % | 72 |
| 1 | −0.01 % | | |
| 1/4 | −0.03 % | | |
| 1/8 | | −0.40 % | 70 |
| 1/16 (kept) | −0.39 % | −0.43 % | 67 |

Per baseline speed, at 1/16: s0.3 −0.62, s0.5 −0.62, s0.56 −0.32, s0.6 −0.46, s0.65 −0.51,
s0.75 −0.24, s0.81 +0.03, s0.9 −0.22, s1 −0.89 %. Per layer (mean, cells >1 % of 54): bas −2.69/11,
ch-relief −0.25/7, ch-winter −0.13/6, ign −0.67/4, ign-ortho −0.30/0, ign-slopes −0.45/2,
kartverket −0.19/6, kodak +0.06/4, kv-grey +0.47/14, ngi −0.29/0, nve-steep −1.28/0, otm +0.01/4,
swisstopo +0.16/4. Effort at s1 is 122 M instructions with a CV of 0.54, against the baseline's 126 M
and 0.46. The full report is in `results/instructions_vs_1b314b1.txt`.

## 5n. Fitted split rule

§5m used one saving share for every block. The per-layer screens disagreed sharply on it: nve-steep
wanted far more stops, while bas, ngi and otm wanted fewer. So the share is now fitted per block.

**Data.** A `TP_SPLIT_LOG` build runs the full split search (no stop) on the 471 calibration tiles at
q40/60/80 and s0.5/0.9. For every split decision it logs the block's features, its coded cost C, its
own work W, the realised saving G = max(0, C − cost split) and the split trial's work Ws: 319,000
decisions in all.

**Fit.** `fit_split.py` fits two Poisson regressions with log link, E[G] = C·exp(a·x) and
E[Ws] = W·exp(b·x). The exposures are the block's measured cost and work. x holds log2(1 + 16·feature
per pixel) for the nine features, the depth, the quality and log2 of the cost per pixel. The runtime
rule is one integer dot product in sixteenths of an octave (`three_price_split.inc`), followed by the
existing exp2:

    try the split  iff  ρ · C · 2^(a−b)·x  >  μ · W

**Offline, tiles held out by quarter.** The measure is the realised Σ(G − λ·Ws) over the splits
tried, against an oracle that tries exactly the splits that pay. In thousands:

| λ (relative) | best constant share | fitted | oracle |
|---|---|---|---|
| ×0.5 | 306 | 354 | 444 |
| ×1 | 205 | 275 | 353 |
| ×2 | 112 | 186 | 254 |
| ×4 | 58 | 90 | 158 |

The fit closes about half the gap from the best constant to the oracle. The largest coefficients
(per sd, on the log ratio) are palette +0.59, cost per pixel +0.63, context +0.39, mixed −0.23,
luma gradient −0.22 and flat −0.19.

**Overall level, screened against §5m (119 tiles).** At +1 octave the mean is −0.33 %, with 30 cells
worse and 153 better. At 0 it is −0.31 %, at +2 −0.29 % and at −1 +0.08 %. +1 is kept
(`TP_SPLIT_BIAS_SIXTEENTHS`). Adding a one-mode child trial band above the stop
(`TP_SPLIT_CHEAP_OCTAVES`, as in the baseline) gives −0.02 % at one octave and −0.06 % at two; that
is not held-out tested yet, and the default stays 0.

**Held out against 1b314b1.** The mean is −0.60 % (§5m: −0.43 %), with 70/702 cells more than 1 %
larger (67). Per baseline speed: s0.3/0.5 −0.76, s0.56 −0.49, s0.6 −0.63, s0.65 −0.66, s0.75 −0.41,
s0.81 −0.21, s0.9 −0.44, s1 −1.05 %. Per layer (mean, cells >1 % of 54): bas −2.79/9,
ch-relief −0.26/7, ch-winter −0.13/6, ign −0.52/7, ign-ortho −0.30/0, ign-slopes −0.51/3,
kartverket −0.25/6, kodak +0.07/4, kv-grey +0.48/14, ngi −0.36/0, nve-steep −3.35/0, otm −0.08/3,
swisstopo +0.18/4.

**Effort.** At s1 the effort CV is 0.58 (baseline 0.46). Without the ign-slopes tiles it is 0.443
against the baseline's 0.459. There TP spends 305 M instructions against 207 M, because μ sits at
the price ceiling: even TP's cheapest search costs more than the s1 budget on those tiles.

## 5o. Savings loop on the split rule, cheap child trials, and the fast-end effort

**Savings loop.** The fit now gives the saving model (share of C) and the work model (multiple of W)
separately (`three_price_split.inc`). Every split that is tried is tallied straight away: its realised
saving max(0, C − cost split) and its realised work, against the two models' predictions. The tile's
running log ratio (realised over predicted saving, less the same for work), damped by n/(n + 16)
over n tallies, corrects the share for the blocks still to come (`SplitLoop`, `TP_SPLIT_LOOP_PRIOR`).
Unlike the option-level σ loop of §5k, this one runs on every tried split, not only on rare marginal
blocks.

Screened against §5n (119 tiles): prior 16 gives −0.07 %, with 50 cells better and 27 worse; 64 gives
−0.05 %, 256 −0.01 %. The loop moves nve-steep −0.5 %, and bas and ngi −0.2 %.

**Cheap child trials.** When the priced saving falls within two octaves above the stop, the children
are searched with one transform mode (the baseline's CheapPartition tier, now priced with μ;
`TP_SPLIT_CHEAP_OCTAVES`).

Held out against 1b314b1:

| build | mean | cells >1 % |
|---|---|---|
| §5n | −0.60 % | 70 |
| + loop | −0.58 % | 66 |
| + loop + cheap band (kept) | −0.61 % | 68 |

For the kept build, per baseline speed: s0.3/0.5 −0.77, s0.56 −0.48, s0.6 −0.64, s0.65 −0.69,
s0.75 −0.44, s0.81 −0.23, s0.9 −0.45, s1 −1.04 %. Per layer (mean, cells >1 % of 54): bas −2.73/9,
ch-relief −0.23/7, ch-winter −0.18/5, ign −0.64/8, ign-ortho −0.29/0, ign-slopes −0.51/3,
kartverket −0.46/2, kodak +0.05/5, kv-grey +0.46/13, ngi −0.47/1, nve-steep −2.95/0, otm −0.14/2,
swisstopo +0.16/6.

**Fast-end effort, not kept.** At s ≥ 0.8 the budget is out of reach on almost every tile: 236 k units
at s1, against a median spend of 835 k. So μ sits at the price ceiling R/(4W), and effort follows
content. That raises the s1 CV to 0.58 against the baseline's 0.46. Without the ign-slopes tiles the
CV is 0.443 against 0.459: those tiles alone cause the excess, spending 2.5 M units at the ceiling,
2.6× the mean.

Three ways of making the budget bind were tried, measured as the work-counter CV at s1 on the
held-out tiles:

- **No ceiling.** The CV falls to 0.48 (from 0.63), but held out the result is +2.2 % with 183 cells
  over 1 %: kartverket +12.7 %, kv-grey +7.5 %, s1 +11.6 %.
- **The ceiling kept until the tile's modelled work passes k × its budget, then μ raised just far
  enough.** At k = 5 the CV is 0.44, but kartverket costs +39 % bytes for −18 % work, otm +18 % and
  ngi +17 %. Above the ceiling the split rule stops nearly every split on line art.
- **The same, with the split rule held at the ceiling price.** kartverket is still +17.5 % bytes, now
  with +9 % work: the option model does not price trades above the ceiling well either.

At matched mean time, bytes are minimised by a common price, not by equal effort per tile. Squeezing
the heavy tiles to the baseline's spread costs far more in bytes than it gains, so none of these was
kept.

## 5p. The price ceiling from realised rate and work

The ceiling μ ≤ R/(4W) used the model's prior R and W for the tile. On ign-slopes the ratio of predicted
to actual bytes is 7–10, against about 16 on every other layer, so the model under-predicts the rate
and sets the ceiling too low. Those tiles then buy work at a relative price no other tile pays: at s1
they spend 2.6× the mean.

The ceiling is now re-solved after every superblock as ceiling₀ · ρ/β. Here ρ is the realised over the
modelled bytes and β the realised over the modelled work, both from the existing loops
(`TP_CEILING_LOOP`). The cost is one bisection per superblock.

On the work-counter proxy at q80, s1, ign-slopes tiles spend 12–16 % less work for 3.7–3.9 % more bytes
(about the 1-to-4 trade the ceiling stands for), and nve-steep 12–17 % less work for 0–0.8 % fewer
bytes. Other tiles change little.

Held out against 1b314b1:

| | 0cd36bb | closed-loop ceiling (kept) |
|---|---|---|
| mean | −0.61 % | −0.61 % |
| cells >1 % (57 distinct: in 1b314b1, s0.3 and s0.5 are the same encode) | 68 | 68 |
| s1: mean M instructions, CV | 125.0, 0.58 | 121.9, 0.56 |
| s0.9: mean M instructions, CV | 129.6, 0.59 | 126.6, 0.57 |
| s0.5: mean M instructions, CV | 285.3, 0.21 | 284.0, 0.21 |

At s1 and s0.5, 1b314b1 has a CV of 0.46 at 126 and 438 M instructions.

Per baseline speed: s0.3/0.5 −0.77, s0.56 −0.49, s0.6 −0.66, s0.65 −0.69, s0.75 −0.42, s0.81 −0.21,
s0.9 −0.45, s1 −1.05 %. Per layer (mean, cells >1 % of 54): bas −2.82/9, ch-relief −0.23/7,
ch-winter −0.15/5, ign −0.66/8, ign-ortho −0.29/0, ign-slopes −0.27/4, kartverket −0.49/2,
kodak +0.05/5, kv-grey +0.47/13, ngi −0.56/0, nve-steep −3.07/0, otm −0.13/2, swisstopo +0.16/6.

**Regressed cells and their causes.**

| group | cells | cause |
|---|---|---|
| kv-grey, s0.75–0.9 | 13 | Decision regret on line art: deeper partition search is under-priced. |
| bas, s0.81–1 | 10 | 1b314b1's s0.9 is an unusually efficient point on bas. |
| 1b314b1's slowest setting (s0.3 = s0.5) | 11 | Counted twice. On ign-slopes the baseline runs past TP's slowest setting. |
| photo-like layers at q40–60, s0.6–0.9 | 19 | Not diagnosed. |
| singletons | 4 | Barely over 1 %. |

## 5q. Fast-end effort: the heavy-tile tilt, and what did not work

The goal is fast-end effort spread roughly level with 1b314b1 at little compression cost.

**Uniform tightening, not kept.** One octave less ceiling (TP_CEILING_OCTAVES 1), held out: s1 CV 0.51,
−0.57 %, 75 cells. It costs kv-grey +0.2 points and ign-slopes +0.4 for a CV gain spread across every
tile.

**Heavy-tile tilt, kept.** Once the budget is out of reach, the tile's projected work is used + β × the
modelled work at the ceiling. For every octave that projection runs past 2 × the speed's budget, the
ceiling rises by one octave (`TP_HEAVY_TILT_Q16`, `TP_HEAVY_REFERENCE`). The reference is the speed's
whole budget, before the alpha frame: on ign-slopes the tile budget left after alpha is negative. The
tilt is continuous and nil for tiles within the reference.

On the work-counter proxy at s ≥ 0.9, only ign-slopes (+2.6 % bytes for −12 % work), kartverket (+1.9 %)
and ngi (+0.8 %) pay noticeably. A tilt of 2 cuts the CV further but costs kartverket +5.6 to +13.7 %.

Held out against 1b314b1:

| | §5p | tilt 1, reference 3 | tilt 1, reference 2 (kept) |
|---|---|---|---|
| mean | −0.61 % | −0.58 % | −0.60 % |
| cells >1 % | 68 | 76 | 75 |
| s1: M instructions, CV | 121.9, 0.56 | 116.9, 0.49 | 114.9, 0.49 |
| s0.9: CV | 0.57 | 0.54 | 0.51 |
| s0.85: CV | | 0.50 | 0.48 |

1b314b1 has a CV of 0.46 at s1 and 0.47 at s0.9. For the kept build, per baseline speed: s0.3/0.5
−0.82, s0.56 −0.54, s0.6 −0.70, s0.65 −0.74, s0.75 −0.46, s0.81 −0.25, s0.9 −0.50, s1 −0.60 %. Per
layer (mean, cells >1 % of 54): bas −2.96/8, ch-relief −0.24/7, ch-winter +0.30/9, ign −0.63/9,
ign-ortho −0.29/0, ign-slopes −0.02/6, kartverket −0.49/2, kodak +0.07/6, kv-grey +0.48/13,
ngi −0.56/0, nve-steep −3.66/0, otm −0.13/2, swisstopo +0.28/7. WASM is 253,079 B (106,812 gzip),
identical to native on 72/72 encodes.

**Randomised exploration for the option-level savings loop, not kept.** A hashed 1/2^k of the blocks
took the reference or its best alternative by coin flip, so that the σ loop could compare unbiased
groups. Screened against §5p: k = 5 gives +0.26 %, k = 4 +0.62 % and k = 3 +2.2 %. A forced reference
on a block where the alternative saves 20 % (kv-grey) costs far more than the better estimate returns.

**The kv-grey offset is not in the features, measured or not.** Across the calibration tiles, the error
shared by every option against the reference has a standard deviation of 0.056, a quarter of it
between layers. kv-grey sits at −0.050 (every option saves about 5 points more than modelled against
the cheap search), bas at +0.068 and nve-steep at +0.071. Log and linear content features explain 30 %
of it held out. Adding the reference encode's realised bytes per pixel explains 34 %, and its
correlation with the error is −0.07. So a parent-cost option model would not close kv-grey, and it was
not built.

## 5r. Interaction terms in the option model (offline gain, not carried over)

Question: do the photo-layer and low-quality option mis-predictions come from the linear form? Per-option
residuals at q35-55 are option- and layer-specific (Kodak options 0/1 under-predicted by 4-5 points,
option 98 over-predicted by about 5; ign-ortho over-predicted by 5-8). Pairwise products of the log
features u_i = log2(1 + 16 x_i) explain 30-45 % of their held-out variance, linear terms 2-18 %.

Offline gate (`pairs_gate.py`, 471 calibration tiles, 146 held out, regret over the per-tile oracle at
relative work prices 1/32-1/4). The model is the encoder's form: option fractions linear in (1, x, u, pairs)
per 32x32 cell, summed by each cell's modelled reference share, so the fit is one ridge per option.

| basis | held out |
|---|---|
| linear in x (current form) | 1.24 % |
| + u | 1.14 % |
| + u + squares | 1.16 % |
| + u + 8 pairs | 0.96 % |
| + u + 16 pairs | 0.92 % |
| + u + all 45 pairs | 0.87 % |

With 16 pairs: Kodak 1.33 -> 0.51, bas 1.04 -> 0.46, otm 2.01 -> 0.95, ch-winter 1.10 -> 0.65.

In the encoder (25 extra terms per block, Q32 integer, log2_16 logs, quality interpolated), screened
against the current build on 119 extension tiles at matched work:

| variant | mean | worst layers |
|---|---|---|
| rate and work refit, z per block | +0.25 % | ign-slopes +1.75, nve-steep +1.15 |
| z from the enclosing 32x32 block | +0.22 % | ign-slopes +1.61, nve-steep +1.11 |
| rate refit only, linear work model kept | +0.04 % | nve-steep +0.66, ign-slopes +0.35; otm -0.39 |

Most of the loss is in the work refit: it moves the effort the controller buys on grey and slope
layers. The rate side is neutral in the encoder despite the offline gain. This is the third time a
regret gain from tile-level forced encodes (§5h, §5l) has not carried over. Those encodes force one option
on every block, but in the encoder the options mix, blocks interact through contexts and the
partition, and the controller's loops already absorb a tile's common-mode error. Not adopted.
The encoder diff and calibrate_pairs.py are kept out of the tree.

**All-leaf option savings loop, not kept.** The per-option correction σ_o from §5k, fed by every coded
leaf instead of the dither-marginal ones: more evidence, but the leaves that run option o are the
content the model sends to o, so the comparison against the reference leaves is confounded by
content. Screened against the current build on 119 tiles at matched work:

| prior | mean | cells worse / better > 1 % | worst layer |
|---|---|---|---|
| an eighth of a superblock's bytes | +0.26 % | 253 / 115 | ign-slopes +1.29 |
| a whole superblock's bytes | +0.19 % | 197 / 116 | ign-slopes +1.14 |

So the option level now has four failed estimators: marginal leaves (idle), marginal subtrees (+0.03 to
+0.06 %), randomised exploration (+0.26 % or worse) and all leaves (+0.19 % or worse). The savings
loops that do pay are the tile's pooled rate and work loops (ρ, β), the split savings loop (§5o, on
every tried split, where the stop and split outcomes are both measured on the same block) and the
closed-loop ceiling (§5p). For options there is no counterfactual within a tile: a block codes one
option, and any group comparison is either too small or confounded.

**More options, not kept.** `calibrate.py` with `TP_OPTIONS=24` or `32` (next configurations by hull
frequency; on the photo tiles no single missing configuration stands out) and `max_options` raised to
match, budgets unchanged:

| options | screen, 119 tiles | instructions per work unit, s1 / s0.5 | held out vs 1b314b1 |
|---|---|---|---|
| 16 (current) | reference | reference | −0.60 %, 75 cells |
| 24 | −0.06 %, 32 worse / 61 better | +1.4 % / +0.9 % | −0.55 %, 85 cells |
| 32 | −0.08 %, 47 / 88 | +2.5 % / +1.6 % | not run |

The screen counts work, not the per-block decision loop, which grows with the option count; on real
instructions the gain is gone (ch-winter 9 -> 13 cells, kv-grey 13 -> 15).

**A minimal search below the cheapest option, not kept.** At s1 both encoders spend over 40 % of their
instructions in `code_plane`, called from the leaf evaluation for every luma and chroma trial (Kodak,
two tiles: 153 M of 351 M in TP, 155 M of 365 M in the baseline), so a cheaper search has to cut trials.
Configuration 131 was the cheap search with one SAD-ranked luma trial and no forced modes, encoded
forced on the 275 calibration tiles at the seven quality grid points and compared with the cheap reference
(configuration 128):

| layers | work | equivalent bytes |
|---|---|---|
| ch-relief, ch-winter, swisstopo | −16 to −19 % | +2.4 to +4.6 % |
| ign-ortho | −14 % | +10.5 % |
| bas, kartverket, kv-grey, nve-steep, ign-slopes | +15 to +74 % | +3.3 to −17 % |
| ign, ngi, otm | unchanged | unchanged |

On photographs that is 0.2–0.7 % bytes per 1 % work, no better than the trades the fast end's price
ceiling already refuses. On maps, dropping the forced modes sends the search down longer paths. Not
calibrated further.

## 5s. Where the photo losses come from: selection, not search

Two Kodak calibration tiles (kodim14, kodim19) at q50, all 131 configurations forced on the whole tile and
the baseline at its speeds, all on instruction counts (startup and warm-up subtracted per binary):

| baseline speed | best forced configuration, time-shared, at the baseline's instructions | TP as encoded |
|---|---|---|
| 0.9 | −0.86 % / −0.52 % | +0.75 % / +1.28 % |
| 0.81 | +0.03 % / −1.00 % | +2.78 % / +0.93 % |
| 0.75 | −0.41 % / −1.19 % | +1.88 % / +0.75 % |
| 0.65 | −1.67 % / −3.15 % | −1.05 % / −1.38 % |
| 0.56 | −0.94 % / −2.12 % | −0.47 % / −0.93 % |

TP's own search space beats the baseline at every speed it reaches; TP's encodes trail that by 2-3 % at
s0.75-0.9. The cause is the model: on kodim14 configuration 8 (chroma level 1, one of the 16 options)
saves 4.6 % for +42 % work, the model predicts −0.5 to −1.1 % at the same work. Across the calibration set
the error is shared by all options of a layer, in-sample: every richer option saves 2.4-4.6 points more
than modelled on Kodak and 4.4-6.5 on kv-grey, 2-6.5 points less on bas. The features do not carry it (§5q).

**A measured savings probe, not kept.** On a hashed share of the 32x32 blocks that run an option other than
the reference, the block was first evaluated with the reference, then with its own option (whose result
it keeps); the leaf's realised saving (J_ref − J_own)/(8λ) against the model's prediction set one σ for
all options. Unlike the leaf tallies of §5k this compares the same block both ways. It still fails: the
32x32 leaf's saving is not the option's saving once the block is partitioned and coded. On ign and kv-grey
leaf savings are 3-7x the prediction, on Kodak they scatter around it (σ 0.5-1.5 between tiles), so σ
moves the wrong way as often as the right one. Screen at 1 in 4 blocks: +0.24 %, 215 worse / 58 better.

**Option savings steered by the split loop, not kept.** The split savings loop measures, on the same
blocks and on final coded results, how far a split's saving departs from its model. Its realised over
modelled split saving (q45/65, s0.7, six calibration tiles per layer) runs against the option error:
Kodak 0.46 and kv-grey 0.71 (options save more than modelled), bas 1.61, swisstopo 1.82, ch-winter 2.21
(options save less); nve-steep 0.56 is the exception. Used as the option savings correction,
σ = (split ratio)^−γ damped by the number of split trials: γ = 1 screens +0.085 % (81 worse / 31 better;
ign-slopes +0.91 %, kv-grey −0.06 %, ch-winter −0.05 %). The relation holds between layers but is too noisy
within one tile to steer its options.

### 5t. Superblock savings probe (not kept)

The probe measures the per-tile common-mode savings error from §5s without the confounding in the leaf probe. On one probed superblock per tile (or two: indices 0 and 5), the encoder codes the whole partition tree twice. The first pass forces the reference on every block. The second uses the model's own choices, and the encoder keeps that pass. The realised saving is the difference in final RD cost, (J_ref − J_own)/(8λ). The modelled saving at the planned price is −Σ dr[c][option(c, μ)]. Their ratio, shrunk toward 1 with a prior of prior_bytes/1024 and clamped to [0.5, 2], becomes σ for every option.

With the knob off (`TP_SB_PROBE=0`), the output is byte-identical to the current encoder (four.txt). Screen results at matched work, against the current encoder:

| variant | screen mean | cells >1 % worse / better | Kodak (2 tiles) |
|---|---|---|---|
| 1 probe/tile | +0.165 % | 188 / 143 of 1785 | +0.38 % |
| 2 probes/tile | +0.426 % | 404 / 131 of 1785 | – |

Cost model: the probe re-codes a superblock, and that work is charged at matched effort. A single superblock's measurement is too noisy to steer the rest of the tile, so the correction does not repay its own work, not even on Kodak, where §5s found the 2–3 % gap. The diff is parked in the scratchpad and is not committed.

**Why every common-mode savings loop has failed.** The same probe with the correction disabled (prior
×1024, σ ≈ 1) screens +0.166 % (Kodak +0.36 %); with it, +0.165 % (Kodak +0.38 %). The correction is
worth nothing, even measured without confounding. This is structural: scaling every option's saving by
one σ is the same as scaling μ by 1/σ, and μ is re-solved each superblock to meet the budget. While the
budget binds, a common-mode σ cannot change which options are chosen. It matters only where the price
ceiling or the work premium binds. That explains §5k, the leaf probe, the split-loop steering and this
probe. What can move selection is the error *between* options, such as configuration 8 on kodim14
(saves 4.6 %, modelled 0.5–1.1 %).

**A free savings measurement is not available.** A loop on the errors between options needs each option's
realised saving. A block running a richer option would give the saving of a cheaper one for free if the
cheaper option's candidates were a subset of the richer one's (track the best J within the subset). The
ladder is not nested that way: levels turn some trials off as others turn on (`uvp` 1→0, `ucs` 90→0,
`pscr` 1→0 with `uvd`, `cfr` 0→1), and `txs` runs 0, 3, 2, 2 (`search_groups.hpp`). The cheaper option's
result needs a re-run, which is the probe of §5s/§5t.

### 5u. What remains of the Kodak gap: tile-level option ranking

Two checks locate the 2–3 % gap from §5s.

- **Not mixing or spillover.** Coupling κ = 2 and κ = 8 (from 0.5) change the two screen Kodak tiles by
  +0.00 % at every speed. At κ = 0.5 the blocks of a Kodak tile already take one option.
- **Ranking at tile level.** Held out (two-fold by tile hash), the shipped model's tile choice costs this
  much over the per-tile best of the 16 options, in R_eq + μW, at prices 1, 0.3, 0.1 and 0.03 × the
  median R/W (`model_analysis/layer_regret.py`):

| layer | regret % | rms of option errors after the common mode (pts) |
|---|---|---|
| bas | 2.07 1.49 1.44 2.55 | 3.87 |
| ch-relief | 0.00 0.56 0.59 0.77 | 1.34 |
| ch-winter | 0.63 0.82 0.95 1.21 | 2.05 |
| ign | 1.91 0.64 0.47 2.30 | 2.26 |
| ign-ortho | 0.00 0.24 0.68 1.42 | 2.82 |
| ign-slopes | 0.31 0.83 1.59 0.91 | 0.94 |
| kartverket | 1.98 1.21 0.90 2.63 | 2.35 |
| kodak (calibration images) | 0.87 0.72 1.19 1.82 | 2.43 |
| kv-grey | 0.96 0.25 1.31 2.20 | 2.66 |
| ngi | 1.37 0.09 0.30 1.51 | 1.52 |
| nve-steep | 4.03 2.18 1.21 2.94 | 3.09 |
| otm | 1.09 0.76 1.21 1.92 | 1.97 |
| swisstopo | 1.55 0.65 1.07 1.53 | 2.06 |

The relative errors between options are 2–4 points per tile, and their layer means are within ±1.6
points. They are tile-specific, not a layer bias that a feature or a layer-wide correction could remove.
§5r's interaction terms cut this regret offline (1.24 → 0.92 %) but did not carry over to encodes. The
remaining Kodak gap is the ranking regret of a 9-feature linear model with 12 photographic calibration
images. Measuring the ranking at runtime would mean trying the options, and §5k, §5s and §5t show that
costs more than it returns.

**Nonparametric correction, offline.** The tile-level option errors are not predictable from content even
without a parametric form. For each held-out tile, the mean per-option residual of its k nearest training
tiles (standardised log per-pixel features) was added to every option's modelled change, at a runtime
cost of one lookup per tile (`model_analysis/knn_regret.py`). Mean held-out regret over five prices and
seven qualities: k = 0 (the shipped model) 1.284 %, k = 3 1.357 %, 5 1.379 %, 10 1.291 %, 20 1.259 %,
40 1.300 %. Neighbours in feature space do not share option errors, so no content model of this kind can
remove them. Not taken to the encoder.

### 5v. The fast end: TP's floor against the baseline's s1, and the minimal search as an option (not kept)

**Effort at matched mean effort.** The same speed label is not the same effort: TP at s1 spends 114.9 M
instructions on average, the baseline 126.2 M. `evaluate.py` now also prints the CV across tiles at matched
mean effort, with TP interpolated between its speeds (held out, kept build):

| baseline speed | mean M instr. | CV baseline / TP |
|---|---|---|
| 0.3, 0.5 | 437.6 | 0.46 / 0.29 |
| 0.56 | 393.4 | 0.34 / 0.26 |
| 0.6 | 358.4 | 0.30 / 0.24 |
| 0.65 | 311.4 | 0.28 / 0.22 |
| 0.75 | 215.1 | 0.31 / 0.22 |
| 0.81 | 180.4 | 0.37 / 0.29 |
| 0.9 | 152.5 | 0.47 / 0.38 |
| 1 | 126.2 | 0.46 / 0.50 |

At equal mean effort, TP's effort is more uniform than the baseline's at every speed except the fastest.
The interleaved wall-clock run (bm7) shows the same pattern in CPU ms, baseline / TP CV at matched mean:
0.52/0.32 (s0.3–0.5), 0.38/0.29, 0.36/0.28, 0.36/0.27, 0.45/0.33, 0.52/0.40, 0.63/0.51, and 0.54/0.62 at s1.

Closing the fastest point (0.50 against 0.46) means cutting the heavy tiles' work further. A stronger
heavy-tile tilt does that at a price. Screened against the kept build: 1.5 octaves per octave of excess
(`TP_HEAVY_TILT_Q16=98304`) gives +0.22 % overall and +1.00 % at s1 (ign-slopes +1.24 %, kartverket
+0.65 %), 91 cells worse, none better. 2 octaves gives +0.56 % overall and +2.52 % at s1, 145 cells worse.
Matched-time compression comes first and effort constancy is pursued only where it is cheap, so the tilt
stays at 1.

**Where the fastest point's spread comes from.** In wall-clock ms at s1, the layer explains 60 % of TP's
variance across encodes (baseline 44 %) and quality about 10 %. The baseline's s1 also runs from 4.5 to
45 ms. At matched mean (10.2 ms) the standard deviation is 5.5 ms for the baseline and 6.4 ms for TP. The
tile budget at s1 is 0.24 M work units, below every tile's floor: ign-slopes tiles spend 1.8–3.1 M at q60–90.
Their lossless alpha frame alone takes 0.4–0.7 M (0.4–1.25 M at s0.5), and the colour frame's cheapest
search the rest. Cutting the alpha frame's search allowance (`alpha_search_budget`) to half or to nothing
saves 3 % of ign-slopes work at s1 for +0.3 to +0.4 % bytes, and changes nothing at s0.8 or s0.5. The alpha
cost is the lossless alpha search's floor, not optional work. (The benchmarks code alpha losslessly. Lossy
alpha frames are outside the three-price path, so they do not explain this spread.)

**The floor.** TP's per-layer losses at s1 are mostly `<` cells: on ch-winter, ign-slopes, swisstopo and
part of Kodak, the baseline's s1 is faster than TP's fastest point. At q60 on 17 such tiles, forced
configuration 128 (TP's cheapest option) matches the baseline's s1 in bytes and CPU time. TP's own s1
encode is 5–10 % slower than 128 for small byte gains. The minimal search (configuration 131) is 16–22 %
cheaper in CPU time and work on ch-winter, swisstopo and Kodak, for +1–2 % bytes. The work counters agree
with CPU time to within 4 points. On ign-slopes it is the same encode as 128.

**131 as a per-block option.** 131 forced on all 275 calibration tiles and 7 qualities (re-scored), then
recalibrated: it enters the 16 options as the third most frequent hull vertex, displacing 130. Screened
at matched work against the kept build: mean +0.36 %, 202 cells worse and 26 better of 1785, s1 +0.84 %;
Kodak −0.08 %. The model ranks 131 badly because its work change depends on content in a way the linear
relative-change model does not capture: −20 % on photographs and coloured maps, +15 to +74 % on line maps
(§5r). Not kept; the diff is parked in the scratchpad.

### 5w. More photographic calibration data (not kept)

The calibration set held 12 Kodak tiles (the centre crop of kodim13–24); the held-out Kodak tiles are
kodim01. 22 more crops (0_0 and 256_256 of kodim02–12) were encoded with all 131 configurations forced at
the seven quality grid points (2 min 22 s on 4 cores) and added. Forced encodes reproduce the existing
calibration bytes exactly. The option set barely moves (130 and 64 swap places) and held-out regret is
unchanged within ±0.2 points.

Screened against the kept build, budgets unchanged: maps +0.028 % (70 worse / 70 better of 1785); the
two Kodak screen tiles −0.05 %; all six kodim01 crops at six qualities +0.011 % (2 of 180 cells worse).
The Kodak ranking regret of §5u does not come from too few photographs in calibration.

### 5x. Preset mix against frame-level ramps: the swap test (not kept)

**Question.** The baseline beats TP on kv-grey city at q50 by 0.7 to 1.3 % at s0.81 to s0.75. The baseline
differs in two places:
- **Frame-level ramps.** Coefficient search, split probes and chroma angle trials follow `*speed` in the
  baseline. TP pins them at their full values.
- **Per-block search.** The baseline mixes presets per block; TP takes the per-block argmin.

**Variants.**
- **A:** the baseline with its three frame-level ramps pinned at TP's value (`ABL_FRAME_FIXED`).
- **B:** TP with the ramps following the speed (`TP_FRAME_RAMP_FOLLOWS_SPEED`, diff in
  `model_analysis/frame_ramp_swap.diff`).

**Setup.** Both kv-grey tiles, q50, 3 reps, interleaved by variant. Each column gives % equivalent bytes
(k = 0.08) at the baseline's CPU time; negative means smaller than the baseline. Script:
`model_analysis/frame_ramp_swap.py`.

| tile | variant | s0.9 | s0.81 | s0.75 | s0.65 | s0.6 | s0.56 | s0.5 |
|---|---|---|---|---|---|---|---|---|
| city | A | +2.0 | +0.1 | +0.1 | +0.0 | −0.0 | −0.1 | −0.6 |
| city | TP | +2.5 | +0.7 | +1.3 | +0.6 | +0.3 | −0.0 | +0.0 |
| city | B | +2.6 | +0.7 | +1.3 | +0.5 | +0.2 | −0.1 | −0.0 |
| coast | A | +0.1 | −0.0 | −0.0 | −0.0 | −0.7 | +0.0 | −1.2 |
| coast | TP | −1.7 | −1.5 | −1.3 | −0.9 | −0.9 | −0.3 | −2.7 |
| coast | B | −1.5 | −1.3 | −1.1 | −0.8 | −0.8 | −0.1 | −2.5 |

**Reading.**
- **Inert below 0.78.** The ramps only vary between speed 0.78 and 0.88. Below 0.78 they are fully on in
  both encoders. At s0.81 to s0.5, A gives the same bytes as the baseline at the same speed.
- **TP unchanged.** Letting TP's ramps follow the speed changes it by at most 0.2 points.
- **Above 0.78.** Pinning the ramps on costs the baseline time at s0.9 (9.2 ms to 10.3 ms on city) and
  buys only 0.8 % bytes. Taken together, this is +2.0 % at matched time on city.

**Conclusion.** The baseline's mid-speed edge on city does not come from frame-level settings. It comes
from which work the per-block search buys: the preset group mix and its allocation. Section 5 showed that
mix beats every forced uniform configuration at s0.75 to s0.81 on this tile, and the ablations (allocation
feedback, tilt, screening, local best, banking) left it intact on city. What remains is how the hash-drawn
group mix spreads options over blocks. TP's per-block argmin picks a different set, so the ranking of
options on this content remains the gap.

### 5y. The baseline's per-block choices against TP's model on kv-grey city (option set test not kept)

**Setup.** Both encoders log every block decision on kv-grey city at q50:
- **Baseline:** each block's policy is mapped onto TP's lattice. Hash-drawn policies get
  partition·32 + chroma·8 + luma·2 + 1 (with extras). The budget floor gets extras 0, the cheap floor is
  128 and block-local best is 130 (`model_analysis/baseline_block_log.diff`).
- **TP:** a dev build that logs its choices and can replay a table of (x, y, level) → configuration, with
  TP's split gate optionally off (`model_analysis/tp_replay.diff`, `TP_REPLAY`, `TP_NOSPLITGATE`).
- The bench driver's warm-up encode (q70) is filtered out of the logs.

**What the baseline runs (s0.75).** Balanced mid-level configurations on nearly every block:

| configuration (partition, chroma, luma) | blocks |
|---|---|
| 2,2,1 + extras (83) | 499 |
| 1,2,1 + (51) | 257 |
| 2,3,2 + (93) | 206 |
| 2,2,2 + (85) | 110 |
| 3,3,3 + (127) | 68 |

Of these, only 127 is in TP's option set. TP gives 225 of 497 blocks the bare reference plus extras
(000+), and the rest single-axis options (301−, 003−, 030+, 033+). The mid configurations are almost never
on a tile's own (work, R_eq) hull as uniform encodes: 83 on 36 tiles, 93 on 25, 51 on 16, 85 on 2,
against 1,346 for configuration 0. Hull-frequency selection therefore never picks them.

**Replay decomposition.** % equivalent bytes against the baseline at the baseline's CPU time
(`model_analysis/replay_decomp.py`):

| variant | s0.9 | s0.81 | s0.75 | s0.65 | s0.6 | s0.56 | s0.5 |
|---|---|---|---|---|---|---|---|
| TP | +2.5 | +0.7 | +1.3 | +0.6 | +0.3 | 0.0 | 0.0 |
| TP's choices, no split gate | +2.3 | +1.7 | +1.7 | +1.2 | +0.7 | +0.3 | +0.6 |
| baseline's choices, TP split gate | +0.6 | −0.3 | 0.0 | −0.3 | −0.4 | −0.6 | −0.8 |
| baseline's choices, no split gate | – | −0.4 | −0.1 | −0.2 | −0.3 | −0.4 | −0.8 |

- Given the baseline's per-block configurations, TP matches or beats the baseline.
- TP's priced split gate is not the cause: at matched time it helps.
- The whole gap is which configuration each block runs.

**Mid configurations as options.** `calibrate.py` gained `TP_OPTION_LIST`, which forces options ahead of
hull order. Budgets were kept as committed.
- **mid16:** 83, 93, 51, 85 and 125 replace the five least frequent hull options.
- **mid21:** the 16 current options plus those five, with `max_options` raised to 21.

| build | city s0.9 / 0.81 / 0.75 / 0.65 / 0.6 / 0.56 / 0.5 | coast | screen, 119 tiles |
|---|---|---|---|
| TP | +2.5 / +0.7 / +1.3 / +0.6 / +0.3 / 0.0 / 0.0 | unchanged | reference |
| mid16 | +1.6 / +0.7 / +0.6 / +0.1 / −0.4 / −0.8 / −0.4 | unchanged | +0.038 % (99 worse / 78 better; ch-relief, nve-steep +0.27) |
| mid21 | +2.3 / +0.9 / +0.8 / +0.1 / −0.4 / −0.8 / −0.4 | unchanged | −0.005 % (41 / 55), plus per-block decision cost |

- **Which options mid16 uses on city.** It takes 232+ (136 blocks) and 222+ (63), but still 000+ on 193
  blocks and never 221+ (83).
- **Partial replay.** Only the 94 blocks where the baseline ran 221+ and mid16 ran 000+ were switched to
  221+. This is worse: 8,211 against 8,172 equivalent bytes, at +2 % work. On those blocks the model's call
  is right in isolation.

**Conclusion.** The baseline makes the right call on city by running a uniform middle of the search ladder,
partition 2 and chroma 2 to 3 with extras, on almost every block. TP's option set lacks that middle because
options are chosen by hull frequency of uniform whole-tile encodes. Adding it halves the city gap and turns
TP's slower speeds ahead of the baseline there. It is neutral elsewhere and does not generalise, so it is
not kept. What is left after mid16, about 0.4 points at the same time, is not a per-block misranking: it
does not reproduce when the baseline's choice is replayed on the blocks where the two encoders differ. It
comes from the baseline's pattern as a whole.

### 5z. Option selection at block level, ranking regret, and where the headroom is (not kept)

**Data.** All 131 configurations were forced on the 275 calibration tiles at the seven grid qualities,
with per-32x32 stats: work, bits from the range coder's bit position, colour SSE and features
(`model_analysis/qb_stats.diff`). The quadrant stats sum exactly to the superblock stats.

**1. Option selection by the oracle criterion** (`select_options.py`, greedy plus a 1-exchange swap pass).
Each unit takes its best member of the set; scores are % over the 131-configuration oracle:

| set | tile | 64x64 | 32x32 |
|---|---|---|---|
| current (hull frequency) | 0.092 | 0.044 | 0.122 |
| best selected at 32x32 | 0.066 | 0.031 | 0.076 |

- Under oracle ranking the choice of option set is worth at most about 0.05 points.
- No selection picks the baseline's mid configurations.

**2. Ranking regret.** The installed model's picks cost 2.4–3.9 % (64x64) and 3.7–5.3 % (32x32) against
the best member of its own set, at fixed prices (`rank_regret.py`). That is 20–100 times the set regret.
Choosing the set by the model's realised picks (`select_options_model.py`) favours tiny sets: cheap, 000−
and 130+ score 3.80 % at 32x32 against 4.52 % for the current set.

**3. Encoder screen of the model-selected sets** (119 tiles against the current build):

| set | screen | worse / better > 1 % | s0.5 | s0.8 |
|---|---|---|---|---|
| o3q (3 options) | −0.18 % | 229 / 305 | −1.26 | +0.33 |
| o3s (3 options) | −0.07 % | 234 / 270 | −0.99 | +0.48 |
| s16 | −0.08 % | 159 / 238 | −0.70 | +0.29 |

- Per-layer swings exceed ±1 %. On kv-grey all three are worse (o3q on city +1.2 % at slow speeds).
- **Fixed-price offline scoring misleads.** The encoder solves μ for the budget. Scored at matched measured
  work (`rank_budget.py`), the current set (7.57 % over the per-unit oracle) beats o3q (9.08) and s16
  (8.16), in line with the encoder results.

**4. Winner's-curse margins** (`rank_margin.py`): each option's bias plus κ × its spread, held out by tile
halves. This is worse at every κ (4.52 % without a margin, 4.59 % with bias only, 5.45 % at κ = 1).

**5. Per-block picks against one configuration per tile** (matched work, 32x32 units):

| policy | % over the per-unit oracle |
|---|---|
| the model's per-block picks | 7.57 |
| the model's pick of one configuration per tile | 7.68 |
| the hindsight-best single configuration per tile | 5.18 |

**6. Real encoders against the hindsight-best single configuration per tile.** All 275 calibration tiles,
seven qualities, lower convex hull of the forced encodes, matched CPU time (`tp_vs_uniform.py`):

| encoder | mean | median | better | worse |
|---|---|---|---|---|
| TP | −0.06 % | +0.04 % | ign-slopes −2.2, kv-grey −0.8, kartverket −0.7 | kodak +0.8, ign-ortho +0.8, nve-steep +0.6 |
| baseline | −0.08 % | +0.09 % | ign-slopes −3.9, kv-grey −1.5, swisstopo −0.6 | kodak +1.2, bas +1.2, ch-relief +0.8 |

In TP's own work units TP is +0.08 % (median +0.12): ahead at s0.8–1, behind by 0.4–0.7 % at s0.4–0.6.

**7. Is the per-block headroom real?** (`cross_oracle.py`). Each block's configuration was chosen from its
measured outcomes at the neighbouring grid quality, a near-perfect per-block predictor, and applied at the
scored quality at matched work:

| % over the per-unit oracle | ×1 | ×1.25 | ×1.5 | ×2 | ×3 | ×5 |
|---|---|---|---|---|---|---|
| 32x32, transferred choices | 4.20 | 3.94 | 4.10 | 4.37 | 4.40 | 4.29 |
| 32x32, best single configuration per tile | 7.29 | 4.36 | 4.54 | 4.66 | 4.12 | 3.31 |
| 64x64, transferred choices | 2.31 | 2.46 | 2.73 | 2.95 | 2.98 | 2.87 |
| 64x64, best single configuration per tile | 3.97 | 2.15 | 2.18 | 2.27 | 1.98 | 1.47 |

**Conclusion.**
- Most of the per-unit oracle's headroom is measurement noise. With this configuration space, per-block
  choice beats a well-chosen single configuration per tile only at the cheapest budgets, and then by about
  0.4 points.
- Both encoders already sit at that ceiling on average.
- TP and the baseline differ by layer (each wins on different content), not by one ranking better per
  block.
- The baseline's edge on kv-grey city (§5x, §5y) is real but specific to that content.
- Further general gains have to come from new search options (proposals) or tile-level choice, not from
  per-block ranking among the existing 131.

### 5aa. nve-steep: slower speeds were worse; root cause in the palette map price (kept)

**Symptom.** On nve-steep, TP got larger at equal PSNR as it spent more effort: R_eq at s0.5 was +7.4 % over
s1 on the 119-tile screen. The worst tile (`nve-steep_coast_15_18222_7438`, q40) gave 2565 B / 56.74 dB at
s1 and 2587 B / 51.31 dB at s0.

**Ruled out** (no effect): opacity AQ forced on, other transparent fills (constant, pull-push), deblocking and
CDEF off, encoder/decoder mismatch (the encoder's own reconstruction shows the same chroma error).

**Cause.** With splitting disabled, s0 reproduces s1. A per-superblock dump showed the decision-time price of
an unsplit 64x64 palette block far above what the range coder spent (393.9 vs 272.8, 65.1 vs 13.9, 136.1
vs 55.4 bits), while the split children were priced closely. The colour-map price used the CDFs frozen at
decision time, but the coder adapts each context's CDF after every symbol. Over a 64x64 map (4095
symbols, mostly "same as neighbours") the adapted CDFs make the map far cheaper, so the unsplit palette
lost to splits it should have beaten. More effort tried more splits, so it lost more often.

Frozen minus adaptive cost, on 83.5k maps from 40 screen tiles (decision-time pricing calls):

| map size | 8x8 | 16x16 | 32x32 | 64x64 |
|---|---|---|---|---|
| mean of abs(frozen − exact) / exact | 4.4 % | 8.1 % | 16.0 % | 27.8 % |

**Fix.** 64x64 maps are priced as the coder codes them: same scan, same per-symbol adaptation on a local
copy of the CDFs. The map is split into its five per-context streams, each replayed with its CDF in a
register; runs of one symbol update two scalars. Prices are cached by map content and starting CDFs
(identical maps recur: the same block repriced, flat maps anywhere). Integer only: WASM output equals
native byte for byte (44/44 nve-steep encodes). Smaller maps keep the frozen price.

**Why 64x64 only.** On the 119-tile screen at matched work, TP HEAD as reference (instruction ratios from
cachegrind on 2 tiles per layer, q40/80 × s0.5/1):

| exact pricing for | mean | nve-steep | kartverket | kv-grey | ngi | ign | instructions |
|---|---|---|---|---|---|---|---|
| all sizes, plain replay | −0.43 % | −4.35 | −0.62 | −0.67 | +0.34 | +0.21 | about +20 % CPU ms |
| all sizes, streams + cache | −0.43 % | −4.35 | −0.62 | −0.67 | +0.34 | +0.21 | +4.5 % |
| maps ≥ 32x32 | −0.33 % | −4.39 | −0.41 | −0.21 | +0.42 | +0.23 | +0.4 % |
| **64x64 only (kept)** | **−0.39 %** | **−5.13** | −0.09 | −0.11 | +0.16 | +0.05 | **−0.3 %** |

- All-size exact pricing costs about 4.5 % more instructions after optimisation. At TP's own size-per-time
  slope (about 0.07 % size per 1 % time), that cancels its gain outside nve-steep.
- A count-based approximation (warm-up at the frozen price, then each context's empirical entropy) cost
  +9 % CPU and kept only −0.10 %; its per-map error was 9–14 %.
- 64x64 only is where the error is largest and where the frozen price decided the outcome alone: 64x64
  blocks are priced by prediction SSE plus mode bits, with no transform trial. It also costs nothing:
  fewer needless splits pay for the pricing.
- The plain scalar replay at 64x64 costs +0.75 % instructions (+7.8 % on nve-steep). The stream and cache
  form is −0.3 % (−4.7 % on nve-steep).

**nve-steep's speed curve after the fix** (R_eq vs the old s1, screen tiles q40/60/80):

| | s0.5 | s0.7 | s0.8 | s0.9 | s1 |
|---|---|---|---|---|---|
| before | +7.35 % | +5.86 % | +2.36 % | +0.26 % | 0 |
| after | −2.18 % | −1.86 % | −1.71 % | −1.48 % | −1.46 % |

More effort now gives smaller files on nve-steep, as on every other layer. No option prices or tables were
changed.

Size: WASM 260,848 → 262,786 B (+1.9 KB), 105,453 → 106,169 B gzip (+0.7 KB).

**Held-out against 1b314b1** (instruction counts, 26 tiles × 6 qualities, `ir_bench.sh` + `evaluate.py`,
`results/instructions_a8bfb18_vs_1b314b1.txt`): all cells −0.61 % → **−0.64 %**, cells > 1 % worse 74 → 71
of 702, per-tile no-worse share 74.1 → 76.2 %. Per layer, only kartverket (−0.21 points), kv-grey (−0.12)
and ign (−0.04) move, all in TP's favour. nve-steep stays at −3.66 % in that table only because
`evaluate.py` compares against TP's lower hull, which already used the good s1 point. Per speed
(`results/psnr_instr_equal_size.png`, grey = before), the two held-out nve-steep tiles fell from +1.2 dB at
s1 to about 0 dB at s0. After the fix they sit at +1.22 dB at every speed. Their output is now the same at
every speed, so on these tiles the slow speeds spend effort (50 → 450 M instructions) that buys nothing.

### 5ab. ign-ortho: q80/q90 lost quality at slower speeds; a proposal displaced a forced trial (kept)

**Symptom.** On ign-ortho, s0.8 and slower lost up to 1.2 dB against s1 at q80/q90 (worst: forest_16_34041_22780,
q90 s0.8 −1.18 dB at equal size), although they spent more work.

**Root cause.** From q76 up (`E.reserve_candidates`), an option without extras runs *limited*, and the
luma candidate loop then stops after two trials. With the ExtraLumaMode proposal (K = 2 SAD-ranked modes)
the forced DC trial is third, so the cap dropped it. The proposal replaced work the block would otherwise
have run (a probe it always gets) with a SAD-ranked mode that rarely wins. Slower speeds buy the proposal
on more blocks, so they lose the forced DC trial on more blocks.

**Fix.** The cap now counts the block's own trials: it applies from trial K + 1 on, so the K SAD-ranked
trials and the first forced mode always run, and a larger K extends the search instead of displacing a trial.
The first attempt (7f2ae00) moved the forced mode to the second slot. It screened about the same, but the
cap could still drop the proposal's own trial, so it is reverted. Principle: a work tier only
adds work to the tiers below it. It never swaps their work for something else, unless the replacement is a
better version of the same work.

**Forest tile** (dB at equal size vs s1, work): q90 s0.8 −1.18 → −0.00, s0.2 +0.02 (822 k → 3,979 k work,
monotone); q80 within −0.01 at every speed; q60 gains up to +0.20.

**Screen** (119 tiles × q40/60/80 × s0.5–1, against a8bfb18): −0.049 %, no cell > 1 % worse, 29 cells
> 1 % better; ign-ortho −0.52 %, every other layer within ±0.03 %.

### 5ac. Does more effort ever lose? Monotonicity audit of the speed curve (427296c)

For each of the 119 screen tiles × q40/60/80, the worst drop of a slower speed below any faster one, in dB at
equal size, using each tile's own RD slope (dB per log byte between its s1 points at neighbouring
qualities). A fixed slope flags moves *along* the RD curve as losses: kv-grey at 52 dB trades 3.4 % bytes
for 1.1 dB, which is on its curve. **9 of 357** tile × q drop by more than 0.1 dB. Two drop by more than 0.5 dB:

| tile | q | dB at equal size vs s1: s1 … s0 (work, M) |
|---|---|---|
| otm glacier 34041_18395 | 60 | 0 / +0.20 / +0.71 / **+1.55** (0.87) / +1.27 / +1.04 / +0.96 / +0.78 (1.57) … flat |
| kartverket glacier 33919_19019 | 40 | 0 / +0.07 / +0.02 / **−0.69** (0.90) / −0.33 / +0.46 / … / +1.72 (2.61) |

**otm glacier.** As the price falls, blocks move from options 96 and 130 to 127. That isn't the work
premium: 127 is already the zero-price choice there, and an extend-only premium (below) changes nothing.
Forcing one option on the whole tile shows what it costs:
option 1 (cheapest ladder + extras) +4.57 dB, 0 / 96 / 32 +3.31, 98 (luma level 1) +2.89, 102 (luma 3)
+3.11, 127 / 130 +2.90. The loss comes with luma level 1 (`txs` 0 → 3: the four-4×4 split trial on every
8×8 block). That is a real extension of level 0, so on this tile a trial that wins its own RD comparison
leaves the tile worse. Its cost estimate misleads here. Corpus-wide, the same step (options 0 → 2 and 96 → 98,
forced) is a gain: −0.57 / −0.53 / −0.51 % at q40/60/80, worse than 1 % on 6 / 3 / 0 of 238 cells. Not fixed:
the cause is the split trial's estimate on a few line-art tiles, not the choice model.

**Extend-only premium** (`model_analysis/premium_extends_only.diff`, parked). Under the work premium (μ < 0)
a block keeps its zero-price option and may buy only that option's extras twin (0 → 1, 8 → 9; no other
pair exists in the calibrated set). The ladder levels and the block-local best are not supersets of one
another, so a premium that swaps them trades a predicted saving for work that need not contain the
displaced search. Effect: nil on the audited tiles, and nve-steep s0 work 3.71 → 3.43 M at q60, the same
bytes. nve's overspend is split exploration, not option swaps (see the parked split floor).

### 5ad. nve-steep overspend: a dithered split floor (byte floor superseded by 5ae)

**Symptom.** On nve-steep, every speed gives the same output while work rises from 0.53 M (s1) to 3.7 M (s0):
the held-out tiles spend 50 → 450 M instructions for nothing.

**Cause.** At the slow speeds the budget is not spent at zero price, so μ ≤ 0. The split gate
`priced_saving < priced_work` then passes every split with any positive predicted saving, including
those the savings loop has already corrected down to a fraction of a byte. So the work goes on exploring
splits that never pay. Option swaps under the premium are not the cause (5ac).

**Fix.** A split is tried with probability min(1, predicted saving / 2 bytes), whatever the price. The decision
comes from a per-block hash draw (independent of the price dither), so the expected work stays continuous
in the saving instead of stepping at a threshold, the way the parked one-byte floor did.

**nve tile** (op/nve51): same bytes at every speed; s0 work 3.41 / 3.71 / 3.72 M → 2.15 / 1.35 / 1.47 M at q40/60/80.

**Screen** (119 tiles, against 427296c): objective −0.148 %, made up of work −2.0 % and size at equal PSNR
+0.05 %. Per layer (size, work): nve-steep +0.01 / −10.0 %, bas +0.53 / −8.7 %, ign +0.22 / −4.2 %, every
other layer within ±0.07 % size.

**Held-out against 1b314b1** at matched instructions (`results/instructions_dfloor_vs_1b314b1.txt`): all cells
−0.65 % → **−0.70 %**, cells > 1 % worse 70 → 62 of 702, per-tile no-worse share 77.9 → 76.1 %. Per layer:
bas −2.99 → −3.11, ch-relief −0.27 → −0.49, ign −0.61 → −0.79, ngi −0.55 → −0.74, no layer worse by more than
0.03 points. On bas and ign, the work freed buys more elsewhere than the splits it drops.

### 5ae. The split floor relative to the block's cost (replaces the byte floor of 5ad)

**Symptom.** With the byte floor, bas lost at slow speeds (plot: bas s0 below 427296c). Nearly all of it
came from one tile: bas_coast 257_266 (309 bytes), +5.5 % size at equal PSNR over the screen. The held-out
matched-instruction metric hid this, because dropping splits that paid also freed instructions.

**Cause.** A floor in bytes is not scale-invariant. On a 300-byte tile, every split saves well under
2 bytes, yet some save several percent of their block. Per-split log (floor off, q40/60/80, s0.5): on bas
coast the gate value relative to the unsplit block's cost is 1–10 % for 103 of 104 splits, and those
splits win 9 times for +54 B. On the nve tile, 392 of 473 gated splits are under 1 %. In bytes the two
tiles overlap completely, because bas coast blocks cost 2–40 B and nve blocks 20–300 B.

**Fix.** A split is tried with probability min(1, share / 2 %). `share` is the gate's predicted saving as a
fraction of the block's own cost (per unit of work), so the floor is dimensionless. The per-block draw
is as in 5ad.

**Two-tile check** (size at equal PSNR vs 427296c, work): bas coast +4.42 % with the byte floor, **+0.00 %**
with the relative floor; nve s0 work 3.61 M → 1.66 M (byte floor) → **1.16 M**, same bytes.

**Screen** (119 tiles, against 427296c): objective −0.147 %, size at equal PSNR −0.00 %, work −1.5 %. Cells
worse than 1 % in size: 33 → 4 of 1785. nve-steep work −17.3 % (size +0.09 %), bas −0.06 %, every other
layer within ±0.03 %.

**Held-out against 1b314b1** (`results/instructions_rfloor_vs_1b314b1.txt`): −0.65 % (427296c) → **−0.67 %**,
cells > 1 % worse 70 → 69, per-tile no-worse share 77.9 → **78.3 %**. Per layer, ngi −0.55 → −0.81. Every
other layer is within 0.04 points of 427296c. The byte floor scored −0.70 % only by trading away
the bas / ign / ch-relief splits that paid at slow speeds.


### 5af. Evaluation corrected: fronts for both encoders, no extrapolation

`evaluate.py` compared three-price's lower front with the baseline's raw points, so a baseline speed that is
both slower and larger than another baseline speed counted as a three-price gain. It also extrapolated past
three-price's fastest point (ign-ortho q70 s1 read +20.7 % although every tile was smaller). Now both encoders
use their lower fronts, totals and tiles are interpolated at the same time, and nothing is extrapolated.

| 27eb02e against 1b314b1 | before | corrected |
|---|---|---|
| held out (26 tiles), mean / cells > 1 % / no-worse | -0.67 % / 69 of 702 / 78.3 % | -0.30 % / 83 of 702 / 76.4 % |
| 119 screen tiles | -0.30 % / 43 of 576 / 76.0 % | -0.28 % / 42 of 576 / 77.0 % |

**Every "held out" figure above this section used the old method and overstates the gain.**

Noise floor (119 tiles, each baseline point against a lower hull on the same tile at equal instructions):
three-price is > 0.5 % worse in 14.5 % of cells and > 2 % worse in 2.3 %; the baseline's own other speeds in
16.4 % and 5.5 %. The remaining no-worse gap is mostly how work is divided between a layer's tiles.

### 5ag. Losing cells: search holes in the options, and a smooth budget

Held out (26 tiles, corrected evaluation, instructions) against 1b314b1:

| | 27eb02e | now |
|---|---|---|
| mean over all cells | -0.30 % | **-0.71 %** |
| cells > 1 % larger | 83 of 702 | **62 of 702** |
| tiles no worse (within 0.5 %) | 76.4 % | **82.5 %** |
| mean at baseline s0.5 / s0.75 / s0.9 | +0.06 / -0.35 / -0.36 % | -0.30 / -0.74 / -0.90 % |

119 screen tiles, each at its own work: cells > 0.5 % worse than the baseline 22.7 % -> 16.8 %, mean -1.37 % -> -1.78 %.
(The baseline against its own other speeds: 16.4 %, so little is left there.)

What changed. The first five are properties of every option (tile-wide forced option, 119 tiles, size / work):

- **DC chroma is kept when CfL beats it only on blurred chroma** (less 2x2 detail than CfL's error): -0.67 % / +1.8 %.
  Chroma-subsampled JPEG sources were the largest group of losses (ch-winter, swisstopo).
- **Chroma palette without a luma palette** in every option but the cheapest: -0.46 % / +1.4 %.
- **No fitted CfL slope search** (`cfr` 0): -0.15 to -0.25 % / -2 to -5 %.
- **Strict 8x8 good-enough stop** (`sp8` 40) at every partition level: -0.11 % / +0.5 % (ign-slopes -1.1 %).
- **`rng` 24 at the top partition level** (it dropped to 8), and **`rqe` 8 in the cheapest option** (-0.36 % / -0.2 %).
- **Smooth budget.** The work at the price ceiling is a floor under the budget. With a hard maximum every speed
  below the floor gave the same file. The target is now sqrt(budget^2 + floor^2). The budgets were refitted
  (200000 / 2170000) to keep the speed axis; the heavy-tile reference went from 2 to 4 accordingly.
- **Price ceiling 3 octaves** (was 2), affordable now that the approach to it is gradual.

Ordinary builds (no TINY_THREE_PRICE) are byte-identical to before (180 encodes).

Cost: the fastest speeds do more work. s1 is 127.9 M instructions (was 114.2 M, baseline 126.2 M), so the baseline's
s1 is now just outside three-price's range. Effort varies more between tiles at s0.6-0.9 (CV 0.36-0.56, was
0.25-0.52). A steeper fast budget (`TP_FAST_EXTRA_OCTAVES` 2) recovers only 3 % of work for 0.6 % of bytes.

Tried and left out:

- **Tables refitted on the new search** (65450 forced encodes): objective against 27eb02e -0.46 % at 3 octaves,
  -0.57 % with the old tables; the difference is mostly ign-slopes. Same with the old and a new option list, so it
  is the refit. The tables in use therefore predate these search changes; why the refit is worse is open.
- Removing the fixed split windows (q54-66, q <= 44): no change. Accepting cheaper all-zero residuals (`rqz`): none.
- Cheapest option plus palettes: option 0 covers it.

ign-slopes is still the weakest screen layer (49 % of cells worse at equal work, was 63 %); of the held-out layers, kv-grey.

### 5ah. bas, kv-grey and the refit: what the remaining losses are

- **Two tiles each.** bas and kv-grey have two held-out tiles, so one tile decides a layer's figure. kv-grey's mid-speed
  losses are mostly allocation (0.86-0.92 of the baseline's work); at the tile's own work about half remains.
- **The fixed rate slope invents losses at low quality.** Luma palettes on many-coloured blocks looked 3.2 % worse at
  q35-45 with k = 0.08 per dB and 0.2 % at each tile's own slope (0.03-0.2). `evaluate.py --tile-slope` uses the tile's
  slope: held out 27eb02e -0.33 % / 60 cells / 78.3 %, cf24d1c -0.72 % / 45 cells / 83.2 %. The verdict does not change.
- **Extra directions** (`dr` 2 against 1) lose about 2.4 % on the worst bas cells at q75-95, but over the 119 tiles dropping them
  costs 0.3 %. Not general; left.
- **Chroma DC guard at twice the detail**: forced option 0 -0.07 % / +0.9 % (ch-winter -0.9 % at q90), nothing in the
  full encoder (+0.05 % objective). Left.
- **Refit with each tile's own slope**: no better than the plain refit (+0.22 against +0.13 % objective, against the tables in
  use). Both lose on ign-slopes (+2 to +3 % size), where they buy 4-7 % less work. Why is still open.

### 5ai. Photo work of cb69661 folded in

Ported from `codex/adaptive-photo-avif` (starts from 1b314b1's encoder); inventory and per-idea numbers in `model_analysis/photo/REPORT.md`.

- **Transform target**: the forward transform sees the RGB->YUV conversion before 8-bit rounding, where fine chroma survives quantisation.
- **Filters**: deblock and CDEF move from the frame's strengths to a photographic curve with the measured share of continuous tone. Shaded
  relief keeps the frame's strengths (the original blend weakened them twice there).
- **Lambda** x (1 + 0.55 pressure + 0.40 tone^2) per superblock.
- **Trailing superblocks no visible pixel depends on** are coded as skips. **Byte-identical speedups**: -3.8 % instructions at s1, -5.1 % at s0.5 (8 tiles).

| against 1b314b1, held out | cf24d1c | now |
|---|---|---|
| mean / cells > 1 % / no worse | -0.71 % / 62 of 702 / 82.5 % | **-1.17 % / 43 / 87.1 %** |
| same, each tile's own slope | -0.72 % / 45 / 83.2 % | -1.20 % / 30 / 88.2 % |
| kodak | -0.21 % | **-2.19 %** |
| s1, M instructions (baseline 126.2) | 127.9 | 125.1 |

Against cf24d1c: 69 Kodak crops not used for any choice -3.3 % size, -0.1 % work, 0.4 % of cells > 1 % worse. 119 map tiles -0.26 % / -0.2 %: ch-winter -1.2,
swisstopo -1.1, ch-relief -0.9, the other nine within 0.11 %.

**Known cost:** aerial photos at q60-70. ign-ortho is about 0.5 % worse there (more at a fixed slope: 26 % of its cells > 1 %) and better at q40 (-1.4 %). Mostly the luma CDEF
primary strength and damping, which are also what Kodak gains from.

Not ported: local palette skip (kv-grey +13 %), local forced modes (ign-ortho +3.6 %), local coarse/stop rule, intra-edge bit, CfL syntax price. Open: 32x32 parents, identity skipping.
At the same q photos come out smaller and slightly lower in PSNR; compare at equal quality.

**Refit, not adopted** (`model_analysis/refit/`, patch against cf24d1c). The refit loses because its option work is right: the heavy-tile tilt and the ceiling were tuned with
tables that under-state it. Options are also priced at mu dW where the header says mu beta dW. Fixing both and refitting gains 0.05 % on the 119 tiles on top of the photo work but nothing held out
(-1.16 %, 43 cells), with s1 at 129.6 M instructions.

### 5aj. More work no longer gives a worse result: measured filters, no learned split stop

Two causes of the kinks on bas (`model_analysis/kinks/REPORT.md`):

- **Filters undid the search.** Strengths were predicted from quality and content, but more effort leaves fewer skipped blocks, so more area is filtered. `filter_pick.hpp`
  now runs the finished reconstruction through deblocking (off/on) and five CDEF strengths on up to 112 cells and writes the choice with the least squared error. No extra bits.
- **The block-local options (129/130) still obeyed the learned 16x16 split stop**, whose score grows with lambda and knows neither price. They now use only the priced stop.

| against 1b314b1, held out | 5a2f7ee | now |
|---|---|---|
| mean / cells > 1 % / no worse | -1.17 % / 43 of 702 / 87.1 % | **-1.52 % / 29 / 89.6 %** |
| same, each tile's own slope | -1.20 % / 30 / 88.2 % | -1.43 % / 26 / 90.2 % |
| bas | -0.06 % | **-3.31 %** |
| kodak | -2.19 % | -2.01 % |
| s1, M instructions (baseline 126.2) | 125.1 | 132.0 |

The measurement costs about 6 M instructions per tile at every speed. At s1 it pays for itself and no more (-1.87 % before and after at equal instructions); it gains from there down.
The kv-grey kinks are mostly the fixed bytes-per-dB slope (own slopes 0.037-0.064); one dip on a coast tile at q70 (1.4 %) is unexplained.
The sampled cells are chosen in one pass, for an encoder that does not keep the image: only cells no superblock border can influence are candidates (36 of 64), and the 112 coded
ones with the smallest position hash are kept. Against the first version, spaced by the final count of coded cells: +0.01 % on 119 map tiles and on 69 Kodak crops, same work,
0.3 % of cells > 1 % worse. The held-out table above was measured with the first version. Edges at superblock borders no longer count when deblocking is judged.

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
  6. The split rule: encode the calibration tiles with a `-DTP_SPLIT_LOG` build (every split tried, one
     `TPS` line per decision), then `fit_split.py` writes `three_price_split.inc`.
  7. `tiny/build_av1.sh`.
- **Check a change before the long run.**
  - Offline gates for model changes: `logmodel_gate.py`, `pairs_gate.py`. These are necessary, not
    sufficient: three model changes that won offline did not carry over (§5h, §5l, §5r).
  - Screen: `screen.py` on the 119 extension tiles at matched work, about 10–25 min against the current
    build.
  - Held-out run against 1b314b1 on instruction counts:
    `ir_bench.sh`, then `score.py`, then `evaluate.py` (about 45 min). The per-layer table and the
    effort block come out of `evaluate.py`.
- **Knobs** are compile-time `-D` defines with the measured value and its alternatives noted beside each
  one in `three_price.hpp`, e.g. `TP_SPLIT_BIAS_SIXTEENTHS`, `TP_CEILING_OCTAVES`, `TP_HEAVY_TILT_Q16`.
  A knob that does not pay is removed, not left at a neutral value.

## 7. Size and speed

Measured at the commit of §5p, against 1b314b1's source with TP off:

| | baseline | TP |
|---|---|---|
| native `.text` (av1.c, clang -O2, x86-64, all `.text` sections) | 229.5 KB | 245.9 KB (+7.2 %) |
| WASM | 222,752 B / 92,040 B gzip | 253,079 B (+13.6 %) / 106,812 B gzip (+16.0 %) (§5q) |
| WASM vs native output | identical | identical (72/72 encodes) |

WASM CPU time per encode (Node, 26 tiles × q50/80, best of 2):

| speed | 1 | 0.9 | 0.81 | 0.75 | 0.65 | 0.5 | 0.3 | 0 |
|---|---|---|---|---|---|---|---|---|
| baseline ms | 12.1 | 14.2 | 17.0 | 20.3 | 30.4 | 42.1 | 42.0 | 42.0 |
| TP ms | 12.7 | 13.2 | 14.2 | 15.6 | 18.9 | 28.3 | 38.1 | 52.7 |

- The speed axes differ, so speed numbers are not comparable across encoders. §1 and §5 compare at
  matched cost instead.
- WASM time per native instruction (TP) is 0.101 ms per million, with a log–log correlation of 0.94
  over encodes of at least 10 ms. So the instruction-count results carry over to WASM.

## Commits on this branch since the previous evidence

| commit | change |
|---|---|
| 356e7a5 | speed curve through three measured budgets; s = 1 is the cheap search of 90 % of tiles |
| c5acd65 | `mixed` feature (palette coverage × colour count) |
| 8a200a3 | per-superblock calibration tooling (compiled out of shipped builds) |
| e97f358 | price ceiling one octave lower |
| c3a9c39 | Kodak photographs in the calibration set (kodim13–24) |
| 51dbeb7 | this report, raw results and `ir_bench.sh` |
| 5d0cda3 | savings loop (σ from marginal leaves); price interpolated between grid points |
| 53b71f4 | parent coupling cost in the per-block decision |
| ac9f92b | work premium when the budget is not spent at zero price |

## Follow-up from `40743e3`

The WebAssembly CfL fit shares reconstructed luma across both chroma planes. Slope fitting and the DC
comparison use wide arithmetic across the whole speed range. The selected slopes, candidate order,
and charged work agree with the reference implementation where the original arithmetic was in range.
Run `sh tools/avif-encoder/bench/test_cfl.sh` for the native and WebAssembly regression checks.

| Corpus | Narrow WebAssembly encodes | Byte-identical to `40743e3` | Mean instruction change |
|---|---:|---:|---:|
| 24 Kodak center crops | 720 | 720 | −0.75% |
| 52 BAS tiles | 2,080 | 2,080 | −0.41% |
| 63 Kartverket tiles | 2,520 | 2,520 | −0.41% |

The sweep spans speeds 1, 8, 20, 32, 42, 46, 50, 68, 99, and 100. Photo qualities were 25, 45, and 70.
Map qualities were 12, 40, 70, and 95, with lossless alpha. Wasmtime instruction counts were flat or
lower in every comparison. The wide build reproduced 564 additional lossy files and 48 lossless
elevation fixtures. All 48 fixtures decoded to exact RGBA. The native build reproduced both the files
and modeled work of 108 comparisons.

On six Kodak center crops, the baseline trails native libaom 3.12.1 by 0.03–0.19 dB at 0.35 bpp when
matched on calling-thread CPU time and AVIF size. At 1 bpp the gap ranges from −0.10 to +0.04 dB over
the ten checkpoints. The CfL change preserves the rate-distortion curve. An alternative ranking that
projected the residual onto coarse DCT/ADST basis functions used the existing priced transform trial.
It lost 0.006–0.039 dB at 1 bpp and produced 24 of 174 map files that grew and lost PSNR at the same
quality setting. Pricing the outgoing reconstructed edge in the same trial reduced that count to 21.
Both transform experiments remain outside the encoder source.

## Merge rollback and transform coverage

The 16×16 merge now backs up its children after the existing price check buys the trial. A merge that
reuses luma backs up only chroma. The same 5,320 Kodak, BAS, and Kartverket files are byte-identical to
`a46201a`. Mean metered WASM instructions fell 0.24% on Kodak, 0.06% on BAS, and 0.15% on Kartverket.
No input used more metered instructions. Interleaved V8 timings averaged −0.06%, −0.35%, and −0.56%
respectively, with individual readings varying across repeats and duplicate controls.

The independent decoder audit matched all 360 baseline Kodak bracket files by hash. At 0.35 bpp,
active 16×16 luma transforms cover 2–6% of the crop area at s1, s8, s32, and s99, compared with
26–31% for libaom on the matched CPU and file-size frontier. At s99, 32×32 or larger square
luma transforms cover 51.1% versus 12.9%. These are shares of the whole crop, including pixels where
either encoder might spend no coefficient bits.

Allowing the existing priced split trial to code four 16×16 luma transforms with one 32×32 predictor
gained 0.061 dB at s99 and 0.35 bpp on the six-crop pilot at equal size. In a separate interleaved CPU
run, the matched gap to libaom moved from −0.193 to −0.120 dB at that point. The independent decoder
matched visible pre-filter reconstruction and alpha on 87 changed files. At fixed quality, 10 of 174
sampled map encodes grew and lost visible RGB PSNR. The largest joint growth was 1.62% on BAS. Scoring
the smaller transforms with decoded distortion retained +0.064 dB at equal size and reduced the worst
joint growth to 0.19% on BAS and 0.24% on Kartverket. It still lost mean photo PSNR at s32 and increased
metered work on both map layers. The 32×32 split remains experimental.

Zero-delta horizontal or vertical luma reuse in a 16×16 merge improved the s1 low-rate pilot by 0.006 dB
and lost up to 0.004 dB in the mean at 1 bpp. Repricing merged transform skip symbols and including
unsuccessful transform offers in the existing trial estimates yielded mixed photo results.

## Diagnosing 32×32 split regressions from `5ea4933`

Fourteen affected BAS and Kartverket inputs were swept over 25 adjacent quality values. At matched
visible RGB PSNR, the decoded-distortion variant still increased size by up to 0.90% on BAS and 0.31%
on Kartverket. In a separate superblock isolation run, five map trials both increased bytes and lost PSNR.
Three emitted no 32×32 transform split. Replaying the original search prices and CDFs independently
showed that the BAS losses in `fresh_bas8` began inside the modified superblock. In `layers_nor4z11`,
replaying coefficient and mode CDFs removed most of the later bitrate increase but increased final error.
The isolated controls reproduce the uninstrumented files by hash.

Replaying the original frame filter fields removed nearly all the PSNR loss on `layers_bas0`,
`hold_bas10`, and `hold_nor3z10`. In the first two cases the chosen luma CDEF strengths changed.
In `hold_nor3z10` the trial also enabled luma deblocking, although visible pre-filter pixels matched.
Sampling up to seven coded cells per superblock stabilized which cells were examined elsewhere in
the tile. This changed filter decisions and did not consistently improve the affected map encodes.

A later trial refined only a 32×32 block that won its partition search. It reused chroma when its
predictor did not depend on luma, and repriced CfL when it did. Independent decoding verified visible
pre-filter reconstruction and alpha on 52 changed files. At s99 and 0.35 bpp, the six-crop pilot gained
0.055 dB at equal size and 0.046 dB at matched CPU and size. Gains did not hold across the speed curve.
The 920-input map screen found eight cases that grew and lost visible RGB PSNR. A 25-quality follow-up
measured up to 1.06% extra BAS bytes and 0.32% extra Kartverket bytes at matched PSNR. Screening repeats
of the same luma reconstruction and penalizing uncertain changes did not remove the individual losses.
The 32×32 refinement and sampling alternatives remain experimental.

## Reuse the CDEF sample cutoff

The CDEF sampler retains its largest sampled key until a new key replaces it. This preserves the
sample positions and order while avoiding a full scan for rejected keys. All 5,320 narrow and 564
wide Kodak, BAS, and Kartverket files are byte-identical to `5ea4933`. The 108 native files and
their modeled work are identical. In the narrow build, mean WASM instructions fell 0.23% on Kodak,
0.07% on BAS, and 0.09% on Kartverket. The largest individual increase was 0.00123%, and the largest
reduction was 0.61%. Interleaved V8 timings averaged 0.55%, 0.17%, and 0.43% less CPU respectively.
The timing differences are small relative to duplicate-control variation.

## Matched Kodak comparison and map coverage

All 24 Kodak center crops were measured at 0.35 and 1 bpp against native libaom 3.12.1, using
`cpu-used` 5–9 and the narrow Frostmapper build at `78a65ee`. Each measurement used the median of
three interleaved calling-thread CPU measurements. Decoded RGB PSNR was interpolated in log AVIF
size and log CPU time. Both axes were bracketed by measured points for all 480 comparisons.

| Frostmapper speed | RGB PSNR lead at 0.35 bpp | RGB PSNR lead at 1 bpp |
|---:|---:|---:|
| 1 | −0.182 dB | −0.082 dB |
| 8 | −0.156 dB | −0.052 dB |
| 20 | −0.119 dB | −0.059 dB |
| 32 | −0.046 dB | −0.086 dB |
| 42 | −0.062 dB | −0.085 dB |
| 46 | −0.079 dB | −0.065 dB |
| 50 | −0.095 dB | −0.025 dB |
| 68 | −0.114 dB | +0.039 dB |
| 99 | −0.134 dB | +0.037 dB |
| 100 | −0.131 dB | +0.038 dB |

A 32×32 luma trial restricted to the last leaf in a superblock can replay the current range coder
to measure its actual local bit cost. Independent decoding verified the visible pre-filter
reconstruction and alpha on 24 changed files. On six Kodak crops this gained 0.011 dB at equal
size at s99 and 0.35 bpp. On one BAS tile, the trial emitted no split, its superblock's payload
was unchanged, and charging the trial's work shifted later search decisions by about 162 bits.
The tile needed 1.23% more bytes at matched visible RGB PSNR.

Limiting the price estimate to the planes affected by the luma change preserved the earlier
partition-stage gain of 0.055 dB at s99 and 0.35 bpp in the six-crop equal-size pilot. A 25-quality
sweep of 13 map cases still found up to 1.06% more bytes on BAS and 0.82% on Kartverket at matched
visible RGB PSNR. One BAS tile used 6.65% more metered work at matched PSNR. Ranking directions by
sampled prediction error with the existing shortlist size gained 0.017 dB at s1 and 0.35 bpp on
the pilot, but made some BAS files grow nearly 5% while lowering PSNR at the same quality setting.
These changes remain experimental.

Computing the luma-only cost only for leaves eligible for a 16×16 merge reproduced all 5,320
narrow and 564 wide Kodak, BAS, and Kartverket files. The 108 native files and their modeled work
also matched. Mean narrow WebAssembly instruction counts fell 0.043% on Kodak, 0.058% on BAS, and
0.047% on Kartverket. The largest increase was 0.0039% in that sweep. Another 232 narrow encodes
covering 58 tiles from 18 styles were byte-identical at speeds 1 and 99 and qualities 40 and 70.
They include topographic maps, relief, slope, orthophotos, and a derived steepness layer. Three
Mapterhorn elevation tiles at speeds 1, 8, 32, and 99 produced identical lossless files with
identical instruction counts and decoded to exact RGBA.

## Coefficient prices and local quantization

The coefficient cost cache initializes the base contexts reachable by the square scan and shares
the prefix price between the two extra-bit cases of each end-of-block token. A direct comparison
against symbol pricing checked 5,471,232 entries using all four default CDFs and adapted CDFs.

| Corpus | Narrow WebAssembly encodes | Byte-identical to `7d80ffe` | Mean instruction change |
|---|---:|---:|---:|
| 24 Kodak center crops | 720 | 720 | −0.106% |
| 52 BAS tiles | 2,080 | 2,080 | −0.240% |
| 63 Kartverket tiles | 2,520 | 2,520 | −0.106% |
| 58 tiles across 18 additional style samples | 232 | 232 | −0.112% |

Every comparison in the table used fewer metered instructions. The 564 wide files also matched,
and the 108 native files matched in both bytes and modeled work. Three Mapterhorn tiles at four
speeds reproduced the lossless files and decoded to exact RGBA. The ordinary build without
Three-price reproduced another 564 files. On a warmed V8 recheck of the eight largest map timing
outliers, median CPU change ranged from −3.27% to +0.09%, with identical output.

Moving the existing coefficient rate weight according to the error left by scalar quantization
gained 0.033 dB on the six-crop pilot at s1 and 0.35 bpp when it favored preserving coefficients.
The same arm lost 0.011 dB at s32 and 1 bpp. The opposite adjustment gained 0.028 dB at s99 and
0.35 bpp, with up to 0.89% more Kartverket bytes at matched PSNR. A fixed lower rate weight also
improved the s1 pilot but had individual growth of up to 1.12% at matched PSNR.

Allowing the existing zero-residual comparison to override the nonzero count limit gained 0.013 dB
at s1 and 0.35 bpp. On `fresh_bas8` at s99 and q70, both allowing this option and increasing the
error-dependent coefficient rate weight produced the same two-byte increase and 0.041 dB loss.
Restricting either change to superblock 2 reproduced the whole changed file. In the zero-residual
arm, one additional skip candidate changed the block, adding 6.27 arithmetic bits locally and
9.96 in the suffix. The tile needed 0.55% more bytes at matched PSNR.

A separate audit measured actual range widths for 3.12 million coded coefficient symbols, including
EOB, base levels, extensions, and context-coded DC signs. For Kodak symbols costing at least four
bits, the normalized midpoint estimate reduced mean absolute error from 0.120 to 0.058 bits. Live
use of that estimate gained 0.015 dB at s1 and lost 0.014 dB at s8 at equal size and 0.35 bpp.
It grew and lost visible PSNR in 15 of 174 fixed-quality map comparisons. The local quantization,
zero-residual, and range-price adjustments remain experimental.

## Filter sampling after a transparent tail

The encoder writes trailing, fully transparent superblocks as skipped DC blocks without
materializing their reconstructed samples. The filter search now scores only the materialized
superblock prefix and avoids deblocking across its boundary. For uncoded cells it visits the
same one-in-eight sample directly inside that prefix.

Before the fix, encoding `fresh_bas4` or `kodak-24` before `layers_bas0` changed two chroma
deblocking header bytes on `layers_bas0` at q40, with identical coefficient payload and alpha.
The preceding frame supplied stale chroma values in the six skipped superblocks. The fix
reproduced the cold encode after each of four preceding inputs at s1 and s99, improving visible
RGB PSNR by 0.017 and 0.018 dB over the affected runs at the same file size. Independent decoding
confirmed identical pre-filter color and alpha payloads across the affected files. All 96
history comparisons over 24 map settings were deterministic with the fix.

Under the original benchmark order, the combined filter and coefficient-price changes reproduced
all 5,320 narrow and 564 wide files from `7d80ffe`, as well as the 232 encodes across 18 styles and
12 lossless elevation encodes. Metered instructions fell on every narrow Kodak, BAS, and Kartverket
comparison, by 0.058%, 0.170%, and 0.083% on average respectively. The 108 native comparison files
also matched. The independent filter check covered all 17 possible materialized superblock counts
with five transform widths and both plane types.

Retesting the 32×32 trial with the corrected filter coverage still measured up to 1.06% more
BAS bytes and 0.82% more Kartverket bytes at matched PSNR for the partition-stage variant. The
filter issue does not account for those regressions.

## Filter contribution on the Kodak frontier

An independent AV1 decoder captured the pre-filter, deblock, and CDEF stages of the 1,440
archived Kodak files. The comparison uses the measured file-size and CPU brackets for all 24
full Kodak photos and ten checkpoints. At 0.35 bpp Frostmapper's mean deficit before filtering was
0.222–0.418 dB across those checkpoints. Its filters narrowed the matched deficit by
0.114–0.237 dB. At s1 the lead moved from −0.418 to −0.182 dB, and at s99 from −0.247 to
−0.134 dB. At 1 bpp the corresponding pre-filter and final leads were −0.250 and −0.082 dB
at s1, and −0.055 and +0.037 dB at s99.

A hindsight sweep used real AV1 headers and measured decoded RGB error for 18,172 combinations
of CDEF strengths and deblocking levels. The 192 operating points were the closest files to
0.35 and 1 bpp for each crop at s1, s8, s32, and s99. The sweep held AVIF length fixed. At
0.35 bpp, the mean best tested gains were 0.014–0.023 dB over the four speeds. The mean best
gain from CDEF tuning with deblocking fixed was 0.006–0.008 dB. Selection cost was excluded.

Nested 2×2, 4×4, 8×8, and 16×16 block means separate RGB error into spatial bands without
changing the total error. At s1 and 0.35 bpp the 1–4 pixel bands accounted for 73% of the
pre-filter excess squared error over libaom and 70% of the final excess. At s99 and 0.35 bpp,
56% of the final excess was chromatic error, measured in the two RGB directions orthogonal to
the neutral gray axis. The comparisons normalize each crop by its Frostmapper squared error.

Using the four quadrants' measured luma residual bias to adjust 16×16 and 32×32 split prices
lost 0.004–0.013 dB over the four speeds in the six-crop, equal-size pilot at 0.35 bpp. Using
that evidence only to choose between the existing cheap and full split searches changed mean
PSNR by 0.000 to −0.003 dB at 0.35 bpp. On 25-quality map sweeps, the two approaches needed up
to 3.03% more bytes on BAS and 1.80% more on Kartverket at the same PSNR, respectively.

The WebAssembly CDEF direction search now accumulates weighted line sums in integer SIMD and
uses integer dot products for cell error. Direction and contrast matched the scalar search
in 100,000 direct comparisons. The direction order, filter candidates, and search budget
accounting are preserved.

All 5,320 narrow and 564 wide files matched `85baf3a` byte for byte. The 232 extra encodes
across 18 styles and the 12 lossless elevation encodes also matched. All 960 archived
Frostmapper brackets from the Kodak frontier were reproduced. Mean narrow WebAssembly
instruction counts fell 0.62% on Kodak, 0.56% on BAS, and 0.35% on Kartverket. No narrow
or wide Kodak, BAS, or Kartverket comparison used more metered instructions.

Interleaved V8 timings averaged 1.44% less CPU on Kodak, 0.97% less on BAS, and 0.39% less on
Kartverket. The eight largest apparent map slowdowns were retested with warm encoders in 31
interleaved rounds per setting. Median CPU changes ranged from −1.81% to +0.29%, with duplicate
control changes from −1.09% to +0.95%.

## Fine residual and 32×32 zero-residual shortcut

The 32×32 zero-residual shortcut computes its cutoff with a step multiplier of 2. The forward
quantizer uses `f5`, which defaults to 0.5. A shadow quantization run preserved the original
output in all 366 encodes and measured the skipped candidates. Of 2,130 shortcut visits at
0.35 bpp across 24 Kodak crops and four speeds, 1,401 would have produced a nonzero seed level
and 267 would have produced a nonzero AC level. At 1 bpp the corresponding counts were 106
and 59 of 151. These counts include candidates discarded later in the search.

Using the forward quantizer's step in the shortcut changed equal-size RGB PSNR at 0.35 bpp by
+0.002, +0.001, −0.019, and +0.010 dB at s1, s8, s32, and s99 on the six-crop pilot. Eleven of
174 fixed-quality map encodes grew and lost visible PSNR. A DC-only alternative used the
existing trial price to buy a full measurement from a sampled residual mean. On `layers_bas6`,
it reproduced the full correction byte for byte when applied only to the first superblock.
At s32 and q40, two chroma DC corrections moved the reconstructed values by one sample
level, and the file grew from 503 to 511 bytes while losing 0.374 dB. The modified superblock
used 11.0 extra arithmetic bits and subsequent superblocks used 56.2 extra bits. Over 92% of
the increase in composited RGB squared error was outside the modified superblock.

Including the local RGB cross term and pricing error changes along outgoing prediction
edges left the same regression. On a 25-quality sweep of the worst cases, both variants
required 4.57% more bytes on BAS and up to 0.40% more on Kartverket at equal visible RGB PSNR.
Their largest mean gain on the photo pilot at equal size was below 0.010 dB, with a loss of
about 0.01 dB at s32. Changes to the price of unit luma coefficients based on frequency and
neighboring levels gained up to 0.012 dB at s1 and lost up to 0.027 dB at s8. Ranking the same
8×8 predictors using sampled residual spectrum gained up to 0.005 dB at s1 and lost up to
0.027 dB at s8. Both approaches had individual map regressions.

A separate priced trial kept only the first two directional AC coefficients and their
cross term. It left the affected BAS tile byte-identical. On the six-crop pilot, its mean
equal-size change stayed within 0.001 dB at 0.35 bpp and reached +0.002 dB at s32 and 1 bpp.
Two of the 174 map encodes grew and lost visible PSNR, with growth of 0.35% and 0.23%.
Mean metered work rose by 1.05% on BAS and 0.07% on Kartverket in that pilot.

Skipping split-rollback coefficient copies for lossy planes with zero EOB reproduced all
5,320 narrow, 564 wide, 232 additional style, 12 lossless elevation, and 108 native files.
Mean narrow WASM instruction counts fell 0.040% on Kodak, 0.279% on BAS, and 0.043% on
Kartverket. The V8 timing pilot showed small mean CPU increases. On the warmed recheck of the
ten largest map timing outliers, `layers_nor0z11` at s99 and q70 took 2.09% more median CPU
over 31 interleaved rounds, with a 0.38% difference between duplicate controls. The rollback
and residual changes remain experimental.

## Wiener loop restoration after CDEF

An experimental encoder wrote AV1 Wiener restoration for a 256×256 unit, with a separate
tap fit per plane. The fit used measurements of reconstructed pixels and RGB error. It
scored the integer tap candidates after CDEF and allowed for the cost of signaling them.
The independent decoder confirmed identical prediction, deblocking, and CDEF stages in
all 384 Kodak bracket pairs. The restoration model reproduced the decoder's final
pixels in all 384 files after using deblocked samples at internal stripe boundaries.

| Speed | Equal-size RGB PSNR gain near 0.35 bpp | Equal-size gain at 1 bpp |
|---:|---:|---:|
| 1 | +0.074 dB | +0.041 dB |
| 8 | +0.070 dB | +0.038 dB |
| 32 | +0.059 dB | +0.038 dB |
| 99 | +0.051 dB | +0.034 dB |

The comparison interpolates decoded PSNR in log AVIF size, including the actual
restoration symbols. Both arms bracketed the same size in 191 of 192 comparisons
across 24 Kodak crops. In two of those 191, the nearest common measured size was used.
The prototype used offline fits and a second range coder to keep the original rate
feedback during the encode. Interleaved V8 measurements with the taps already supplied
averaged 1.22% more CPU on Kodak, 1.27% on BAS, and 2.45% on Kartverket. These gains
therefore measure the equal-size potential before charging for the fit and its CPU.

Among 174 BAS and Kartverket pilot encodes, the offline fit changed the visible color
in 127 cases and improved PSNR in each changed case at the same quality setting. The
files grew by up to 1.09% on BAS and 0.28% on Kartverket. A 13-quality sweep of 16
selected cases bracketed equal visible PSNR for 15, with up to 0.20% extra bytes.
All decoded alpha samples matched the source.

Fitting only the first reconstructed 64×64 superblock caused losses even when its
post-CDEF samples were available. Fitting all pre-filter superblocks gained
0.010 dB near 0.35 bpp after the signaling allowance and still produced individual
map losses.

Fitting from one in 64 post-CDEF samples and scoring on an independent one-in-16 grid
recovered 0.026–0.043 dB near 0.35 bpp after a local rate-slope adjustment. The scoring
price included an uncertainty estimate across sixteen regions of each restoration
unit and the exact filtering of stripe boundaries. None of the 174 fixed-quality map
cases lost visible PSNR. The largest growth was 0.88% on a BAS tile. A 13-quality
sweep around 12 map settings measured up to 0.23% extra BAS bytes and 0.02% extra
Kartverket bytes at equal visible PSNR. At 1 bpp one Kodak crop lost 0.013 dB at the
same quality setting. Restoring a unit from measurements available after CDEF
remains experimental.

Skipping the residual peak calculation when an identity transform is unavailable
reproduced all 520 pilot files. Metered WASM instructions fell by about 0.05–0.12%
on average across the four speeds and three corpora. A warm V8 recheck still measured
2.50% more median CPU on `noveltiles_bas3` at s8 and q40, with a 0.27% difference
between the two controls. The peak optimization remains experimental.

## Late restoration decisions and CPU cost

An entropy replay allows the restoration decision to use the completed reconstruction,
with the original rate feedback intact. Both the stored block tree and a compact log
of entropy symbols reproduced the matching reference bytes on all 750 Kodak and map
inputs, with restoration enabled and disabled. The log resets between encodes because
the WebAssembly arena resets at each entry point.

When supplied with restoration taps, replaying the block tree cost 2.07% more CPU on
BAS, 4.76% on Kartverket, and 4.74% on Kodak than the two-coder prototype in the
interleaved pilot. The log of entropy symbols let the first pass track only the range
and emitted byte count. With the decision deferred, it still added 1.10–2.34% average
CPU relative to the stock encoder when it emitted no restoration symbols.

Frostmapper's reconstruction, deblocking, and CDEF models matched the independent
decoder on every visible sample in the captured pilot. The capture covered 48 Kodak,
78 BAS, and 90 Kartverket files. The remaining six BAS files used the stock lossless
path. Fitting the captured pixels offline reproduced the gains from fitting the
independently decoded pixels. The live prototype gained about 0.040 dB near 0.35 bpp
after the file-size allowance on six Kodak crops. Its initial implementation took
about 41% more CPU at that rate and 29% more at 1 bpp.

The first live fit also regressed `layers_bas0` at all six tested settings. It read
RGBA after invisible colors had been filled for prediction, so those filled samples
received positive weight. The fit now uses the original alpha for both the regression
and its validation. All six `layers_bas0` files then matched the baseline byte for
byte. None of the 174 map comparisons lost visible PSNR, and reconstruction before
restoration and decoded alpha remained identical. The rerun averaged 25.74% more CPU
on BAS and 18.20% more on Kartverket, so the restored coding path remains experimental.

Restricting CDEF modeling to disjoint fit and validation cells cut the extra CPU to
18.23% near 0.35 bpp on Kodak. The sparse variant selected no restoration on the
photo pilot. It increased size and lost visible PSNR on 28 BAS and 18 Kartverket
settings. The validation sample is too small for this fit.

A separate offline fit with AV1's self-guided restoration kernels gained
0.023–0.026 dB near 0.35 bpp on the six-crop pilot after estimated signaling costs.
That trial excluded fitting and encoding CPU.

The SIMD maximum-error check for partition stopping reproduced all 5,320 narrow
files, 564 wide files, and 232 additional style encodes. Mean narrow WASM instructions
fell 0.55% on BAS, 0.04% on Kartverket, and 0.05% on Kodak. On a 51-round warm recheck,
`fresh_bas4` at s1 and q70 still took 0.96% more median V8 CPU, with duplicate controls
0.34% apart. The outlined SIMD check and the literal range normalization also had
individual cases using more metered instructions. These optimizations remain
experimental.

## Partition pricing and independent 4×4 blocks

The split audit measured 163,208 trials across 24 Kodak crops and 29 map tiles at
four speeds and four qualities. It sampled one in four trials that the normal
price gate declined. On Kodak, 13 of 562 sampled bids paid off at s1, 9 of 541
at s8, none of 249 at s32, and 17 of 1,097 at s99. These counts cover blocks that
reached the price gate. They exclude branches removed by an earlier stop or
minimum block size.

The fit predicted split savings and work from the parent's measured reconstruction
error, quadrant contrasts, and sampled independent child prediction errors.
At the same measured split work on held-out tiles, a width-and-quality recalibration
increased the sum of the sampled savings by 0.026% relative to the existing price
model. The residual and child-prediction fits changed that sum by +0.009% and
−0.031%, respectively. These are changes in the sampled split savings.

Using measured residuals to revise the live bid and keeping separate feedback by
partition depth gained 0.013 dB at s99 and lost 0.011 dB at s32 and 0.35 bpp in
the six-crop equal-size pilot. Dense quality sweeps
of the affected map cases measured up to 0.13% more BAS bytes and 0.35% more
Kartverket bytes at equal visible RGB PSNR.

A priced trial offered independent 4×4 blocks where an 8×8 floor would otherwise
stop. It estimated the gain from each quadrant's own DC or axis prediction, then
compared the actual four-child cost with the parent. The strongest version gained
0.003 dB at s1 and 0.35 bpp and lost 0.008 dB at s8 and 1 bpp. The conservative
version needed up to 0.24% more BAS bytes and 0.05% more Kartverket bytes at equal
visible RGB PSNR on the affected settings.

Charging the block skip symbol in place of the omitted coefficient flags, including
for split transforms, changed the partition cost. Applying the same accounting
during chroma mode selection gave similar results. Both lost up to 0.018 dB on
the photo pilot at 0.35 bpp and needed up to 2.72% more BAS bytes and 1.66% more
Kartverket bytes on the affected tiles at equal visible RGB PSNR.

Shifting the AV1 chroma AC quantizer with a common qindex curve gained as much
as 0.014 dB at 1 bpp and lost up to 0.026 dB at other speed and rate combinations.
All three shifts introduced individual fixed-quality map cases that grew and lost
visible PSNR. The partition and quantizer changes remain experimental.

## Reuse source samples during 4×4 prediction scoring

The 8×8 split-transform ranking packs each 4×4 source block once in WebAssembly
SIMD. When the measured prediction edges are constant, all modes produce the same
prediction and reuse one sum of absolute differences. Candidate order, edge
filter cache operations, and work charges are preserved.

All 5,320 narrow and 564 wide Kodak, BAS, and Kartverket encodes reproduced the
same bytes. So did the 232 encodes covering 18 map layers, 12 lossless encodes,
108 native encodes, and 520 narrow encodes built without the Three-price flag.
The native work totals matched. The 960 Kodak encodes used to interpolate the
comparison with libaom also matched byte for byte. No image quality gain came
from the change.

In the narrow Three-price build, WASM instructions fell on average by 0.65% on
BAS, 0.22% on Kartverket, and 0.09% on Kodak. No individual case in the narrow,
wide, or extra map suites used more metered instructions. Interleaved V8 CPU
measurements averaged +0.16% on BAS, −0.90% on Kartverket, and −0.64% on Kodak.
The corresponding duplicate-control shifts were +0.65%, −1.39%, and −0.37%.
The 51-round warmed rechecks on selected map cases ranged from −1.22% to
+0.82% median CPU.

## Coefficient context changes and shared mode prices

The ordinary reverse quantization pass prices the current coefficient using
the levels already chosen later in scan order. An edit can also change the
symbol contexts used by up to five earlier coefficients. An experimental
second pass revised the retained AC levels using both costs. Its price deltas
agreed with a full transform symbol recost during 136 instrumented encodes.

With the extra work charged to the search, revising the last 16 scan positions gained
0.008 dB at s1 and 0.35 bpp on the six Kodak crops and lost 0.035 dB at s8 and
1 bpp. Revising the whole retained AC scan gained 0.019 dB at s99 and 0.35 bpp
and lost 0.045 dB at s32 and that rate. Equal-PSNR quality sweeps on selected
map outliers found up to 2.54% more bytes on BAS and 8.13% more on Kartverket.

Omitting the cost of the full scan from the work model gave six-crop equal-size
gains of 0.020 to 0.045 dB over four speeds and two rates. This diagnostic still
ran the extra pass. Testing a shortlist of joint AC edits gained up to 0.009 dB
and lost up to 0.070 dB with work charged.

Using the earlier base contexts within the ordinary pass, near its existing
decision threshold, gained 0.026 dB at s1 and lost 0.012 dB at s8 at 0.35 bpp.
The arm that checks all five relevant earlier positions averaged 0.48% more
WASM instructions on BAS and 1.88% more on Kartverket. Its largest same-quality
map file growth accompanying a PSNR loss was 1.03%. Dense sweeps on the
selected outliers found up to 1.56% more BAS bytes and 1.13% more Kartverket
bytes at equal visible RGB PSNR. The coefficient experiments remain outside
the encoder.

The ordinary luma trials reuse the same fixed neighbor and CDF state while
pricing plain mode syntax. The implementation shares those prices before
adding the candidate's luma mode, angle and transform-depth charges. An
instrumented pilot checked each returned price against the general
syntax-cost routine. The remaining palette and writer paths use their
existing price calculation.

The shared mode prices reproduced all 5,320 narrow and 564 wide files,
232 additional encodes across 18 map layers, 12 lossless files, and 520
ordinary encodes built without Three-price. The 108 native files and
modeled work counts matched. All 960 archived Kodak rate brackets matched.

Mean narrow WASM instructions fell 0.44% on BAS, 0.28% on Kartverket and
0.72% on Kodak. Every tested narrow, wide, extra layer, and ordinary encode
used the same or fewer metered instructions.

Interleaved V8 CPU averaged 0.77% lower on BAS, 0.35% lower on Kartverket,
and 1.54% lower on Kodak. The duplicate-control shifts were −0.02%, −0.29%,
and +0.71%, respectively. The 51-round warmed rechecks on the seven
largest initial map outliers ranged from −2.17% to +0.86% median CPU.

## Chroma directions and reuse of zero-slope residuals

On the matched-size and matched-CPU Kodak frontier, replacing Frostmapper's
chromatic error component with libaom's while holding its achromatic error fixed
gave 0.015 dB at s1 and 0.074 dB at s99 at 0.35 bpp. At 1 bpp the gains were
0.036 and 0.063 dB. A diagnostic that chose the smaller chromatic error for
each 8×8 region gave 0.113 and 0.134 dB at 0.35 bpp. These comparisons mix
decoded error measurements from two files and carry no signaling cost.

The chroma audit measured 60,493 sampled search visits with extra zero and
±3 angle candidates. The ordinary directional search was inactive at 5,456
sampled Kodak visits at s1 and 16,887 at s99. The extra candidates beat the
ordinary chroma coding cost at 821 and 5,657 of those visits. At the two
speeds, the broader directional set beyond the horizontal and vertical modes
accounted for about 42% of the modeled savings found by the audit. This is
local rate–distortion cost from the candidates actually tried. All audited
native encodes matched the uninstrumented output and work totals.

The priced additional trial kept the original candidates available. Its
stronger arm gained 0.061 dB at s32 and 1 bpp in the six-crop equal-size pilot,
with a 10.23% mean increase in metered work on the BAS pilot. A trial that
spent only a share of the work freed by repeated transforms gained 0.028 dB at
s1 and lost 0.011 dB at s32 at 0.35 bpp. It used 0.05% fewer metered instructions
on BAS and 0.33% fewer on Kartverket on average. Individual equal-PSNR map
sweeps found up to 0.29% more BAS bytes and 0.38% more Kartverket bytes.
The directional experiments remain outside the encoder. New alternatives
keep the original search available and use the Three-price budget for
added work.

When one plane's fitted CfL slope is zero, its transform candidate is identical
to that plane's DC trial. The encoder now reuses the levels and price and
replays the original modeled work for the effort controller. Both chroma mode
candidates therefore remain available with the same costs.

The change reproduced all 5,320 narrow files, 564 wide files, 232 additional
map encodes across 18 layers, and 12 lossless files. The 108 native encodes
matched in bytes and modeled work. All 960 archived Kodak rate brackets
also matched. The ordinary WebAssembly build without Three-price was
identical. Mean narrow WASM instructions fell 1.05% on Kodak, 0.54% on
Kartverket and 0.04% on BAS. The largest individual metered increase was
0.13% on a BAS tile.

Interleaved V8 CPU averaged −2.51% on Kodak, −0.43% on Kartverket and +0.23%
on BAS. Duplicate-control changes averaged −0.17%, −0.05%, and +0.70%,
respectively. The two slowest cases from the 51-round map recheck then ran
for 101 interleaved rounds each. Their median CPU changes were −0.13%
and −0.34%, with duplicate controls +0.81% and +1.43% apart.

## Remeasured Kodak frontier and additional luma angles

The 24 center crops were rerun with the original Frostmapper build from the
archived frontier, the build at `63491ff`, and libaom 3.12.1. All 2,400 files
matched the archived output for their respective codec. Five interleaved
calling-thread CPU measurements per bracket were taken after one warm-up pass,
with V8's baseline compiler disabled. All 480 current-build comparisons
were bracketed in both log file size and log CPU time.

| Frostmapper speed | RGB PSNR lead at 0.35 bpp | RGB PSNR lead at 1 bpp |
|---:|---:|---:|
| 1 | −0.140 dB | −0.080 dB |
| 8 | −0.136 dB | −0.073 dB |
| 20 | −0.109 dB | −0.089 dB |
| 32 | −0.026 dB | −0.099 dB |
| 42 | −0.059 dB | −0.090 dB |
| 46 | −0.065 dB | −0.055 dB |
| 50 | −0.090 dB | −0.033 dB |
| 68 | −0.109 dB | +0.037 dB |
| 99 | −0.129 dB | +0.037 dB |
| 100 | −0.131 dB | +0.040 dB |

Relative to the original Frostmapper build in this run, the current build
gained 0.006–0.020 dB at 0.35 bpp and 0.001–0.018 dB at 1 bpp at matched
size and CPU. Both Frostmapper builds decode to the same pixels at each
encoded quality. The changes above come from where their CPU budgets
intersect the libaom curve.

A shadow run measured six alternate angles in the winning directional mode
after the ordinary unsplit, split-transform and palette choices had competed.
The audit covered 7,250 such visits. The alternate with the next-lowest
SAD recovered 58–65% of the positive modeled local savings over the four
Kodak checkpoints. Removing four quadrant means from the pixel error for
ranking recovered 64–71%. This uses frozen syntax costs and measures local
rate–distortion decisions. An angle can still affect later searches when
chosen in a complete encode.

Buying one extra angle through Three-price gained 0.026 dB at s1 and lost
0.009 dB at s8 at 0.35 bpp on six Kodak crops. The ordinary leaf candidates
remained available. Dense sweeps of the affected map encodes found up to
1.46% more BAS bytes and 0.93% more Kartverket bytes at equal visible RGB
PSNR. A version limited to a share of the work freed by reusing DC chroma
transforms narrowed the largest measured increases to 0.03% and 0.41%.
It gained at most 0.009 dB on the pilot and lost 0.014 dB at s32 and 0.35 bpp.

Ranking two alternate angles after discounting the four quadrant means
gained 0.023 dB at s99 and lost 0.022 dB at s32 at 0.35 bpp. Adding this
ranking within the work reclaimed by DC chroma reuse still left individual
map files larger with lower visible PSNR. The additional angles remain
experimental.

AV1 signals one intra-edge-filter flag for the sequence. Forcing it on
matched the ordinary flag choice throughout the six-crop pilot. Forcing
it off shifted mean equal-size PSNR by −0.016 to +0.007 dB at 0.35 bpp and
lost 0.008–0.027 dB at 1 bpp. A direct preview of both flags used raw
prediction edges and sampled the change in best predictor SSE within each
tile. Using the better 8×8 preview switched 81 of 174 fixed-quality map
encodes away from the ordinary selection. Sixteen grew and lost visible
PSNR. A preview with the per-block DC error removed, and previews at
16×16 and 32×32, also had individual regressions. The existing signaling
policy remains in use.

## Reuse prediction buffers and defer the identity residual cutoff

The luma search keeps its winning prediction in one of two buffers as it
visits angles. It reads cached base predictions directly and reuses the
winning prediction in later transform trials. The transform search checks
the residual peak only if the identity transform could use the zero
shortcut. It applies the same cutoff and preserves the existing candidate
order, distortion values and work charges.

All 5,320 narrow and 564 wide files, 232 additional files across 18 map
layers, 12 lossless files, 108 native files and 520 ordinary WebAssembly
files reproduced the same bytes. The native work counts also matched.
The encoder reproduced all 960 Frostmapper rate brackets from the Kodak
comparison. Mean narrow metered instructions fell 0.28% on BAS, 0.23% on
Kartverket and 0.45% on Kodak. Every metered encode used the same or fewer
instructions.

Interleaved V8 CPU averaged +0.38% on BAS, −0.18% on Kartverket and −0.08%
on Kodak. The duplicate-control shifts were +0.09%, −0.66% and +0.24%.
The three largest map slowdowns in the 51-round recheck were measured
again in 101 rounds. Their median CPU changes ranged from +0.07% to +0.56%,
with duplicate-control changes from −0.52% to +0.67%.

## Priced superblock quantizer trials

The experiment kept the ordinary quantizer candidate and used Three-price
to buy at most one alternate per superblock. The ordinary candidate's
measured RGB error and coded rate selected the direction of the step.
The comparison used visible RGB squared error before the loop filters and
the arithmetic-coder rate measured from the same incoming writer state,
including the differential quantizer symbol. A same-quantizer replay
reproduced all 520 fixed-quality photo and map bitstreams.

The neutral signaling control kept the same decoded RGB quality on all
232 fixed-quality map encodes. Its mean file size change was +0.043% on
BAS and +0.005% on Kartverket. Its mean RGB PSNR change on the six Kodak
pilot crops ranged from −0.0010 to −0.0003 dB at matched size. An independent
decoder reproduced every coded pixel outside the skipped transparent tail
in 168 unfiltered checks of the four-index trial.

The table gives mean changes from the four-index trial at matched file
size. Work is measured in WebAssembly instructions. The eight-index trial
and a lower prior for buying the four-index trial had similar results.

| Speed | RGB PSNR at 0.35 bpp | Work at 0.35 bpp | RGB PSNR at 1 bpp | Work at 1 bpp |
|---:|---:|---:|---:|---:|
| 1 | −0.003 dB | +4.2% | −0.031 dB | +3.5% |
| 8 | −0.018 dB | +5.2% | −0.032 dB | +3.3% |
| 32 | −0.017 dB | +2.4% | −0.012 dB | +6.3% |
| 99 | +0.006 dB | +69.4% | +0.008 dB | +64.0% |

The fixed-quality four-index trial grew and lost visible RGB PSNR on 11
of 112 BAS encodes and 31 of 120 Kartverket encodes. A dense quality sweep
found +2.64% bytes at matched PSNR on the BAS tile `blind_bas11` at s8
and +4.97% on `fresh_nor3z11` at s99. The neutral control isolates the
signaling overhead. The measured cost comes from the additional search
and its effects on subsequent block decisions. The trials remain outside
the encoder.

## Reuse filtered edges in split-transform prediction

The four 4×4 source-reference blocks in the 8×8 split preview now keep
their own filtered and upsampled edges while modes and angles compete.
The effort controller still sees the work charged by the original cache.
The coded-coefficient context of a split quadrant also stops accumulating
once it reaches the context cap, and the final quadrant needs no sum.

There were 124,928 direct prediction and work-count comparisons with signed
overflow trapping. All 5,320 narrow and 564 wide files matched their
original bitstreams over the checked speed and quality settings. Another
232 files across 18 map layers, 12 lossless elevation files, 520 ordinary
WebAssembly files and 108 native files matched. The native work counts
also matched, and the lossless files decoded back to the original pixels.

Mean narrow WebAssembly instruction counts fell by 2.15% on Kodak, 1.02%
on BAS, and 0.46% on Kartverket. The largest increase on any narrow case
was 0.007%. On Kodak at s99, the mean reduction was 4.35%. The wide encoder
module grew by 3,533 gzip bytes.

The 24-crop retiming reproduced all 384 Frostmapper rate brackets at
s1, s8, s32, and s99, and freshly timed libaom on the same inputs.
At s99, equal-size CPU fell by 2.34% at 0.35 bpp and 4.31% at 1 bpp.
The matched-size, matched-CPU RGB PSNR leads were −0.125 and +0.051 dB.
The initial retiming showed CPU increases of up to 2.46% at s8 and s32.
An interleaved retest of 128 rate brackets with duplicate controls measured
mean case-median CPU changes of −0.44%, −0.71%, −0.06% and −3.11% at s1,
s8, s32 and s99, respectively.
On the selected map outliers, the longest retests found that
`noveltiles_bas3` at s8 and q40 took 0.93–1.05% more median CPU despite
using 0.05% fewer metered instructions and reproducing the same file.
Other retested map cases ranged from −2.56% to +0.94% in median CPU.

An experimental additional split mode kept the ordinary candidates and
used Three-price with a portion of the work freed by edge reuse. On the
six-crop pilot, the more conservative offer gained 0.003 dB at 0.35 bpp
and 0.018 dB at 1 bpp at s99 at matched size. Its change elsewhere ranged
from −0.002 to 0.000 dB. A dense sweep found a Kartverket tile requiring
0.145% more bytes at matched visible RGB PSNR. The added search remains
experimental.

## Combining completed chroma predictions

The encoder already codes a DC and a CfL residual for each chroma plane in
many blocks. In AV1 a zero CfL slope uses the DC predictor. The trial
combined the coded DC residual of either plane with the coded CfL residual
of the other, retaining the original DC and two-slope CfL candidates.
It used the actual sign and slope syntax prices and required no extra
prediction or transform.

A reject-only control matched all 232 map files. The version that also
required the changed plane's residual cost to stay flat or fall gained 0.013 dB at s1
and 0.35 bpp at the same size on six Kodak crops. It lost 0.006 dB at s8 and
0.010 dB at s32. Dense map sweeps found up to 0.087% more BAS bytes and
0.400% more Kartverket bytes at matched visible RGB PSNR. The trial remains
experimental.

## Pricing bits from local prediction residuals

A superblock's mean squared two-by-two diagonal residual was normalized
against the active AC quantizer step. Two continuous adjustments in
opposite directions used that measure to price the ordinary candidates.
Separate controls used a uniform weight and constant offsets of ±10%.

The stronger result reached +0.021 dB at 0.35 bpp and +0.031 dB at 1 bpp
at s99 at the same size on six Kodak crops. Metered work changed by
−0.88% and +2.33%, respectively. It lost 0.027 dB at s8 and 0.35 bpp.
The constant +10% control reached about +0.034 dB at both s99 rates and
lost 0.033 dB at s8 and 0.35 bpp. Dense map sweeps found up to 4.08% more
BAS bytes and 0.87% more Kartverket bytes at matched visible RGB PSNR
across the two adaptive trials.

On `fresh_bas8` at s1 and q70, applying the inverse adjustment only to the
first superblock of the second row reduced visible RGB PSNR by 0.767 dB
and added 36 bytes. Applying it everywhere reduced PSNR by 0.770 dB and
added 35 bytes. The single-superblock edit emitted 10 fewer bytes in its own
arithmetic-coded interval. Later changes included two 64×64 regions
changing their palette and partition choices, adding 23 and 28 bytes.
On `blind_nor1z8` at s8 and q70, one edited superblock raised squared error
by 797.6 inside its boundaries and by 3,493.6 elsewhere. Trace builds
reproduced the uninstrumented files. The pricing trials remain experimental.

## Chroma detail and 4×4 CfL moments

The WebAssembly path measures the existing two-by-two chroma detail with
integer SIMD. The shared CfL fit packs each 4×4 input into a vector so both
halves contribute to the moments without padding. Both changes preserve
the work charged to the search controller.

The audit compared the detail score against the scalar calculation on
520 pilot encodes. The CfL regression checks passed on native and
WebAssembly, and the ordinary build passed its speed-curve test.
All 5,320 narrow, 564 wide, 520 ordinary, 232 additional map-style and 12
lossless files matched exactly. The additional map files cover 18
layers. All lossless inputs decoded to the original RGBA.

Mean narrow metered instructions fell 0.088% on Kodak, 0.039% on BAS
and 0.132% on Kartverket. No checked encode used more metered instructions.
Interleaved V8 CPU averaged 0.43% lower on Kodak, 0.27% lower on BAS and
0.46% lower on Kartverket. Duplicate-control shifts were +1.34%, −0.66%
and −0.12%, respectively. The two largest map increases after 51 rounds
were measured again in 101 rounds each. Their median CPU changes were
−1.16% and −0.89%, with duplicate-control shifts of +1.24% and −0.12%.
The wide encoder module shrank by 278 gzip bytes.

## Filter simulation and local CDEF headroom

The SIMD deblock kernels matched libaom on 1,008,000 generated edge cases
covering the four AV1 kernel widths. In an independent decoder audit of 112
opaque encodes, the encoder's simulated deblock matched the complete
decoded planes, including frame edges and superblock seams. Deblocking
changed 2,470,838 samples in the audit.

Adding seam cells to the existing CDEF sample changed mean equal-size
PSNR on six Kodak crops by −0.00004 to +0.00844 dB at 0.35 bpp and
−0.00308 to −0.00112 dB at 1 bpp across s1, s8, s32 and s99.
One BAS case lost 0.089 dB at fixed quality. Updating the CDEF direction
when luma is deblocked and chroma is untouched had no effect on the
96 overlapping Kodak rate brackets. It changed individual map files.
Scoring the existing strengths with RGB-diagonal distortion or squared
alpha weights gained at most 0.0008 dB in the Kodak pilot. The opacity
weight lost 0.054 dB on one fixed-quality Kartverket case.

An offline decoded comparison tested eight pairs of primary and secondary
strengths per luma and chroma, plus the stock strengths, on the full Kodak
images. Each candidate retained the original deblock settings. Choosing
the best two paired luma and chroma presets per frame and assigning them
in hindsight by 64×64 region gained 0.015–0.022 dB at 0.35 bpp and
0.043–0.056 dB at 1 bpp across the four speeds at matched size. The
calculation charged 15 extra bytes for a two-preset header and indices.
Giving each region its own selection from all tested combinations
without signaling cost gained 0.030–0.037 dB at 0.35 bpp and
0.058–0.069 dB at 1 bpp. Both results exclude selection CPU.

## Chroma correction from the reconstructed luma mean

This trial used the sampled mean luma error inside each block to adjust
the transform targets of both chroma planes. The weight faded
continuously relative to the quantizer and the existing chroma target
weight. Two strengths were evaluated with the ordinary prediction and
transform options. On six Kodak crops the equal-size means ranged from
−0.007 to +0.021 dB. In the 232 map comparisons per arm at fixed quality,
one BAS file grew by 2.24% and lost 0.005 dB. An individual BAS loss
reached 0.198 dB. The correction stays experimental.

## Reusing CDEF cell measurements

The WebAssembly filter picker reuses the measured error for a sampled
cell when deblocking leaves its two-pixel neighborhood unchanged. Chroma
reuse also requires the same luma direction. Candidate strengths and work
charged to Three-price are identical.

All 5,320 narrow and 564 wide Kodak, BAS and Kartverket files, another 232
encodes across 18 map layers, and 12 elevation lossless files matched
byte for byte. The lossless files decoded to the original RGBA. The
ordinary WebAssembly module built without Three-price was identical.
Mean narrow metered instructions changed by −0.19% on Kodak, −0.27%
on BAS and −0.10% on Kartverket. Maximum increases on individual narrow
encodes were 0.073%, 0.004% and 0.013%, respectively.

In interleaved V8 timings across 40 cases per corpus, mean case-median CPU
changed by −0.96% on Kodak, −0.12% on BAS and −1.17% on Kartverket.
Duplicate-control shifts were +0.61%, +0.34% and −0.20%, respectively.
The two largest map increases in the 51-round retest were timed for 101
rounds each. Their median CPU changes were −0.39% and −1.21%.
Two Kodak retests measured +0.79% and +0.31% median CPU in 101 rounds.
The narrow and wide modules grew by 587 and 399 gzip bytes, respectively.

## Legacy class flags and 16×16 candidates

Three-price still inherits older tile-wide class flags for the
partition stop, early partition eligibility, luma mode and transform
eligibility, palette search, and the initial frame filters. An ablation
cleared the flags while retaining the controller inputs and the
sequence-header intra-edge choice. At s99 and 0.35 bpp, six Kodak crops
gained 0.228 dB at the same size, with a 33% increase in measured CPU.
On `fresh_bas10` at s1 and q70, size rose 9.23% and visible RGB PSNR
fell 1.91 dB.

Isolating the class condition on the initial whole-partition trial
accounted for most of the photo gain. At 0.35 bpp, equal-size gains on
the six crops were 0.235, 0.237, 0.145 and 0.229 dB at s1, s8, s32
and s99. Mean equal-size CPU changed by +0.4%, −4.9%, −2.0% and +20.7%.
At fixed quality, the isolated change grew one BAS file by 1.95% and
lost 0.112 dB, and grew one Kartverket file by 1.36% and lost 0.065 dB.

A subsequent trial evaluated the additional 16×16 parent after the
ordinary split and merge, using the existing Three-price offer
mechanism, the measured child cost and realized savings. The reject-only
control matched all 232 map files and 96 overlapping Kodak rate brackets.
Both price levels gained 0.120 dB at s99 and 0.35 bpp at the same size.
The stronger arm gained 0.009–0.020 dB at the other three speeds at that
rate. A 25-quality sweep on `fresh_nor7z11` found up to 2.00% more bytes
at matched visible RGB PSNR. The class ablations and additional parent
trial stay experimental.

Restricting the weaker trial to the first superblock of
`fresh_nor7z11` at s32 and q70 reproduced the complete changed file.
The only added parent attempt lost by 24.56 equivalent bytes and spent
5,616 modeled work units. The first superblock emitted the same number
of bytes. The controller raised its work price for the following
superblock, which spent 23,004 fewer modeled work units and emitted
200 more bytes. Composited RGB squared error fell by 99 inside the
first superblock and rose by 61,554 outside it. Native trace builds
reproduced the WebAssembly files.

A reject-only shadow run measured 59,645 optional parent trials with
unchanged files and modeled work. The figures include visits on
44 inputs. Ranking predicted savings per work unit from the measured
child cost and AC step, at the same 15% of sampled trial work on
held-out Kodak inputs, found 2.92 times the modeled savings of ranking
by child cost alone. The comparison used six folds grouped by input.

Using this bid in the live controller reproduced the original
`fresh_nor7z11` file. The higher bid setting gained 0.030–0.120 dB
at 0.35 bpp and 0.003–0.057 dB at 1 bpp across the four Kodak pilot
speeds at equal size. Other individual map limits still mattered. One
Kartverket file at s32 and q40 grew 0.79% and lost 0.005 dB. The maximum
metered CPU increases across the sampled map files reached 11.64% on
BAS and 16.49% on Kartverket. This trial stays experimental.

Two minimum work prices reduced trial spending at the slow end.
The more selective setting gained 0.012–0.048 dB at 0.35 bpp at the
same size. Its largest metered-work increases were 4.31% on BAS and
1.89% on Kartverket. In 25-quality sweeps it needed up to 0.39% more
BAS bytes and 0.84% more Kartverket bytes at matched visible RGB PSNR.
On `hold_nor3z10` at s32 and q40, the only superblock that accepted an
alternate emitted 10 fewer bytes. The other superblocks emitted 62
more bytes in total. The trace reproduced the WebAssembly bitstream.

## Shorter trials for an additional 16×16 parent

The full parent trial can skip chroma when its luma score, plus
partition syntax and less the maximum possible chroma mode credit,
already exceeds the ordinary split's score. A separate version also
limited the additional parent's luma search to one SAD-ranked mode.
Both kept the ordinary split and merge available.

The chroma cutoff retained a 0.031–0.069 dB mean equal-size gain at
s1, s8 and s99 and 0.025 dB at s32 on the six crops at 0.35 bpp.
The one-mode variant with a minimum work price reached 0.070 dB
at s99 and 0.006 dB at s32. At fixed quality it still grew
`fresh_bas10` by 0.73% and lost 0.024 dB. The more expansive one-mode
setting gained 0.096 dB at s99 and used up to 15.75% more metered
instructions on an individual Kartverket tile.

A separate accounting test charged all optional work to the remaining
frame budget and excluded it from calibration of the base options'
predicted effort. The tested versions lost 0.021–0.032 dB at s32
and 0.35 bpp and still grew `hold_nor3z10` by 0.77% at fixed quality,
with a 0.007 dB loss. These variants stay experimental.

Restricting the optional parent to one transform and ranking DC, smooth
and the most used child mode reduced its search further. The more
selective version gained 0.050 dB at s99 and 0.35 bpp at the same size.
The other pilot means at that rate ranged from −0.0002 to +0.016 dB.
On the targeted 25-quality map sweeps it needed up to 0.34% more bytes
at matched visible RGB PSNR.

With the exact prepass optimizations below included, the same search
still used 6.31% more metered instructions than the original encoder
on one held-out relief tile. On a held-out Kartverket tile it added
0.45% to the file size and lost 0.008 dB at fixed quality. The screen
covered 1,152 encodes outside the map pilot, including 18 extra layers.
Decoded output from the native trace matched WebAssembly. On the relief
outlier, 157 trials ran and 39 won. Chroma accounted for 0.5% of the
measured trial work. On Kodak crop 07 at s99 and q25, chroma accounted
for 50% of the work in 134 trials.

## Vectorized ramp prepass and shared luma extrema

The WebAssembly prepass computes the existing 3×3 range and gradient
tests in integer SIMD. Its 8×8 luma minima and maxima also supply the
existing coarse-partition range check. The scalar path computes the
range from pixels when the prepass did not run. The search controller
charges the same work for the same decisions.

The scalar and SIMD prepasses agreed on all cells in 520 pilot encodes
and 124 generated frames. On the generated frames, another 66,960
comparisons checked cached and pixel-scanned ranges across block sizes,
image edges and thresholds.

All 5,320 narrow and 564 wide Three-price files matched, along with
520 ordinary files, 232 encodes across 18 extra layers and 12 lossless
elevation files. The lossless files decoded to the original RGBA.
Another 108 native files matched both bytes and modeled work.
Mean narrow metered instructions changed by −3.12% on Kodak, −4.52%
on BAS and −1.67% on Kartverket. Across the extra layers the change was
−2.33%. The largest metered increase among the WebAssembly comparisons
was 0.002%. The narrow and wide module sizes fell by 1,201 and 1,725
gzip bytes, respectively.

Across 40 interleaved V8 cases per corpus, mean case-median CPU fell
3.78% on Kodak, 4.71% on BAS and 2.04% on Kartverket. Duplicate-control
shifts were −0.22%, −0.66% and −0.75%, respectively. After 51 warmed
rounds, the ten retested map cases ranged from −2.91% to +0.21% CPU.
The ordinary build passed its public speed-curve test, and the native
and WASM CfL checks passed.

## Matched Kodak rate and CPU after the ramp optimization

All 2,400 timing brackets matched their archived bitstreams. Each
bracket had five interleaved calling-thread CPU samples after warm-up.
All 480 comparisons across the 24 Kodak center crops were bracketed in
file size and CPU time against native libaom 3.12.1.

| Frostmapper speed | RGB PSNR lead at 0.35 bpp | RGB PSNR lead at 1 bpp |
|---:|---:|---:|
| 1 | −0.116 dB | −0.048 dB |
| 8 | −0.104 dB | −0.023 dB |
| 20 | −0.089 dB | −0.038 dB |
| 32 | +0.008 dB | −0.080 dB |
| 42 | −0.037 dB | −0.070 dB |
| 46 | −0.064 dB | −0.037 dB |
| 50 | −0.081 dB | −0.014 dB |
| 68 | −0.106 dB | +0.049 dB |
| 99 | −0.122 dB | +0.052 dB |
| 100 | −0.123 dB | +0.052 dB |

At 0.35 bpp the new Frostmapper build averaged 1.53–4.60% less CPU
at equal size across the checkpoints. At 1 bpp the full comparison
measured increases of 0.33%, 0.92% and 0.63% at s42, s99 and s100.
A warmed recheck used 11 interleaved rounds per bracket and two
identical controls for all 144 brackets behind those three points.
Mean equal-size CPU instead fell 2.25%, 1.67% and 1.26%. The two
controls were 0.13–0.14% apart on average. The largest increase on
any single crop in the recheck was 0.53%.

## Matched transform coverage and local parent bids

The decoder compared pre-filter and final error against the same source
pixels and inspected the coded transforms on the 24 center crops. The
curves used the measured file-size and CPU brackets at s1, s8, s32 and
s99. PSNR interpolation was applied to the total error. For spatial
analysis, each interpolated error map was scaled to that total.

At 0.35 bpp, s1 and s8 spent about 175 and 168 more bytes on luma
coefficients than native libaom. Their active 8×8 luma transforms
covered 30.0 and 27.3 percentage points more of the crop, while active
16×16 transforms covered about 21 points less at each speed. In 8×8
cells where libaom used more 16×16-or-larger transforms, the weighted
excess final error was 1.17% and 1.08% of Frostmapper's total final
squared error. The weights were the positive area-share differences
within each cell. At s99 and 0.35 bpp, libaom's rectangular partitions
covered 19.1% of the crop and overlapped excess final error equal to
1.13% of Frostmapper's total. Rectangular coverage was below 0.2% at
the three faster speeds. These spatial overlaps measure association
between local error and syntax choices.

At 0.35 bpp, excess total squared error relative to libaom fell from
8.37% before filtering to 2.58% after filtering at s1. At s99 it fell
from 5.55% to 2.75%. At s1 the cells with more directional coverage in
libaom accounted for excess error equal to 2.24% of Frostmapper's total
pre-filter squared error and 0.30% of its final squared error.

A reject-only replay evaluated 81,298 cheap 16×16 parent trials across
86 inputs with identical output and modeled work. The baseline offer
used the measured child cost and active AC step. Adding the selected
predictor's SAD recovered 11.5% more modeled Kodak savings at 5% of
the sampled post-prediction work and essentially the same savings at
15%. Adding child partition, palette, skip and mode counts along with
sampled residual measurements gained 7.3% at 15%. Folds kept whole
inputs together. Another 18 map layers were reserved for validation.

The live arm using child coding decisions before entry and SAD before
the transform gained 0.006–0.070 dB at 0.35 bpp at equal size on six
Kodak crops. The 1,152 held-out map comparisons included a Kartverket
grey raster tile that grew 0.62% and lost 0.023 dB. A relief tile used
13.95% more metered instructions and lost 0.073 dB at the same quality
setting. The preliminary SAD score alone changed the result for only
a few rate brackets. These bids stay experimental.

A second arm raised the existing Three-price charge as the current
superblock accumulated optional work. The multiplier was one plus the
squared ratio of spent optional work plus half the proposed trial work
to the baseline superblock work scale. The original child partition
remained available. This reduced the s8 relief outlier from 118 to nine
parent trials and from 13.95% to 0.62% extra instructions at q40.
The photo pilot gained 0.049 dB at s99 and lost 0.010 dB at s32 at
0.35 bpp and equal size.

An ordinary leaf evaluation compiled separately from the optional
parent preserved its output in all 1,152 held-out comparisons. It
reduced a 3.98% instruction increase on a grey tile with zero parent
trials to 0.001%.
On a 25-quality sweep at matched visible RGB PSNR, the Kartverket tile
still needed 0.56% more bytes at s99. On the relief tile, the s8 point
needed 0.19% more bytes, and the low-quality s99 point saved 1.09% in
bytes and used 8.44% more metered instructions. The specialized arm
stays experimental.

Scoring the luma DCT's one-coefficient cases using their actual rounded
reconstruction gained 0.023 dB at s1 and 0.35 bpp and lost 0.018 dB at
s32 and that rate. On a BAS tile it lost 0.260 dB at a fixed quality
setting. The trial remains experimental.

## SIMD trials for DC reconstruction

A WebAssembly trial copied the predictor and added the rounded DC
residual in one pass. Another loop packed 16 residual samples per
iteration for transforms at least 16×16. The combined trial produced
identical bytes in 6,636 encodes across the narrow, wide, ordinary and
additional-layer checks. Another 12 lossless elevation files matched
and decoded to the original RGBA. Mean narrow metered instructions
fell 0.47% on Kodak, 0.24% on BAS and 0.20% on Kartverket.

The combined trial increased warmed V8 calling-thread CPU by 1.74%
on `noveltiles_bas3` at s8 and q40 after 51 paired rounds. Two narrower
forms using only the fused DC path or tightly packed local
reconstruction still cost 2.38% and 1.57%, respectively, on that case
in a 101-round recheck with duplicate controls. The duplicate-control
shift was 0.44%. The SIMD reconstruction changes stay experimental.

Vectorizing the eight existing intra direction scores and their strict
rank comparisons matched all 5,320 narrow files. Mean metered
instruction savings were below 0.01% on each corpus. A 101-round
warmed recheck on `noveltiles_bas3` at s32 and q40 measured 1.89%
higher median CPU, with duplicate controls within 0.40% of the first
control. The trial stays experimental.

## Pricing truncated coefficient blocks

A native reject-only audit recomputed the coefficient symbol prices
for 16.34 million rate-distortion quantization visits in 1,332 encodes.
It reproduced every file and modeled work count. Removing the tail
changed the estimated rate for 28.5% and 29.0% of Kodak luma trials at
s1 and s8. At those speeds the uncorrected luma rate was low by about
0.10% in aggregate, and the sum of absolute errors was 0.52–0.53% of
the estimated luma rate. These counts include trials discarded later.

Repricing the retained coefficients after trimming gained 0.018 dB
at s1 and 0.35 bpp at equal size on six Kodak crops. It lost 0.012 dB
at s8 and 0.017 dB at s32. Removing the repricing work from the
controller's ledger changed those results to +0.021, −0.010 and
+0.002 dB. The diagnostic still executed the repricing. Charging the
neutral-context DC sign separately gained 0.013 dB at s1 and lost
0.009 dB at s99 and 1 bpp. Repricing only the DC base-range context
after an AC tail cut changed mean PSNR by less than 0.005 dB at each
pilot point. These changes remain experimental.

On a 25-quality Kartverket sweep, full repricing needed 2.12% more bytes
and 1.20% more metered instructions at matched visible RGB PSNR.

## Whole transforms after a successful 16×16 merge

The matched transform audit distinguished prediction-block size from
transform size. At 0.35 bpp and s1 and s8, about 27.3% of the crop had
an active transform at least 16×16 in libaom and an active smaller
transform inside a block at least 16×16 in Frostmapper. Smaller
Frostmapper blocks accounted for another 5.57 and 4.60 percentage
points. The overlap uses the product of interpolated syntax coverage
at each 4×4 position.

A trace reproduced the 384 archived Frostmapper bitstreams and recorded
ordinary 16×16 trials. Only 0.020 and 0.031 percentage points of the
27.3% overlap had a viable ordinary 16×16 trial at s1 and s8. A prior
optional parent trial ran only after the merge declined, leaving this
comparison untested.

An additional trial kept the successful merged candidate available and
tested one 16×16 DCT in its selected luma mode. The controller's work
premium at s99 bought every offered trial even with a zero savings
prior. For example, on Kodak crop 07 at s99 and q30, the zero-prior
build ran 51 optional trials and selected 27. A positive charge that
discounted the work premium and rose with optional superblock work
restored the control. Its zero-prior build reproduced 232 map files
and 96 Kodak rate brackets.

The wider local charge gained 0.060, 0.018, 0.014 and 0.043 dB at
0.35 bpp and equal size at s1, s8, s32 and s99 on six Kodak crops.
Among 1,152 held-out map comparisons, one winter raster tile grew
0.42% and lost 0.025 dB at the same quality setting. Another tile
used 8.06% more metered instructions with 2.51% fewer bytes and
0.087 dB lower PSNR.

Dense matched-PSNR sweeps found a winter raster case needing 0.55%
more bytes and a Swisstopo case using 9.55% more instructions while
saving 0.52% of the bytes. On the Swisstopo case, six optional trials
accounted for 5,771 of the 111,609 extra modeled work units. One later
superblock added 112,611 modeled units with zero optional trials.
Replaying the original superblock work prices reduced net extra work
to 2,463 units. A winter raster case fell from 119,953 to 7,095 extra
units under the same intervention. The IGN scan at s99 retained its
increase under replay, with 256,752 of 389,948 excess modeled units
coming directly from 124 optional trials.

A shadow run recorded 49,203 additional whole-transform trials across
70 inputs and preserved their bitstreams. Predicting savings per work
from settled luma cost and the active quantizer step was the reference.
Adding the sum of the four child end positions recovered 5.7% more
modeled Kodak savings at 5% of the sampled work and 2.2% more at 15%.
It found 6.6% more savings on held-out layers at the latter budget.
Adding sampled prediction variance and reconstruction differences
performed worse than these three measurements on held-out layers.

The fitted bid and an arm that reuses the ordinary chroma prediction
when it is independent of luma were timed again with the ordinary
encoder and native libaom. All 408 rate brackets reproduced their
archived files. Each had nine interleaved CPU samples after warm-up.
All six crops were bracketed on both axes at every checkpoint.
Each arm's lead uses libaom interpolated at its measured size and CPU.
The table gives the change in that lead relative to the ordinary encoder.

| Speed | Wider fitted bid gain over current at matched size and CPU, 0.35 bpp | Reused chroma gain over current at matched size and CPU, 0.35 bpp |
|---:|---:|---:|
| 1 | +0.085 dB | +0.052 dB |
| 8 | +0.083 dB | +0.057 dB |
| 32 | +0.054 dB | +0.029 dB |
| 99 | +0.048 dB | +0.033 dB |

At equal size and 0.35 bpp, CPU rose 3.00–12.06% with the wider fitted
bid and 1.60–2.90% with chroma reuse. In 1,152 held-out comparisons,
the middle fitted bid used up to 8.06% more metered instructions.
Chroma reuse averaged 0.057% more instructions, with a 12.64% increase
on one IGN scan at fixed quality. At matched visible RGB PSNR, that
scan still used 12.19% more instructions and a Kartverket tile needed
0.92% more bytes. The whole-transform trials remain experimental.

### Trying the whole transform earlier

A priced trial tested the whole luma transform before the four split
transforms. The original split remained eligible. A lower bound based
on the split's accumulated luma cost and maximum remaining chroma
credit identified 26 safe luma exits and 745 chroma omissions in
12,740 Kodak trials. The skipped operations recovered 3.3% of the
additional modeled work. Sharing the identical DC chroma prediction
when the precision target was independent of luma preserved all
audited decisions. The shared early trial still used 3.11% more
metered instructions on its worst pilot map case. The arm that also
opened more trials at low work prices increased one Kartverket file
by 0.78% while losing 0.135 dB at the same quality setting. These
arms remain experimental.

The C++17 signed arithmetic correction in `76b9d5e` reproduced the
stored AVIF and metered work for 5,320 narrow and 564 wide Three-price
comparisons. It also reproduced 520 ordinary comparisons and 12
lossless encodes. The negative savings and negative work-price cases
passed the signed shift and signed overflow sanitizers.

## External app comparison at 5f9ee1d

The candidate is a fresh narrow Three-price build of `5f9ee1d`.
The reference is the bundled app WASM from `main` at `91c1ad8`,
assumed to be the external report's reference. The candidate gzips to
102,756 bytes versus 97,984 for the app, an increase of 4.87%. The
regional sample uses 49 new Kartverket tiles from Telemark, Sunnmøre
and Hardanger. The supplied report omitted its tile coordinates and
timing setup. The regional sample therefore measures the same areas
without claiming tile-for-tile reproduction.

The table reports mean per-tile changes at the app's q70 visible RGB
PSNR. Candidate quality is interpolated between adjacent quality
settings where necessary. CPU is the median of five interleaved
warmed WASM thread measurements at each point.

| Sample | s20 bytes | s20 CPU | s50 bytes | s50 CPU | s99 bytes | s99 CPU |
|---|---:|---:|---:|---:|---:|---:|
| 66 archived Kartverket tiles | −3.76% | +12.64% | +2.62% | −42.66% | −2.83% | +10.57% |
| 32 archived Kartverket tiles at z10–11 | −3.05% | +13.76% | +3.73% | −44.62% | −2.78% | +7.25% |
| 49 new regional Kartverket tiles | −1.43% | +13.49% | +6.06% | −46.87% | −2.73% | +3.83% |
| 32 new regional Kartverket tiles at z10–11 | +0.19% | +9.78% | +7.28% | −48.75% | −2.16% | +0.29% |

At s50 the largest matched-PSNR increase was 22.25% on Telemark
z11/1065/596. The archived tiles' reference averaged 97.7 ms at s50
and 96.5 ms at s99. The candidate averaged 54.8 and 104.6 ms.
At s99 one newly sampled regional tile used 27.5% more CPU.

A second sweep tested 24 z10–11 tiles at additional candidate speeds.
At the old s20 CPU and PSNR, the candidate averaged 1.94% larger
on the 10 bracketed regional tiles and 1.74% larger on the five
bracketed archived tiles. Six of the 24 tiles had no tested candidate
point as fast as the reference at that PSNR. At the old s50 budget,
the best measured candidate point at or under that CPU averaged
1.50% fewer bytes on the 16 regional tiles and 2.09% fewer on the
eight archived tiles. Those points use per-tile CPU matching across
the tested speed grid. Four tiles still needed more bytes at the
s50 CPU limit, with a worst case of 2.31%. At the s20 CPU limit,
the worst feasible loss was 10.95% on Sunnmøre z11/1058/568.

For heavily textured tiles at s20, the controller's projected work
floor was about 1.69 million units against about 0.31 million
requested. Increasing the price ceiling enough to reduce measured
engine work increased the equal-PSNR byte count. Increasing the
midrange work allowance recovered part of the s50 size difference.
Reducing the s99 allowance or charging more for optional trials
traded away compression. These are diagnostic variants. They leave
the reported per-tile regressions open.

V8 profiles of the targeted tiles attributed 29% of sampled s20 time
and 43% of s99 time to transform coding, including inlined work.
Palette smoothing accounted for 6% and 5%. An exact SIMD variant for
the block range, ramp predicate and chroma statistics reproduced
807 map rate-bracket files. It and five exact palette and transform
shortcuts reproduced 184 additional encodes per arm, including odd
image dimensions, alpha and Kodak crops. The timed gains were small
and varied by setting. These trials do not recover the s20 overhead.

Global size optimization compiled to 91,026 bytes gzipped at `-Os`
and 88,686 at `-Oz`. The output hashes matched in the diagnostic
sweep. In a separate run with V8's optimizing compiler active from
the start, the 20 regional tiles averaged 3.5–6.3% more CPU at
`-Os`, and 9.2–13.1% more at `-Oz`, across the three speed anchors.
Binaryen post-link `-Oz` produced 100,558 bytes gzipped, leaving
2.63% of growth over the app build. All 72 tested files matched the
fresh candidate. Median paired changes across the 20 regional tiles
were +2.04%, +3.02% and +3.33% CPU at s20, s50 and s99, respectively.
The identical control's medians were −0.18%, −0.40% and +0.65%.

### Where the s20 work went

Clang/LLD 19 rebuilt the bundled `91c1ad8` WASM byte for byte. Counter
builds of both revisions reproduced all 216 matched-PSNR bracket
files for the 24 diagnostic tiles. Applying the same next-branch
operation weights to both builds, mean modeled s20 transform work
fell from 1.064 million to 1.033 million units per tile. Predictor
work fell from 184,130 to 149,588. Palette work rose from 335,690
to 436,971, or 30.2%. Exact map pricing for palette ranking and
palette smoothing accounted for 115,022 modeled units per tile.
These are weighted operations. The timing runs measure CPU directly.

A bitstream-exact trace recorded 35,513 palette refinement visits.
On the 12 regional tiles in that trace, 68.8% of the s20 refinements
changed at least one map entry. At the active local work price,
59.7% repaid their measured work in frozen-CDF rate–distortion
savings. The trace includes blocks that the partition decision
discarded.

Pricing the existing refinement at the block through Three-price
preserved the raw palette and reallocated work across the speed
curve. The stricter bid reduced modeled work by 4.39% across the
24 s20 comparisons at equal PSNR versus ordinary `5f9ee1d`.
Files averaged 0.58% larger. The largest increase was 1.48% on
Sunnmøre z11/1061/566. Omitting all smoothing in a diagnostic
control saved 4.80% of modeled work and raised bytes by 0.65%.
In a warmed V8 comparison on the 20 regional tiles, the stricter
bid reduced the s20 CPU delta against the app from +13.16% to
+5.34%. Matching the old CPU limit over five candidate speeds
made 22 of 24 tiles feasible, versus 20 for ordinary `5f9ee1d`
in the same run. On the regional sample the best measured points
under budget still averaged 2.86% larger. One newly feasible
Hardanger tile needed 9.77% more bytes. The bids remain experimental.

Four exact coefficient trials covered context clearing, reusing
4×4 SIMD for lossy symbol costs, and constant-residual DCTs.
Each reproduced the 184 odd-size, alpha and Kodak parity encodes.
A transform trace found exactly constant residuals accounted for
0.32% of modeled s20 Lee DCT work on the 12 diagnostic map tiles.
Including every block with identical rows or columns raised that
to 0.33%. The exact 4×4 context and matrix trials showed small timing
shifts, some also seen in the duplicate controls.

### Luma-mode headroom on the follow-up branch

A reject-only audit tested already-predicted modes that the ordinary
shortlist did not transform. It kept the ordinary prediction,
transform, split and palette choice. All 207 encoder outputs matched.
Among the sampled Kodak visits at q35 with at least one untried
mode, a better local candidate existed in 15.2%, 18.5%, 30.4% and
33.9% at s1, s8, s32 and s99, respectively.

Sorting those candidates by SAD alone recovered 48.0%, 48.6%,
45.9% and 29.8% of the best observed local savings. Adding the
known mode signaling cost, normalized by the local prediction
error and quantizer, recovered 53.9%, 57.3%, 61.4% and 72.5%.
The same proxy improved recovery on the BAS and Kartverket
samples. Savings use block-local rate–distortion units with
frozen CDFs.

Two live variants priced one additional mode against the existing
Three-price budget. Both kept the ordinary candidates available.
On six Kodak crops at 0.35 bpp, their largest equal-size gains
were 0.020 dB at s99. The lighter bid used 5.2% more s99 CPU at
that rate, and gained 0.013 dB in the lead over libaom when the
comparison also matched CPU. At 1 bpp its s99 lead fell 0.016 dB.
At s99 the live variants used about 4% more metered instructions
on the Kartverket pilot and 5% more on BAS at fixed quality.
The additional modes remain experimental.

### Narrow WASM palette prediction

Commit `34f0ca2` uses WASM byte shuffles to expand palette indices
to pixels. All 5,320 narrow Three-price comparisons reproduced the
original file, as did 304 narrow ordinary comparisons and 232 more
encodes on 18 map layers. The wide module reproduced the original
WASM byte for byte.

Mean narrow metered instructions changed by −0.236% on Kartverket,
−0.162% on BAS and −0.009% on Kodak. The largest increase on the
18-layer suite was 0.0008%. The narrow module was 110 bytes smaller
gzipped. In 101-round CPU rechecks of four selected map cases,
the change ranged from −0.08% to +0.86% relative to the mean of
the two identical controls. The controls differed by up to 6.64%
on one case, and by less than 0.27% on the other three.

### Palette statistics prepass

Commit `b7ab33e` measures the same four most frequent colors in
each 8×8 unit using WASM byte lanes. When the scan finds at most
four colors it has counted every pixel, so the sum is the block
area. The ordinary narrow module is identical. All 5,320 narrow
and 564 wide Three-price comparisons reproduced the encoded bytes.
An additional 232 encodes on 18 map layers also matched, as did
12 lossless elevation comparisons checked against the input pixels.

Over the broad narrow sweep, mean WASM instructions fell 0.435%
on Kodak, 0.310% on BAS and 0.207% on Kartverket. No measured
instruction count increased, including on the additional map layers.
Gzipped Three-price WASM shrank by 156 bytes in the narrow build
and 148 bytes in the wide build. In four 101-round V8 rechecks,
three map cases changed −0.98%, −5.11% and −0.47% against the average
of the two identical controls. The selected Kodak case changed
+0.31%. The control difference ranged from 0.04% to 4.17% in
absolute terms. The CfL regression checks passed on native and WASM.

### Early 16×16 candidates and merge work

Ranking the existing luma and split shortlists with prediction
error and mode signaling cost, without adding transform slots,
changed the matched-rate, matched-CPU lead over libaom by −0.002
to +0.021 dB on six Kodak crops at 0.35 bpp across s1, s8, s32
and s99. The largest equal-PSNR file growth was 1.66% on a BAS
case and 0.87% on a Kartverket case at s99.

Allowing the 16×16 transform wherever the coarse range gate
excluded it, subject to the existing partition size setting,
increased the 0.35 bpp lead by 0.230, 0.231, 0.140 and 0.205 dB
at the four speeds on those crops. This diagnostic used the
ordinary early stop after trying the new parent. When the original
split and merge search were kept available, s1 still gained
0.194 dB against the matched libaom frontier, and used 16.01 ms
at equal size against 12.11 ms for the control. Individual
Kartverket cases took up to 36% more metered instructions with the
early stop and 51% with the search preserved.

A trace reproduced all 424 files from the search-preserving
variant. It measured both the realized split and the ordinary merge.
A pooled fit used the source luma range divided by the AC step,
and the AC step itself, to estimate the 16×16 candidate's return.
At s99 the highest-ranked 15% of sampled work captured 32.5% of
the Kodak and 75.3% of the Kartverket modeled savings in held-out
images. A live bid that kept both ordinary searches available had
the same matched-PSNR size and at most 0.045% more metered work
in the 45 Kartverket s1, s8 and s32 cases. The early-stop bid improved the
lead on the six crops by 0.172, 0.127, 0.059 and 0.206 dB at 0.35 bpp,
with individual matched-PSNR work increases of 16.58% on BAS and
13.95% on Kartverket at s99.

An exact work trace found that luma recoding for 16×16 merges used
6.43% of modeled s99 work on Kodak crops at q35, returning 0.30 modeled
bytes per 1,000 units. The competing 8×8 transform trial used 0.94%
and returned 0.89 bytes per 1,000 units. The analogous Kartverket
merge recode at q70 used 1.63% and returned 0.02 bytes per 1,000 units.
These are local estimates before the enclosing partition is chosen.

Charging the merge recode against the measured transform opportunity
and spending some of the freed work on whole transforms reduced
mean s99 CPU by 3.7% at 0.35 bpp with the split search preserved.
The lead improved 0.015 dB. One BAS case still used 16% more metered
work. Restricting the purchase to work credited from recodes forgone
in the same superblock lowered each matched-PSNR work increase in
the 116-case map pilot to at most 0.43%. It still raised one BAS file
0.94% and one Kartverket file 0.23%. At 0.35 bpp the 75%-credit
variant changed the matched lead by +0.006, −0.016, −0.024 and
−0.026 dB. The conservative credit recovered less. The search
variants remain experimental. The `hold_bas4` s32 and `fresh_nor3z11`
s8 regressions occurred with zero additional whole trials. Both
losses came from raising the incumbent merge price.

A second bitstream-exact trace covered 23,896 recodes across 424
encodes. Ranking with the offered saving, local luma gradient
relative to the quantizer, and agreement among the child modes
captured 74.6% of the s99 Kodak and 70.6% of the s99 Kartverket
modeled savings at half the sampled work. The existing adaptive
bid captured 60.8% and 13.9%, respectively. The fit held out
whole images. The trace observes only recodes that the ordinary
encoder bought, so a live decision still needs a paired check.

Two live bids gave more favorable prices to low luma gradients
relative to the active quantizer and kept the recode's original
activation requirement. The lighter bid changed the 0.35 bpp
matched lead by +0.004, −0.053, −0.009 and −0.009 dB. Equal-PSNR
bytes rose by up to 2.23% on BAS and 1.60% on Kartverket. The
held-out return ranking alone did not predict these full-encode
outcomes.

Keeping the incumbent merge available allows a partial split to stop
once its accumulated cost exceeds the new parent and a visited child
has already made the merge ineligible. This bound reproduced every
file in the 96 Kodak rate brackets of the unpriced parent variant.
At 0.35 bpp its s32 and s99 CPU fell from 21.10 to 19.52 ms and
68.07 to 66.25 ms, respectively. It was slower at s1 and s8. The
priced version still added up to 16.86% metered work on BAS and
15.72% on Kartverket at s99 and matched PSNR. The bound leaves
the cost of deciding when to buy the extra parent unresolved.

An exact two-color palette smoothing trial reused four short
context lookups for the original index and its sole alternative.
The 520 pilot encodes matched. Mean metered instructions dipped
0.14–0.17% on BAS across the four speeds and 0.01–0.02% on
Kartverket. The worst Kartverket change was +0.039%. Gzipped
WASM grew by 515 bytes. The trial remains experimental.

### Low-frequency 16×16 candidates

The existing optional whole transform was tested against cheaper
candidates with only DC or the lowest two frequencies per axis.
Both used the measured prediction residual, quantized the projected
coefficients, and measured the error after inverse transform and
clipping. The control with the new candidate disabled reproduced all
116 map pilot files. On six Kodak crops at 0.35 bpp, the full transform
improved the lead at matched size and calling-thread CPU by
0.027–0.082 dB across s1, s8, s32 and s99. The DC and four-coefficient
variants changed it by −0.013 to +0.005 dB.

Two wider trials computed a 4×4 or 8×8 corner of the forward transform
by truncating Lee's recursion. They kept the original split and merge
eligible and recorded incumbent merge work and savings separately.
The 8×8 corner changed the matched lead at 0.35 bpp by +0.025,
−0.015, +0.011 and −0.010 dB at the four tested speeds. At 1 bpp its
s8 and s32 gains were 0.037 and 0.031 dB. At matched map PSNR, it
increased metered work by up to 3.54% on Kartverket and 2.53% on BAS.
The largest byte increase was 0.48% on BAS. The restricted coefficient
sets remain experimental. The Kartverket work outlier bought two
additional trials at q70 and rejected both. They accounted for
1,370 modeled work units, about 0.10% of the baseline tile total,
so reducing the direct transform cost leaves substantial work
changes elsewhere in the encode.

### Size-specialized forward transforms

Commit `510c759` dispatches once to the 8×8, 16×16 or 32×32
forward DCT, giving the compiler fixed loop bounds and direct
butterfly calls. It shares the normalization factor across
nonzero frequencies and preserves the multiplication order.
The native coefficient check matched all 768 transforms.

The change reproduced all 5,320 narrow and 564 wide Three-price
files, 304 ordinary files, and 232 more files across 18 map layers.
All 12 wide lossless elevation comparisons reproduced the encoded
bytes and decoded to the input pixels. The native and WASM CfL
checks and ordinary public speed-curve test passed.

Mean narrow metered instructions changed by −1.741% on Kodak,
−0.960% on Kartverket and −0.768% on BAS. None of the tested
instruction counts increased. Across the 18 additional layers,
mean instructions fell 0.749%. Gzipped WASM grew by 798 bytes
in the narrow Three-price build, 1,234 bytes in the wide build,
and 613 bytes in the ordinary build.

Four 51-round Kodak timings measured 0.94–1.71% less calling-thread
CPU against duplicate controls. In 101-round rechecks of four map
cases, changes ranged from −1.50% to +0.14%, with identical control
differences between −0.64% and +0.75%. At 0.35 bpp on the six-crop
matched-size, matched-CPU pilot, the lead over libaom was −0.051,
−0.038, +0.007 and −0.164 dB at s1, s8, s32 and s99, respectively.
The transform optimization changed CPU while preserving the rate
and distortion of each encoded file.

### Optional search and price feedback

A 212-encode trace separated work charged to the remaining tile budget
from work used to correct the ordinary work model. On `hold_nor3z10`
at s1 and q70, two optional transforms in the first superblock lost
and used 1,371 modeled work units. The superblock emitted the same
number of bytes. By superblock 2, the charged trial had moved the
work price from 11,863,283 to 20,834,916 in Q32 units. Later prices
diverged in both directions. Total modeled work grew by 55,111 units
against 1,209,423 in the control. Excluding the trial from either
feedback input alone still changed the file. Excluding it from both
reproduced the control file and left exactly 1,371 extra units.

In the BAS and Kartverket pilot, 43 encodes bought an optional
transform and rejected all of them. Seventeen of those files changed
with both feedback paths active. In the corresponding intervention,
one of 43 changed. This measures the effect of the controller inputs.
The intervention removes work from its budget and was for diagnosis.

The planner currently picks one modeled option for each 32×32 cell
at a given price. Actual blocks dither that price. An experimental
planner integrated each cell's rate–work envelope over the dither's
price range. Using this forecast both to plan and to correct work
reduced average s1 metered work by 1.80% on BAS and 0.82% on
Kartverket at matched PSNR. Individual BAS files grew as much as
6.20%. The full forecast replacement remains experimental.

A separate purchase rule let the existing search run with its
original planner and offered whole transforms only from modeled
budget left after the ordinary search reached its work premium cap.
It reserved part of that budget and debited the actual trial work.
All 87 BAS and Kartverket comparisons at s1, s8 and s32 reproduced
their files, including `hold_nor3z10`. At s99 the largest matched-PSNR
byte increase in that pilot was 0.032%. The 18-layer follow-up still
found an IGN scan requiring 0.88% more bytes and a Swiss aerial tile
requiring 3.99% more metered instructions at s99. On six Kodak crops
at 0.35 bpp, the conservative version gained 0.037 dB over the
ordinary encoder's lead at s99 and ranged from −0.017 to +0.005 dB
at the other three speeds. It remains experimental.

A softer price update spread the response to optional work across
the gap between the model's available work levels. The conservative
arm improved the lead at 0.35 bpp by +0.037, −0.005, +0.027 and
+0.044 dB across s1, s8, s32 and s99. Individual BAS regressions
reached 2.40% in matched-PSNR bytes and 6.35% in metered instructions.

A bitstream-exact trace recorded 11,249 whole-transform trials in
424 encodes. A pooled score using the offered luma cost, the active
quantizer, source luma gradient and the child coefficient end
positions recovered 62.1% of the s99 Kodak and 88.5% of the s99
Kartverket modeled savings at half the sampled work. The offered
luma cost alone recovered 36.6% and 13.4%, respectively. The same
score recovered none of the sparse Kartverket s1 wins at that
budget. The evaluation held out whole source images and observed
only the trials the reference policy actually bought.

Blending this score with the live bid changed the lead by at most
0.016 dB in either direction at 0.35 bpp compared with the
softer price update. The blended bid still increased individual BAS encodes
by up to 2.40% in matched-PSNR bytes and 6.84% in metered
instructions. The new bids remain experimental.

Using the fitted bid only within the conservative slack allowance
gained another 0.005 dB at s99 and 0.35 bpp on the six-crop pilot.
That arm still needed 0.88% more bytes on the IGN scan and 3.94%
more metered instructions on the Swiss aerial tile at matched PSNR.
All 116 s1 encodes on the additional layers reproduced the original
files.

### Cached costs in the price search

Commit `70b4087` computes the fixed rate term of each planning
option once per superblock. The existing price search and work
predictions use the same integer cost and retain the same
tie order.

All 5,320 narrow and 564 wide Three-price files matched, as did
232 files across 18 further map layers and 12 lossless elevation
files checked against the input pixels. The ordinary WASM was
byte-identical. Native and WASM CfL tests passed.

The broad narrow sample averaged 0.483% fewer metered instructions
on BAS, 0.236% fewer on Kartverket and 0.417% fewer on Kodak.
The largest individual increase was 0.0008%. In five 101-round
timing rechecks, the candidate ranged from 1.23% faster to 0.39%
slower against the mean of two identical controls. The largest
absolute shift between the controls was 2.31%. The Three-price
WASM grew by 398 gzip bytes in the narrow build and 284 in the
wide build.

### Coefficient and prediction signaling on Kodak

The `b0a3eec` build and native libaom were retimed on the same
24 Kodak crops. All 1,440 rate-bracket files matched their
archived hashes. CPU is the median of five calling-thread
measurements per file, interpolated to the requested file size.
The libaom frontier bracketed every measured point.

| Frostmapper speed | RGB PSNR lead at 0.35 bpp | RGB PSNR lead at 1 bpp |
|---:|---:|---:|
| 1 | −0.101 dB | −0.029 dB |
| 8 | −0.089 dB | −0.037 dB |
| 20 | −0.071 dB | −0.037 dB |
| 32 | 0.000 dB | −0.068 dB |
| 42 | −0.022 dB | −0.070 dB |
| 46 | −0.041 dB | −0.035 dB |
| 50 | −0.062 dB | −0.018 dB |
| 68 | −0.098 dB | +0.050 dB |
| 99 | −0.119 dB | +0.057 dB |
| 100 | −0.116 dB | +0.054 dB |

Decoder accounting covered 24 Kodak crops at matched file size and CPU.
At 0.35 bits per pixel, Frostmapper spent an average of 175, 168
and 180 more bytes per crop on luma coefficients than libaom at s1,
s8 and s32, respectively. It spent 70–73 fewer bytes on the base
luma mode. At s99 it spent 21 fewer bytes on luma coefficients
and 20 fewer on chroma coefficients. It spent 32 more bytes on skip
flags, 24 more on the luma mode, 15 more on angle deltas and 11
more on the chroma mode.

At 0.35 bits per pixel and s1 or s8, Frostmapper used an average
of 315 or 287 more nonzero luma transforms with an 8-pixel longest
side. Those transforms added 347 or 298 bytes of coefficient
magnitudes before end positions and sign bits. Other transform sizes
offset much of that increase. At s32, the largest increase was
369 bytes of coefficient magnitudes from transforms with a longest
side of at least 32 pixels. Across s1, s8 and s32, isolated unit
coefficients preceded by at least eight zeros accounted for under
5 bytes of the excess. The fast-speed gap spans the transform
distribution and cannot be recovered by trimming those tails alone.
Nonzero 16×16-scale transforms covered 7–9% of each crop on
average across s1, s8 and s32, compared with 26–30% for libaom.
Rectangular transforms covered at most 0.07% of libaom's pixels at
these points. At s99 they covered 11.45%.

The native reference uses libaom 3.12.1 in all-intra mode. Its
matched CPU brackets at Frostmapper s1 and s8 mostly use libaom
speeds 8 and 9. Libaom uses a variance partition tree with 4×4
averages for intra frames from speed 7. At speed 8 it restricts the
initial fast luma candidates to DC for blocks at least 32×32 and
DC, horizontal and vertical for smaller blocks. Its hybrid path
uses full rate–distortion mode search below 16×16. Speed 9 turns
the hybrid path off and uses the range of 8×8 child variances to
prune some 16×16 splits. The variance tree selects block sizes
before luma mode search.

Adding parent variance and the between-child variance and spread
of child variances to Frostmapper's existing 16×16 trace, using
4×4 source averages, raised modeled s1 and s8 Kodak return at
15% of trial work by about 1% relative to the range and quantizer
model. It reduced return on the corresponding Kartverket cases.
Folds held out whole source images. The forecast was evaluated on
the logged candidates without changing live partition decisions.

In 212 bitstream-exact traces, repricing the already tested luma
modes with the chosen independent chroma mode saved about 1.35
equivalent bytes per Kodak crop at s99 in the local RD model. The
trace covered blocks eligible to reuse their chroma prediction and
measured block visits, including visits discarded by partition search.

Another trace across 207 bitstream-exact encodes ranked the available
untested luma predictions by residual error after quantizing the
mean offset. With a mode and DC signaling term, the rank recovered
60%, 68%, 76% and 79% of the modeled improvement available from
the best extra trial at q35 across s1, s8, s32 and s99, compared with
54%, 57%, 61% and 73% for SAD with mode signaling.

The live experiment kept the ordinary candidates and used the
existing trial budget to offer an additional transform. At 0.35 bits
per pixel the matched-CPU PSNR change relative to the control ranged
from −0.013 to +0.011 dB across the four speeds on six Kodak crops.
At 1 bit per pixel it ranged from −0.049 to +0.001 dB. Across
116 map comparisons the largest matched-PSNR increases were 2.34%
in bytes and 13.99% in metered instructions on BAS, and 0.88%
in bytes and 10.38% in metered instructions on Kartverket. The
additional luma search remains experimental.

### Directional prediction interpolation

An experimental WASM path interpolated eight 8-bit predictions at
once along the top edge of intra prediction zones 1 and 2. Both
edge layouts matched the scalar interpolation over all pairs of
8-bit samples and 32 fractional weights.

The candidate reproduced 5,320 narrow and 564 wide Three-price
files, 304 ordinary files, 232 additional files across 18 map
layers and 12 lossless elevation files. Mean narrow metered
instructions fell 0.56% on Kodak, 0.27% on BAS and 0.18% on
Kartverket. The largest increase on the extra layer tests was
0.41% on an IGN shade tile. The gzipped narrow module grew by
588 bytes.

On the 32 regional Kartverket tiles at zooms 10 and 11, the
s20 candidate was 0.10% faster on average in 101-round timings.
Individual changes ranged from −1.83% to +1.91%. The identical
control instances differed by up to 5.73%.

The BAS fixture `blind_bas5` at s99 and q70 took 3.50% more
calling-thread CPU against the mean of two identical control
instances in a 151-round V8 recheck. With the optimizing compiler
enabled from the start, the increase was 2.01%. The two controls
differed by 3.58% and 2.53%, respectively. The interpolation change
remains experimental.

### Outgoing edge cost in partition decisions

The encoder already has the reconstructed parent and split when
all four children run. A trial sampled their bottom and right luma
edges and estimated the error each would pass to the next block.
The source-pixel difference across each edge continuously reduced
the weight where copying the reference would be a poor prediction.
The trial retained both existing candidates and the existing merge
decision.

The observing build reproduced all 424 pilot files. On Kodak, the
unmodified search completed both 32×32 candidates an average of
1.6 times per crop at s1, 4.0 at s8, 24.3 at s32 and 40.4 at
s99. The edge estimate changed only 26 s32 decisions in that trace.
Adding the same comparison at 16×16 increased candidate coverage.
Across the six-crop live pilot the lighter bid lost 0.003–0.042 dB
at 0.35 bpp when matched on CPU and file size. At 1 bpp its change
ranged from −0.019 to +0.022 dB. It increased matched-PSNR bytes
by up to 0.51% on BAS and 0.71% on Kartverket. A stronger weight
raised those maxima to 1.60% and 1.06%. Both bids remain experimental.

### Palette centre and cache scans

The palette encoder scans sorted cache and palette values together,
uses the cache discount directly for a cached centre, and sums two-
and three-colour maps with integer WASM SIMD. It keeps the original
centre order, rounding and tie decisions.

All 5,320 narrow and 564 wide Three-price files matched byte for byte,
as did 520 narrow ordinary files, 232 files across 18 more map layers
and 12 lossless elevation files. The elevation files decoded to the
input pixels. No encode in these sweeps used more metered instructions.
Mean narrow metered instructions fell 0.74% on Kartverket, 0.64% on
BAS and 0.04% on Kodak. Across the extra map layers they fell 0.40%.
Kartverket's reductions at s20, s50 and s99 were 0.83%, 0.80% and
0.52%. Gzip size grew by 453 bytes in the narrow Three-price module
and 404 in the wide module. The ordinary module shrank by 13 bytes.

All 108 native files and modeled work counts also matched. The
ordinary public speed-curve test and the native and WebAssembly
CfL checks passed.

The eight s20 outlier brackets were timed again with two identical
control instances. The largest initial increase was 3.56% on
`hold_nor2z10` at q69, where the controls differed by 3.46%.
In the 201-round recheck the change was −0.06% and the controls
differed by 0.03%. The second rechecks of three other outliers
ranged from −2.59% to +0.52%.

The 24-tile app s20 recheck used the archived Kartverket test
coordinates and the assumed `91c1ad8` app reference. The current
candidate needed 2.53% fewer bytes on average at the app's visible
RGB PSNR and the same speed setting. Seven warmed measurements per
bracket put mean calling-thread CPU 16.76% above the app. A second
run with V8's optimizing compiler active from the start put it
13.22% above. The s20 CPU gap remains open.

### Filter intra prediction on lossy blocks

A reject-only trace tested AV1 Filter DC and Filter Paeth on
ordinary 8×8 and 16×16 candidates. All 424 pilot files reproduced
their original bytes. At s1 the better filtered candidate reduced
the estimated luma rate–distortion cost on about 38% of visited
Kodak 8×8 blocks. Filter DC alone accounted for an average 148
equivalent bytes per crop summed over all local visits. The
corresponding 16×16 result was 7.5 equivalent bytes per crop. The
trace includes blocks that later lost their partition decisions.

Ranking 8×8 candidates by the change in predicted absolute error,
normalized by the active quantizer and the ordinary prediction
error, recovered roughly 35% of the s1 and s8 Kodak local savings
at 15% of sampled work. The simplest offer based on the ordinary
luma cost recovered 15–17%. For 16×16 blocks, a pooled local fit
with the filtered prediction error as an input recovered 47–48%
at that work budget. Its folds held out whole source images.

Live trials enabled the AV1 sequence flag and bought filtered
predictions through the existing work price. The ordinary
candidates remained eligible. On the six-crop pilot, the one-mode
trial lost 0.009–0.024 dB at 0.35 bpp when matched on CPU and
bytes. Off-flag pricing by itself increased matched-PSNR files
on some maps. Keeping the ordinary mode estimates independent
of the off flag reduced that effect. In that control, maximum
matched-PSNR growth was 0.47% on BAS and 0.09% on Kartverket.
Buying one filtered predictor with that accounting still needed
up to 0.57% more bytes on BAS and 0.75% on Kartverket, with
maximum metered work increases of 4.06% and 2.89%.

The two-mode trial attempted both predictors on about 41 of 883
eligible s1 Kodak visits per crop and on all 983 eligible s99
visits. The encoder emitted a filtered mode in about 6 and 39
blocks, respectively. Using the predicted residual to price the
transform after generating the predictor cut the worst map work
increase to 2.41% on BAS and 0.96% on Kartverket. It still raised
individual matched-PSNR file sizes by up to 0.71% and 0.38%. At
0.35 bpp the change in Kodak's matched-CPU lead ranged from
−0.006 to +0.004 dB.

An independent decoder matched the visible pre-filter pixels
and alpha on all 136 changed files in the two-mode conformance
sample. The filter-intra trials remain experimental.

### Inverse transform cost

The fixed-size inverse DCTs and the sparse inverse for coefficients
confined to the four lowest frequencies on each axis reproduced
all 520 pilot files. The sparse trial for 16×16 and 32×32 transforms
reduced mean metered instructions by 0.44% on Kodak, 0.33% on BAS
and 0.14% on Kartverket. It grew the gzipped narrow module by
1,889 bytes. The fixed-size and sparse kernels remain experimental.

The 32×32 luma search now retains the pixels it reconstructed to
score the winning transform. The encoder uses those pixels when it
commits the block. The price controller receives the original work
charge, so the saved inverse transform leaves candidate purchases
unchanged.

All 5,320 narrow and 564 wide Three-price files matched, along with
520 ordinary files, 232 files across 18 further map layers and 12
lossless elevation files. The elevation files decoded to the input
pixels. Across the broad narrow sweep, metered instructions changed
by −0.32% on Kodak, −0.21% on BAS and −0.03% on Kartverket. The
additional map layers averaged +0.02%, with a largest increase of
0.20%. The narrow build grew by 95 gzip bytes.

All 108 native files and modeled work counts matched the control.
The ordinary public speed-curve test and the native and WebAssembly
CfL checks passed. In warmed timing rechecks, the largest initial
map increase was 2.52% on `fresh_nor3z11` at s99 and q70. In the
151-round recheck of the final code it was 0.65%. The two identical
control instances differed by 0.67% on that fixture.

### Luma recoding in 16×16 merges

A trace reproduced all 424 pilot files. On Kodak, 16–31% of recoded
8×8 children kept their original luma mode, transform type, levels
and reconstructed pixels. Reusing the unchanged prefix of each
merge could eliminate at most 9.5–20.4% of its recoding work across
s1, s8, s32 and s99. That count is an upper bound from the completed
trial. Matching modes alone was insufficient to identify equivalent
transforms before running the trial.

Deferring the chroma backup until the luma trial cleared its cost
bound matched all 520 pilot files. Its mean metered work increased
0.05% on Kodak. Also omitting the final inverse transform when
luma exceeded the incumbent's cost left mean Kodak work 0.03%
higher than the control. Both variants remain experimental.

The retained change uses the existing adjacent-sample DC predictor for
the 8×8 children when the merged luma mode is DC. This avoids preparing
extended edges for the directional predictor. It preserves the
controller's modeled work and the original candidate order.

All 5,320 narrow and 564 wide Three-price files matched, along with
520 ordinary files, 232 files from 18 further map layers and 12
lossless elevation files. The ordinary WASM itself matched the control.
All 108 native files and modeled work counts also matched. Mean narrow
metered instructions fell by 0.12% on Kodak, 0.013% on BAS and 0.010% on
Kartverket. The narrow and wide modules grew by 130 and 97 gzip bytes,
respectively.

The largest warmed map timing change was +0.56% on one Kartverket
fixture, with +0.67% between the identical controls. The largest initial
Kodak increase was +0.91% at s32. A 151-round recheck of that fixture
measured −0.65%, with +0.07% between controls. These measurements
do not establish a calling-thread CPU gain across the speed curve.

### Committing coefficient cuts during the reverse scan

The ordinary RDOQ pass keeps the original later levels in the coefficient
contexts until the scan finishes. Libaom installs a winning new end during
its tail walk, so the remaining levels see the shorter context. A
reject-only replay retained both versions and priced each result with the
same symbol estimator. All 424 pilot files reproduced their original
bytes. At q35, on Kodak's 8×8 luma trials, the replay found a better local
rate–distortion cost in 10.7–12.0% of visits across the four tested speeds.
These visits include candidates that never reach the bitstream.

The live priced replay kept the incumbent eligible. Its matched-size,
matched-CPU PSNR change ranged from −0.116 to +0.001 dB at 0.35 bpp on
six Kodak crops. It added up to 41.89% metered instructions on BAS and
30.33% on Kartverket at the same quality setting. A cheaper retry rebuilt
only the prefix retained by the existing quantizer. It reached +0.030 dB
at s32 and 0.35 bpp, and +0.026 dB at s1 and 1 bpp. At s99 it lost
0.035 dB at 1 bpp, and increased metered instructions by up to 12.34%
on BAS and 13.17% on Kartverket. Neither retry is enabled.

The exact optimization checks a lower bound before pricing the end
symbol and last level. Both prices are nonnegative, so a candidate that
already loses with both at zero cannot win. After the existing tail
allowance is exhausted, the ordinary reverse walk continues without
tracking tail candidates. It gives the same charges to the work
controller.

The change matched the original in 5,320 narrow and 564 wide Three-price
encodes, 520 ordinary encodes, 232 additional encodes across 18 map
layers, and 12 lossless elevation encodes. All 108 native files and
modeled work counts matched. A separate 80,000-probe seeded comparison
covered all supported transform widths, signed rate weights and tail
limits. The narrow build grew by 337 gzip bytes.

Mean narrow metered instructions fell by 1.11% on Kodak, 0.52% on
BAS, 1.31% on Kartverket and 1.59% across the 18 additional layers.
In warmed V8 timings the largest initial increase was 1.47% on
`hold_bas5` at s8 and q12. A 161-round recheck measured +0.54%, with
+0.59% between the identical controls. The timing sample does not
establish a CPU improvement of the size suggested by the instruction
counts. The six-crop sweep at matched size and CPU found changes of
−0.018 to +0.007 dB relative to the mean of two identical controls.
The controls differed by up to 0.035 dB. Rechecking the three largest
apparent s1 photo slowdowns in 101 warmed rounds measured −0.70%,
−3.89% and −0.39% calling-thread CPU, respectively.

### CDEF strength candidates and clipping cost

The CDEF picker measures the five existing strength pairs after
reconstruction. The unfiltered entry now compares the center samples
directly. A single tap group uses nonnegative weights summing to
12 out of 16, so its rounded output stays within the sample range.
Only candidates with both tap groups use a clamp. Those candidates
share the minimum and maximum across all taps. The filter decisions
and modeled work charges are identical.
The deblock scan also checks edge alignment with a mask, since the
transform widths are powers of two.

The experiments added primary strength 4 with secondary strength 1
or 2, or interpolated a primary strength from the AV1 quantizer.
All five ordinary candidates remained available. On six Kodak crops
at 0.35 bpp, the matched-size, matched-CPU PSNR changes across s1, s8,
s32 and s99 ranged from −0.042 to +0.019 dB. At 1 bpp the range was
−0.022 to +0.019 dB. Individual map cases at the same encoder setting
lost up to 0.021 dB on BAS and 0.017 dB on Kartverket.

Preserving the original deblock decision kept the frame sizes equal
on all 232 map comparisons per arm. Requiring the extra strength to
beat the incumbent in both sample halves, with a penalty based on
their disagreement, reduced the largest map losses to 0.004 dB on BAS
and 0.006 dB on Kartverket. Eleven matched-PSNR comparisons using dense
quality sweeps measured up to 0.083% more bytes. The two selectors
changed matched-size, matched-CPU PSNR by −0.018 to +0.036 dB on the
six Kodak crops. The gains were confined to some of the tested
speed and rate pairs. The extra strengths remain experimental.

The retained optimization matched all 5,320 narrow and 564 wide
encodes, 232 additional encodes across 18 map layers, and 12 lossless
elevation encodes. The ordinary WASM module was identical. All 108
native files and modeled work counts matched. The old and new CDEF
scores also matched in 131,072 seeded kernel comparisons on each of
native and SIMD WASM.

Mean narrow metered instructions changed by −0.238% on Kodak,
−0.143% on BAS, −0.132% on Kartverket and −0.108% on the 18
additional layers. The largest metered increase was 0.029% on
BAS. The narrow and wide builds shrank by 369 and 351 gzip bytes,
respectively.

The three largest initial map timing increases were rechecked
for 161 rounds each. The largest increase on recheck was
0.40% on `noveltiles_bas3` at s32 and q40, with 0.69% between the
identical controls. The other changes were −0.02% on `fresh_bas8`
and −1.04% on `fresh_nor3z11`.

### Decoded luma finalists and chroma sampling

A reject-only trace retained the runner-up luma mode from the ordinary
8×8 or 16×16 search. When both luma choices could share the coded chroma
prediction, it compared their decoded pixel error and estimated syntax
price. The original prediction and transform remained eligible. All
424 traces reproduced the uninstrumented files. For Kodak's eligible
8×8 visits, the runner-up improved fixed-chroma RGB rate–distortion cost
in 6.8–9.3% of visits across the four speeds. The local improvements
summed to about 8–12 equivalent bytes per crop, including blocks that
later lost their partition decisions.

The priced variant that scored decoded luma gained 0.011–0.041 dB
at 0.35 bpp on the six-crop matched-size, matched-CPU pilot. At 1 bpp
the change was −0.011 to +0.002 dB. It added up to 5.75% metered
instructions on BAS and 4.89% on Kartverket. RGB scoring and accepting
only candidates that also saved bits produced mixed photo changes and
still increased work on individual map tiles. The finalist trials
remain experimental.

A separate native libaom comparison encoded the same 24 Kodak crops as
4:4:4, 4:2:2, and 4:2:0, with centered box sampling before encoding.
At equal file size and the same libaom speed, 4:2:0 lost 0.17–0.36 dB
on average across speeds 7–9 and the two tested rates. Its median CPU
savings were 4.8–10.1%. The 4:2:2 differences ranged from −0.16 to
−0.02 dB, with median CPU savings of 0.9–5.3%. Against the upper
4:4:4 frontier at matched CPU and size, 4:2:0 gained on none of
the Kodak points. The best 4:2:2 comparison was +0.028 dB on the
20 crops that could be matched at 0.35 bpp and the speed-9 CPU
budget. Even hindsight selection of the best layout per crop
improved mean PSNR by at most 0.033 dB.

On the 27 map and data samples, the 4:2:0 q100 decoded PSNR was below
the 4:4:4 q40 target on nine samples and the q70 target on fifteen.
Among bracketed q40 comparisons, 4:2:0 took up to 72.3% more bytes
and 4:2:2 up to 60.4% more bytes at the same visible PSNR. Each
layout was evaluated using the same source alpha for visible error.
The benchmark measured color encoding bytes and CPU.
These are comparisons of native coding layouts. Frostmapper emits
the existing 4:4:4 layout.

### Direct luma reconstruction and predictor copies

The winning unsplit luma transform reconstructs into the frame plane.
Split transforms still copy their completed pixels, and the 32×32
winner can reuse the pixels generated during scoring. The common
4×4, 8×8, 16×16, and 32×32 predictor copies use fixed-width WASM
loads and stores.

All 5,320 narrow and 564 wide Three-price files matched, along with
520 ordinary files, 232 files across 18 further map layers, and 12
lossless elevation files. The 108 native files and modeled work
counts matched. A dimension and alpha check matched another 50
valid encodes and all 195 rejected calls on unsupported sizes.

Mean narrow metered instructions changed by −0.61% on Kodak,
−0.35% on BAS, −0.28% on Kartverket and −0.31% across the 18
additional layers. No comparison used more metered instructions.
The narrow module grew by 107 gzip bytes.

Calling-thread CPU decreased by 0.11–1.96% across eleven warmed
photo and map fixtures, with 81 paired rounds each. Retiming the six
Kodak crops at 0.35 and 1 bpp changed matched-size, matched-CPU PSNR
by −0.001 to +0.006 dB relative to the mean of two identical
controls. The decoded quality at the original rate brackets was
identical.

### Color representation and chroma distortion

A native libaom comparison covered 24 Kodak crops and 27 map and data
samples in 4:4:4 with BT.601, BT.709, BT.2020 nonconstant luminance,
YCgCo, and identity GBR. Each matrix used the same RGB source and was
signaled in the AVIF. The photo comparison interpolated to 0.35 and
1 bpp and matched calling-thread CPU against the upper quality
frontier at native speeds 7–9.

YCgCo had the largest mean gain over BT.601. At the speed-8 CPU
budget it gained 0.051 dB at 0.35 bpp on 24 bracketed crops and
0.093 dB at 1 bpp on 23 bracketed crops. Hindsight selection among
all five matrices gained at most 0.100 dB on average. At matched
visible PSNR, the largest tested q40 and q70 file increases with
YCgCo were 113.8% on an elevation tile and 12.0% on steep relief,
respectively. The native map comparison measures color bytes
and uses source alpha when scoring visible error.

Two Frostmapper trials kept the existing bitstream color transform
and weighted chroma distortion by the RGB response of the two BT.601
chroma columns. The second estimated clipping sensitivity from
source pixels and quantizer step independently in each superblock.
Both used the existing candidate sets. Across six Kodak crops at
s1, s8, s32, and s99, the matched-size, matched-CPU PSNR change
ranged from −0.068 to +0.048 dB. A dense quality sweep of selected
map outliers found increases of up to 2.71% in bytes and 5.51% in
metered work at matched visible PSNR. Both variants remain
experimental.

### Fractional transform residuals

The fractional transform target provides the residual and its error
directly for blocks up to 16×16. The largest possible integer
residual energy at that size is 16,646,400, below the 2²⁴ cutoff
used by the existing zero-coefficient test. Alpha endpoint
processing and larger transforms keep the integer pass.

Against `7298382`, all 5,320 narrow and 564 wide Three-price
files matched, along with 232 files across 18 further map layers,
12 lossless elevation files checked against the source pixels, and
108 native files and modeled work counts. The ordinary WASM
module was identical. Native and WASM CfL checks passed.

Mean narrow metered instructions changed by −0.359% on Kodak,
+0.025% on BAS, +0.024% on Kartverket and −0.013% on the 18
additional layers. The largest individual map increase was 0.102%.
The narrow and wide builds grew by 50 and 40 gzip bytes.

In 161-round warmed rechecks, the largest median paired map CPU
increase was 0.61%, against a 0.67% shift between identical
controls on that fixture. In the six-crop Kodak pilot, paired
median CPU changes across the four speeds were −1.27% to −0.34%.
Despite identical rate-bracket files, the time-based interpolated
RGB PSNR change ranged from −0.012 to +0.009 dB after retiming.

### Direct cuts to a DC-only transform

The coefficient trial keeps the ordinary quantized result eligible and
compares it with a single jump to the DC-only representation. It reuses
the residual energy and the already computed DC coefficient, and prices
the one-coefficient syntax from the current CDFs. A second version uses
the rounded and clipped DC reconstruction for uniform luma predictions.
The priced version limits the trial to those luma predictions and
charges the local Three-price work price.

On six Kodak crops at matched size and calling-thread CPU, the largest
mean gain was 0.041 dB at s1 and 0.35 bpp. The priced version gained
0.025 dB there and lost up to 0.061 dB across the other measured points.
Dense quality sweeps of selected map outliers found increases of up to
2.27% in bytes and 4.62% in metered work for the broad trials, and 0.37%
in bytes and 1.26% in metered work for the priced version, at matched
visible PSNR. These versions remain experimental.

Caching the luma correction to the chroma transform target reproduced
5,320 narrow and 564 wide bitstreams. It saved 0.21% in metered Kodak
instructions. On `noveltiles_bas3` at s32 and q40, a 161-round run with
one trial and two controls measured +1.76% paired CPU. With two instances
per build and the same number of rounds, the change was −0.05%.
The cache remains experimental.

### Rectangular transform opportunity

An open-loop luma model compared one 16×16 transform, four 8×8
transforms, and the two half-rectangle orientations with the same DC
and axis predictors. It covered 24 Kodak crops and 29 map tiles. With
four extra proxy bits per rectangular partition, the interpolated Kodak
luma gain at matched modeled rates was 0.202 dB at q35 and 0.182 dB at
q65. At those settings, choosing one orientation
from the source gradient energies kept 77–81% of the modeled savings.
Spending that trial on the highest-scored quarter of blocks kept
36–40% of the modeled savings. The trial uses source references,
generic syntax prices, and luma error. The rates and times of a live
Frostmapper implementation remain unverified.

In the earlier full-frame libaom ablation, standard speed 6 gained
0.058 dB at 0.35 bpp on the five photos bracketed by the square-only
CPU frontier. The mean gain at 1 bpp was 0.005 dB over six photos.
The full-frame comparison used decoded RGB, coded bytes and
calling-thread CPU.

### Palette smoothing context reuse

Changing an interior palette entry affects four symbols. For each
symbol, the smoother now reuses the three fixed context indices and
changes only the index under trial. The scan order, rate table and
work charges stay the same.

All 5,320 narrow and 564 wide Three-price files matched `cbcaa34`,
along with 232 encodes across 18 further map layers and 12 lossless
elevation files that also decoded to the source pixels. The ordinary
WASM was identical. All 108 native files and modeled work counts
matched, and the native and WebAssembly CfL checks passed.

Mean narrow metered instructions changed by −0.46% on Kartverket,
−0.24% on BAS, −0.37% on the 18 additional layers and −0.024% on
Kodak. At s20 Kartverket averaged −0.51%. No individual encode used
more metered instructions. Narrow and wide WASM grew by 241 and 215
gzip bytes, respectively.

Warmed tests called two instances of each build equally often in
rotating order. Across the map fixtures, median paired CPU changes
ranged from −0.51% to +0.30%, using the repeats for outliers.
`noveltiles_bas3` changed by −0.35% over 161 rounds after the earlier
unbalanced run measured +1.50%. The s99 Kartverket outlier changed by
+0.002% over 201 rounds, with a 0.18% shift between the two controls.

### Forward DCT, palette and filter scoring work

The forward DCT keeps each four-frequency group contiguous between
passes and inlines the eight-point kernel. Palette preparation walks
the occupied eight-bit luma values in order, and palette construction
shares the existing SIMD map fill. A run of identical palette symbols
can reuse its symbol cost once integer CDF updates settle. CDEF scoring
uses a bounded heap to keep the same lowest-hash sample positions.
The work model, search budgets and filter scores match the reference.

Against `857d96b`, files matched for 4,600 BAS and Kartverket encodes
at ten speeds and four qualities, 288 Kodak encodes, 232 encodes
across 18 further map layers, 564 wide encodes and 564 ordinary
encodes. The 12 wide lossless Mapterhorn encodes also matched and
decoded to the source samples. All 108 native files and modeled work
counts matched. The native and WASM CfL checks passed.

With the same tile sequence in both WASM instances, mean metered
instructions fell 1.14% on BAS and 1.83% on Kartverket. The largest
increase in that sweep was 0.048% on BAS. Kartverket fell 1.99% at s20,
1.95% at s50 and 1.45% at s99. Every one of the 18 further map layers
averaged fewer instructions, with a largest individual increase of
0.022%. The narrow build grew from 138,573 to 138,674 bytes gzipped.

Across s1, s8, s32 and s99, the median paired thread CPU change by speed
ranged from −1.11% to −0.72% for BAS, −1.36% to −0.91% for Kartverket
and −1.33% to −0.57% for Kodak. The BAS fixture targeted for a slowdown
changed by −3.86% over 25 rounds. The Kartverket fixture that initially
showed +1.85% in its 25-round recheck changed by −2.03% in a separate
51-round run. Both runs interleaved two identical baseline instances.

On six Kodak crops at 0.35 and 1 bpp, the mean matched-size and
matched-CPU RGB PSNR difference versus native libaom ranged from
−0.174 to +0.059 dB across the eight measured points. An independent
palette search audit found that none of the 5,678 Kodak early exits
hid a better palette under the existing cost. The +0.5 dB libaom
target and the size and CPU regressions against the shipped app build
remain open.

### SIMD directional prediction for small blocks

WebAssembly now reuses the edge sample indices and Q5 interpolation
weights for 4×4 directional predictors and 8×8 directional predictors
without edge upsampling. It applies the same rounded interpolation to
the current decoded edges. All 128,512 synthetic predictions matched
the original implementation. Native preprocessed source matched exactly.

Against `3fd5c42`, the change reproduced all 4,600 BAS and Kartverket
files across ten speeds and four qualities, 720 Kodak files across the
same ten speeds and three qualities, and 232 files across 18 further
map layers. The ordinary and wide Three-price builds each matched
564 files. The 12 wide lossless Mapterhorn files matched and decoded
to the source pixels. The native and WASM CfL checks passed.

Mean WASM instructions fell 1.85% on BAS and 1.79% on Kartverket. The
largest individual increase in the 4,600-file sweep was 0.0002%.
Across 230 fresh-instance s1 and s20 map encodes, the largest increase
was 0.0085%. Kodak instruction counts fell at all ten tested speeds,
from a mean 0.23% at s1 to 6.38% at s99. The narrow build grew by 297
gzip bytes.

On the six-crop Kodak pilot, s99 used 4.49% and 4.71% less thread CPU
at 0.35 and 1 bpp. Its matched-size and matched-CPU lead over native
libaom improved 0.008 and 0.015 dB at those rates. The s1 estimates
moved by −0.001 and −0.011 dB in that run. The equal-size files matched
at every tested point. The +0.5 dB target remains open.

The largest positive median in a 61-round map retest was 0.99% on
`noveltiles_nor2z8` at s32 and q40. The 101-round repeat on another
core measured −0.24%. The two identical baseline instances differed
by 2.00% in that repeat.

### Coefficient probability updates

The WebAssembly coefficient writer updates the four-symbol inverse
CDFs for base and base-range levels with SIMD. The coder's range,
symbol order, and probability updates agree with the scalar writer
over 327,680 synthetic symbols. The native and WASM CfL checks passed.

Against `a2dd661`, all 4,600 BAS and Kartverket files across ten
speeds and four qualities matched along with 720 Kodak files,
232 files across 18 further map layers, and 564 files in each of
the wide and ordinary builds. Twelve wide lossless Mapterhorn
files also matched and decoded to the original RGBA.

Mean metered instructions changed by −0.31% on BAS, −0.87% on
Kartverket, −0.88% on Kodak, and −1.09% on the 18 further map
layers. Kartverket changed by −1.62% at s1, −1.07% at s20, −0.73%
at s50, and −0.37% at s99. Every measured file in these narrow
sweeps used the same or fewer instructions. The narrow WASM grew
by 154 gzip bytes.

Across 31 warmed timing rounds on 13 fixtures with two instances of
each build, paired caller CPU ranged from −1.36% to +0.96%.
The two identical controls differed by 0.99% on the +0.96% fixture.

Exact adaptive coefficient repricing and a cheaper fitted estimate
were also tested. The latter changed the Kodak lead over libaom
by −0.019 to +0.015 dB at matched size and CPU across the six-crop
pilot. At fixed quality it produced 34 BAS and Kartverket cases
with both a size increase and a visible PSNR loss. Repricing remains
experimental.

### Eight-coefficient scalar quantization

The WebAssembly quantizer packs eight signed AC levels per iteration
and tracks the end position with unsigned 16-bit SIMD lanes. It
adds squared errors in the previous order. A reference comparison
matched the levels, EOB, and floating-point error across 16,384
synthetic transformations. Native and WASM CfL checks passed.

All 4,600 BAS and Kartverket files, 720 Kodak files, and 232 files
across 18 further map layers matched `060c5b6`. The wide and
ordinary builds each matched 564 files. Twelve wide lossless
Mapterhorn outputs matched and decoded to the original RGBA.

Mean metered instructions changed by −0.75% on BAS, −0.84% on
Kartverket, −1.24% on Kodak, and −1.66% on the 18 further layers.
No measured narrow encode used more metered instructions. Kodak
s1 changed by −1.53%. Narrow WASM grew by 163 gzip bytes.

Seven cases were retimed over 61 warmed rounds after initial
timings showed large differences between identical controls.
The paired CPU changes ranged from −2.97% to +0.86%. The positive
extreme was BAS `layers_bas6` at s99 and q70, where the two stock
instances differed by 0.37%. Source, size, and decoded quality
are identical for the release comparisons.
