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
  - tile palette context, log2 of the tile's colour count: the option tables were fitted with it, but it is now a constant (10,000
    colours), since no decision depends on a count over the whole image; a new calibration should leave it out;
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

## 5t. Loop filters from the quality alone

Deblocking level and CDEF setting now follow from the quality (`frame_filters` in `local_content.hpp`),
fitted on 119 map tiles and 69 photo crops and interpolated between qualities. The per-image measurement
(`filter_pick.hpp`) is gone: it was a fee every image paid and a decision about content taken per image.

Against 40743e3, sizes at equal PSNR:

| | size | work |
|---|---|---|
| 119 map tiles | +0.17 % | -3.6 % |
| Kodak | +0.03 % | -5.3 % |
| mixed tiles, held out | -0.22 % | -4.2 % |
| three-price WASM | -17.3 KB raw, -6.5 KB gzip | |

- **Accepted losses:** ign-slopes +0.9 %, ign-ortho +0.8 %, bas +0.5 % (before counting the saved work).
  They come from CDEF: ign-ortho mostly wants it off and ign-slopes wants it stronger, so one setting per
  quality cannot serve both. On bas at q80 deblocking has the larger part.
- **Not built: finer CDEF bought per superblock.** Block properties recognise the map layer, not the need.
  With a layer left out of the fit, buying made files 0.1-0.2 % larger, and measuring everywhere with the
  work counted as free gained nothing. The table was fitted on the same map and photo tiles it is reported
  on; only the mixed tiles were held out.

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
  3. `fit_real_time.py` (work weights, on real WebAssembly time; before 2a78d244 `fit_work.py`, on instructions).
  4. Features (`TP_FEATURES=1`).
  5. `calibrate.py`, which selects 16 hull options and writes `three_price_tables.inc` with budgets and
     held-out regret.
  6. The split rule: encode the calibration tiles with a `-DTP_SPLIT_LOG` build at settings 1, .8, .5 and .25
     (every block with and without its split, one `TPS` line each), then `fit_split.py` writes
     `three_price_split.inc`.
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

## Compiled size

Nineteen changes that leave every file as it was, measured with the shipped flags (`tiny/build_wasm.sh`, gzip -9):

| build | `e625a71` | now |
|---|---|---|
| ordinary | 110,363 B | 101,143 B (−8.4 %) |
| three-price | 138,493 B | 120,306 B (−13.1 %) |

- The linker compresses its relocations: it had left padded five-byte addresses.
- The default CDFs are stored range coded and unpacked once per instance, about 2.5 ms on the first encode.
  `tiny/gen/pack_cdfs.py` writes `default_cdfs.h` from `default_cdfs.txt`; `unpack_cdfs` holds the same model.
- The calibration models are packed into byte planes at compile time, with the same values.
- The ordinary build's work feedback and the content analysis of the former loop filter choice left the
  three-price build. Settings that no preset changes became constants.
- Rarely run code is compiled for size, and repeated palette and transform code exists once.

Identity against `e625a71`: 0 of 384 three-price and 0 of 180 ordinary native encodes differ, and 0 of 570
WASM encodes, wide lossless included. 96 sanitized encodes show no memory error and only the known shifts of
negative values. WASM CPU time at q60 s1 and q40 s0.5 on eight tiles is −0.2 to +2.7 %, but the same module
measured against itself differed by 2.9 %, so any slowdown is below what that measurement resolves.

## Scans nothing reads

The ramp test now runs per 16×16 block, only for blocks about to be tried whole, and the chroma edge scans that
only the ordinary search reads left the three-price build. Output is identical (384 native and 132 WASM encodes,
and 1,578 in a separate check with transparent tiles); mean instructions on 17 tiles at q60 s1 fall 1.7 %, on a
near-empty tile 18 %. Three-price is 144 bytes smaller (gzip), the ordinary module is unchanged.

## Benchmark encodes start cold

Prices of 64×64 palette maps are kept from one image to the next. In the bench driver, which encodes a tile at
several qualities and speeds in a row, that made later encodes of flat tiles too cheap: at q60 (17 tiles) cold
instruction counts are 8–12 % higher on bas and up to 8 % on nve-steep, 0 on nearly all others, 1.3–1.9 % on
average. The driver now clears these prices before every encode, and counts no longer depend on the order of the
tiles (within 0.003 %). Files were never affected. Work figures for three-price above this section are warm.

## Any image size

Images from 1×1 to 4096 pixels wide and at most 2,304 superblocks (4096×2304) are encoded, one superblock window at
a time. The WASM memory is a fixed buffer plus a part that grows with the image: 5.8 MB up to 300×200, 20.2 MB at
1920×1080, 73.6 MB at 4096×2304. Bad or larger sizes return an error.

- **Same files at 256×256** as the fixed-size version: 384 native and 132 WASM encodes per build, 0 differ (another
  528 in a separate check with alpha and lossless).
- **Other sizes:** 2,358 encodes over 30 sizes, ordinary, three-price and three-price with wide lossless, each decoded
  by libaom and compared: 0 failures. 288 more with address and undefined-behaviour checks: 0 errors.
- **Compiled size (gzip):** three-price 120,162 → 123,977, ordinary 101,143 → 104,433.
- **Open:** about 5 % more instructions at s1 for three-price, 6 % for ordinary, mainly from the first pass over the
  image. Compression at larger sizes has not been compared with libaom or the baseline yet.

## Edge reuse in the split preview, without a second copy of the predictors

504f9a8 and bd45153 on the any-size version. The kept edges of the four 4x4
blocks hang off `edges_t` by a pointer instead of a template parameter, so the
predictors are compiled once. Output is identical: 384 native encodes, 132 WASM
encodes per module, 132 lossless ones.

| Against the version before both | gzip, three-price | instructions s1 | s0.4 |
|---|---:|---:|---:|
| template, as in bd45153 | +3,708 | -0.7 % | -2.6 % |
| pointer (used) | +96 | -0.7 % | -1.4 % |

Instructions: 24 cells per speed (12 tiles, q40 and q70), native SIMD build.

## Below quality 40 a bit costs more error

lambda grows from its fitted value at quality 40 to twice that at quality 0,
linearly, by quality alone. Fixed multipliers of 1.15 to 1.5 on 56 tuning tiles
showed that the best value rises as quality falls and is 1 from about 45 up.
Six ramps on 114 tuning tiles: knee 40 with a factor 2 loses least on any layer.

Held-out tiles (15 map, 12 Kodak), q5 to 40, size at equal PSNR and work:

| | maps and Kodak, mean of 11 | ign-ortho | bas (1 tile) | Kodak | worst | work |
|---|---:|---:|---:|---:|---:|---:|
| s1 | -0.80 % | -0.96 % | -0.06 % | +0.19 % | +0.48 % (kartverket) | -3.2 % |
| s0.7 | -1.24 % | -1.80 % | -2.21 % | -0.58 % | -0.09 % | -3.4 % |
| s0.4 | -0.76 % | -1.58 % | -0.37 % | -0.44 % | +0.80 % (kartverket) | -8.0 % |

Nothing changes from quality 40 up, in the alpha frame or in the ordinary build.
+41 bytes gzip.

## Whole 32x32 blocks: the range limit follows the quantiser

The search tried a 32x32 block whole only when its luma spanned at most 24
levels, at any quality. Below quality 40 one quantiser step is larger than that,
so the cheap options split nearly every photo block. The block is now also tried
when its range is at most 2.5 AC steps. Tuning tiles (114): 2 and 3 steps behave
alike, 4 steps or no limit cost work and lose on maps; the same rule for 64x64
loses at the lowest qualities and is not used.

Held-out tiles (15 map, 12 Kodak), size at equal PSNR, mean of 11 layers:

| | q5 to 25 | q25 to 50 | q50 to 90 |
|---|---:|---:|---:|
| s1 | -7.73 % (work -16.9 %) | -1.74 % (-1.5 %) | -0.15 % (+0.1 %) |
| s0.7 | -1.56 % (-0.8 %) | -1.09 % (+2.3 %) | -0.12 % (+0.5 %) |
| s0.4 | -0.44 % (-0.5 %) | -0.11 % (-0.1 %) | -0.15 % (-0.1 %) |

s1, q5 to 25: ign-ortho -13.7, bas -11.9, ngi -12.4, ch-relief -10.8,
kartverket -10.2, Kodak -9.7. Largest loss: otm +0.88 % at q25 to 50, s1.
The ordinary build is unchanged.

## Limits that do not follow the quantizer

A limit in pixel levels, or a switch at a fixed quality, means something else at every quality. The search's
fixed limits and quality switches were varied over q6-q95 (15 qualities, tuning tiles of all layers and Kodak, speeds 1 and 0.4).
The whole-32x32 limit (previous section) was the only expensive one. Of the rest:

- Coarse-block luma range (other sizes): following the quantizer is worse below q30 (+0.7 to +1.9 % at speed 1). Kept.
- Chroma direction error floor: within 0.1 % on average either way. Kept.
- Accurate-skip stop: now never less than a fifth of a quantizer step.
- Quality switches (forced 8x8 split at q54-66, 8x8 kept when over budget up to q44, held-back work from q76, cached
  palette centres in three quality windows): removed from the three-price build; the prices decide at every quality.

Together, mean of layers, size at equal PSNR / work:

| tiles | speed | q6-30 | q30-50 | q50-65 | q65-84 | q77-95 |
|---|---|---|---|---|---|---|
| tuning | 1 | +0.01 / +0.0 | -0.02 / +0.1 | -0.03 / +0.2 | -0.04 / +0.2 | -0.03 / +0.2 |
| tuning | 0.4 | +0.04 / -2.4 | -0.03 / -1.1 | -0.12 / +0.2 | -0.08 / +0.5 | -0.14 / +0.4 |
| held out | 1 | +0.03 / -0.2 | +0.05 / +0.1 | +0.04 / +0.2 | +0.00 / +0.2 | +0.01 / -0.1 |
| held out | 0.4 | +0.11 / -2.8 | +0.01 / -0.9 | +0.07 / -0.1 | -0.10 / +0.4 | -0.08 / +0.9 |

Worst held-out layer: kartverket and otm, +0.4 %. Three-price WASM 414 bytes smaller gzipped (117,110); the ordinary build's output is unchanged.

## A priced trial must keep learning

One tile (`ign-ortho_glacier_15_17013_11673`) jumped between two results at speedTune 1: quality 79 gave a file 13 %
larger and 1 dB worse than speedTune 0.95 did for the same work. The transform split of a 16x16 block is a priced
trial: its expected saving is learned from the trials that ran. A few early trials that saved little put the
expectation below the price, no further trial ran, and the estimate could not recover: the split was used on 220 of
1,024 cells instead of 700.

One block in 16, chosen by the dither, now pays 1/32 of the price for this trial. Over qualities 76 to 86 that tile is
10 % smaller at speedTune 1 for 1 % more work, and the jump is gone.

| | s1 | s0.85 | s0.7 | s0.55 | s0.4 |
|---|---|---|---|---|---|
| 56 tuning tiles, maps, q40-80 | +0.04 | +0.05 | +0.01 | 0.0 | 0.0 |
| 60 other map tiles, q40-80 | +0.03 | -0.04 | -0.04 | +0.02 | +0.01 |
| the same, q80-95 | +0.01 | -0.02 | +0.01 | 0.0 | +0.05 |
| the same, work at the same setting | x1.006 | x1.005 | x1.003 | x1.001 | x1.001 |

Size in % at equal PSNR and equal work, weighted by bytes within a layer. Letting the other two priced trials explore
as well cost 1 % work for nothing. The symbol writer is now always inlined: same output, 0.6 KB (three-price) and
0.8 KB (ordinary) less gzip.

## CDEF chosen per 64x64 block

CDEF was on or off for the whole image. Each 64x64 block now takes the image's strength or none, by
the squared error it leaves there, and the strengths for high qualities have their own table. Size in % at equal PSNR
and equal work, bytes weighted within a layer, mean over the layers, speedTune 1 / 0.7 / 0.4:

| | q40-80 | q80-95 |
|---|---|---|
| 44 tuning tiles, maps | -0.08 / -0.07 / -0.11 | -0.61 / -0.36 / -0.37 |
| 60 other map tiles | -0.02 / -0.06 / -0.05 | -0.53 / -0.32 / -0.31 |
| ign-ortho (tuning, other) | -1.1, -0.9 | -0.4, -0.8 |
| Kodak crops | +0.10 / +0.09 / +0.07 | -0.63 / -0.56 / -0.60 |

Largest loss: kv-grey, +0.27 at q40-80 and +0.37 at q80-95. Below quality 40 almost nothing changes. Work rises 0.1 to 0.3 % by the
counter; at speedTune 1 real instructions rise 1.55 %, so the counter misses part of it. Three-price gzip +0.9 KB; the
ordinary build is unchanged.

## Whole 16x16 blocks: the range limit follows the quantiser

As for 32x32 blocks: a 16x16 block is tried whole when its luma range is at most 2 quantiser steps. Only three-price.
Size in % at equal PSNR and equal work on the 56 tuning tiles, speedTune 1 / 0.7 / 0.4:

| | q15-40 | q40-80 |
|---|---|---|
| Kodak crops | -0.52 / -0.57 / -1.33 | -0.09 / -0.07 / -0.10 |
| maps, mean over the layers | -0.03 / -0.05 / -0.20 | -0.01 / -0.02 / -0.02 |

Largest losses: ign-ortho +0.38 at speedTune 1 and kv-grey +0.2 to +0.4, both at q15-40. Nothing changes above q80. Work at the
same setting rises up to 2.7 % at low quality. Three-price gzip unchanged; the ordinary build is unchanged.

## Every trial inside a leaf has a price, and there are more of them

A leaf used to run a fixed set of trials: extra luma modes, chroma from luma next to DC, identity transforms,
palettes. Each is now an offer, bought when what it is expected to save beats its work at the block's price. The
expectation depends on the kind, the block size and a class the block shows beforehand (three_price_trials.inc,
fitted by fit_trials.py), and follows what the image's own trials bring; away from the content that taught it, it returns to the
fitted value. New candidates: transforms along one axis (V_DCT, H_DCT; 4x4 and 8x8 luma), luma modes beyond the usual
ones, four more chroma palette sizes, exact palette colour bits and a palette from the neighbours' colours.

The trials saved work at speedTune 1. It keeps its work instead: its price ceiling is 14/16 of an octave lower,
fading out at speedTune 0.7.

Size in % at equal PSNR and equal work against 9d28a3b, bytes weighted within a layer, mean over the layers. For
speedTune 1 the previous version is read off the new version's curve:

| speedTune | q15-40 | q40-80 | q80-95 |
|---|---|---|---|
| 60 unused map tiles, 1 | -1.3 | -1.4 | -1.5 |
| 0.85 / 0.7 / 0.4 | -0.82 / -0.84 / -0.63 | -0.98 / -0.85 / -0.83 | -0.99 / -0.77 / -0.78 |
| 44 tuning map tiles, 1 | -1.2 | -0.7 | -1.5 |
| 0.85 / 0.7 / 0.4 | -0.56 / -0.70 / -0.55 | -0.69 / -0.60 / -0.62 | -0.69 / -0.37 / -0.67 |
| Kodak crops, 1 | -0.4 | -1.0 | -0.7 |
| 0.85 / 0.7 / 0.4 | -0.92 / -0.67 / -0.41 | -1.11 / -0.87 / -0.37 | -0.91 / -0.69 / -0.29 |

Work at the same setting: x0.96 to x1.01 at speedTune 1, x1.02 to x1.08 below. Losses: ign-slopes up to +2.0 at
speedTune 0.85 below q40 and +1.5 above on the unused tiles, smaller at speedTune 0.4 from q40; otm +1.8 at
speedTune 1 (one tile, 3 %). 4,950 files of 15 odd sizes from 1x1 to 768x511 decode with the right size, q100 exact.
Three-price gzip 117,428 -> 123,626 bytes; the ordinary build is unchanged.

## Transparency is searched by the three-price model

Until here the alpha frame ran the old speed settings. A lossy one now shares colour's budget and price; a lossless one
runs the full mode ladder at every speed and buys its 16x16 approximate palettes and further palette sizes by price.
Samples of 0 and 255 stay exact: a block is coded plainly first, and pushed outward only where one would be wrong.

Size in % at equal PSNR (composited on black and on white) and equal work against 8f64813, bytes weighted within a layer,
up to 10 unused transparent tiles per layer and 6 Kodak crops per mask, colour quality 15 to 95, speedTune 1 / 0.7 / 0.4:

| | exact alpha | alpha quality 60 |
|---|---|---|
| bas | -0.05 / -0.19 / -0.12 | +3.37 / +2.64 / +3.22 |
| ign-slopes | -1.32 / -0.92 / -0.37 | +0.93 / -1.36 / -3.40 |
| kartverket | -0.17 / -0.37 / -0.31 | +0.22 / -0.27 / -0.67 |
| kv-grey | -1.93 / -0.31 / -0.34 | -0.54 / -1.19 / -2.15 |
| nve-steep | -0.14 / +0.11 / -0.15 | +0.33 / +0.81 / +0.33 |
| photo, hard edge | -0.93 / -1.41 / -1.25 | -2.92 / -1.31 / +0.15 |
| photo, soft edge | -0.81 / -0.28 / -0.19 | +2.58 / -1.73 / -2.05 |
| photo, matte | -0.61 / +0.04 / +0.28 | +2.23 / +1.39 / +4.02 |

With lossy alpha the same setting does more work than before (x1.1 to x1.5); bas and mattes do not get it back in bytes.
14,720 encodes decode with every protected sample exact, and 2,811 of 1x1 to 4096x65 pass size_check. Opaque images: 308 three-price files identical, and the
ordinary build's opaque reference files too; its transparent output changes.
Three-price gzip 123,626 -> 124,590 bytes, ordinary 103,388 -> 103,874.

## Tried for the fastest setting, not kept

ign-slopes is the dearest layer at speedTune 1 (246 M instructions at q40-80 against 176 M for 1b314b1). Its prices are
right: 1 % less work costs 0.13 to 0.18 % in size there, more than the price asks, though less than on the other maps.
Halving the work speedTune 1 took over from the priced trials (`TP_FAST_SHIFT=7`) and a steeper ceiling above 16 x the
budget both bring it to about 218 M. But at q80-95 they make kartverket, ign, ngi and otm 4 to 10 % larger, and with
lossy alpha the steeper ceiling makes ign-slopes itself up to 22 % larger.

## Speed changes ported from 857d96b

The follow-up branch (codex/avif-three-price-followup) keeps output identical and reuses or vectorises work. Of its 16 source
commits since bd45153, these are in: 8a9475c (coefficient tail comparisons), 510c759 (forward DCTs by size), c54eb6f
(chroma moments), 34f0ca2 (narrow palette prediction), and by hand 7298382 (reconstruct into the frame), ef00948 (DC
prediction in merges) and parts of 236ce3b and b7ab33e. Real SIMD instructions at q75 against d2babdc, mean over 15 groups
of tiles: -4.5 % at speedTune 1, -4.7 % at 0.4 (kartverket -4.1 / -4.7, its zoom 10 to 11 -5.5 / -5.3, Kodak -5.1 / -4.0).
8a9475c brings 3 to 4 of that, 510c759 1 to 1.7.

Identical: 656 WASM files (exact, lossy and lossless; transparent and opaque), 308 native opaque files, the ordinary build's
opaque reference files. 720 encodes of 12 sizes pass size_check. Three-price gzip 124,590 -> 125,982 bytes, ordinary
103,874 -> 104,996.

Left out: cbcaa34 (changes output here: the spike class reads the residual it skips), 857d96b, the vector palette sums of
236ce3b and 70b4087 (under 0.15 % here, for 80 to 610 bytes each), 650ed80 (changes output, +1.9 KB there), b713576,
103f93a and ae7bc81 (written for the whole-image ramp and filter passes that any-size replaced) and 76b9d5e.

## Option savings refitted with low-zoom maps

The options' byte savings (`dr` in three_price_tables.inc) were fitted without the priced leaf trials and split stop, and with
too few low-zoom maps: at zoom 10 to 13 the first option saves about 10 points more than the tables said, elsewhere 1.5.
Refitted on 283 tiles with both running, 40 of them new Kartverket tiles at zoom 10 to 13. Against 1b314b1 at equal WASM
time, 122 Kartverket tiles kept out of the fit: zoom 10 to 11 from between -0.4 and +3.3 % to between -4.0 and -0.3 %.
Against the previous tables at equal work, 13 layers in three quality bands at five speeds: map mean -0.6 to +0.04 %; 11 of
190 cells lose more than 0.3 %, at most 0.6 % (ign-ortho, q15-40).

Known costs: with lossy alpha ign-slopes is 0.7 to 1.1 % larger at q15-40. At the same setting the work rises, by up to 9 % at
speedTune 1 (q15-40) and 0.5 to 7 % elsewhere. The options' work figures are known to be too low and are unchanged: correcting
them as well made kartverket 7 to 11 % larger at speedTune 1, q80-95.

sqrt(lambda) is now taken once per frame and `fsqrt` stops once it has converged; output identical.
Three-price gzip 125,982 -> 125,977 bytes, ordinary 104,996 -> 104,937.

## Speed and effort on one 30x curve

The setting x now stands for an average work of 30^(1 - x) times the fastest search (3.5 % per 0.01), read in two ways: speed
gives every tile the same work, up to an exchange of 0.16 % more bytes per 1 % less work; effort gives every tile the same
price in bytes per work. This replaces the budget curve, its extra cut at the fast end, the ceiling shift and the heavy-tile
tilt: the old budget at speedTune 1 was a tenth of what tiles spent. **Settings of earlier versions mean something else now:**
0.85, 0.7, 0.55, 0.4 and 0.2 did the work of about 0.91, 0.85, 0.76, 0.67 and 0.57.

57 map tiles kept out of the calibration (29 others), q30, 60 and 85, multiple of the fastest work:

| x | 0.95 | 0.9 | 0.8 | 0.7 | 0.6 | 0.5 | 0 |
|---|---|---|---|---|---|---|---|
| curve | 1.19 | 1.41 | 1.97 | 2.77 | 3.90 | 5.48 | 30 |
| speed | 1.07 | 1.28 | 1.82 | 2.43 | 3.23 | 3.90 | 4.51 |
| effort | 1.14 | 1.34 | 1.89 | 2.72 | 3.67 | 4.35 | 5.50 |

Size at equal PSNR and equal average work against the version before: speed -0.9 % at the fastest setting, then +0.1 to
+0.6 %; effort -1.7 %, then -0.1 to -0.4 %. A price relative to the tile's own bytes and work, tried for effort, gives 0.2 to
0.4 % more bytes than the fixed one.

## Modelled WASM time instead of instructions

`bq.py run ... --ir` now reports modelled WASM milliseconds (`time_model.json`: 0.039 ns per instruction, 5.0 per data cache
miss, 9.0 per mispredicted branch), which no load on the machine disturbs. Instructions alone hid 12 % of our time against
1b314b1: our palette search and map pricing mispredict more branches. Fitted on 120 encodes of both encoders, error 6.5 % on
tiles left out (two halves of the repeats differ by 4.5 %), mean per encoder within 1 %.

Check on another machine (a browser on Windows, 12 map layers, our speedTune 1 against the baseline's): the ratio of the two
times is off by -14 % on average with instructions (rms 16 %) and by +6 % with the model (rms 8 %).

`--wasm MODULE` also times 16 of the encodes against 16 of the reference encoder in one interleaved run and warns when the
model is off by more than the noise: a 95 % interval over tiles and repeats that lies beyond 2 %. Then rerun `time_model.py fit`.

## Parts of 3fd5c429, a2dd6616 and 060c5b62 (codex/avif-three-price-followup)

Taken: SIMD prediction of 4x4 directional blocks, sorting palette colours through a bitmap, and stopping the pricing of a symbol
run as soon as the probabilities settle. Files identical. Shipped builds: -1.0 % time (0.6 to 1.4 %), noise 0.4 %.
Not taken: the 8x8 predictor (0.3 to 0.5 % more speed for 0.7 KB gzip or more), the DCT layout and SIMD probability updates (no gain
here); the filter sampling no longer exists in this version.

## Speed and effort together

`speedTune` and `effort` can now be given together: a tile pays the lower of the two prices, so work is bought when either
setting would buy it and each tile gets the larger of the two amounts of work (median ratio 1.006, 5 to 95 %: 0.96 to 1.11).
Each alone gives the same files as before. 57 map tiles kept out of the calibration, q30, 60 and 85, size against 6a36fc3 at
speedTune 1; speed and effort are read off their own curves at the same average work. Heavy / light: 90th over 10th
percentile of the tiles' work.

| speed, effort | average work | size both / speed / effort | heavy / light both / speed / effort | worst tile both / speed / effort |
|---|---|---|---|---|
| 0.95, 0.95 | 1.32 M | -2.9 / -2.0 / -3.1 % | 3.9 / 2.4 / 7.5 | +3 / +4 / +12 % |
| 0.9, 0.9 | 1.69 M | -3.9 / -3.2 / -4.1 % | 3.5 / 1.8 / 8.8 | +2 / +2 / +9 % |
| 0.8, 0.8 | 2.53 M | -5.3 / -4.5 / -5.5 % | 3.5 / 2.2 / 9.2 | +1 / +2 / +8 % |
| 0.75, 0.75 | 3.01 M | -5.7 / -5.1 / -6.0 % | 3.4 / 2.6 / 9.2 | +2 / +2 / +8 % |
| 0.95, 0.85 | 1.79 M | -4.3 / -3.4 / -4.4 % | 5.6 / 1.7 / 8.9 | +3 / +2 / +8 % |

Speed needs its price cap: with a budget alone (map tiles of the calibration's kind, average work as speedTune 1) files grow
18 % and single tiles up to 159 %. Loosening the cap by half an octave saves 7 % work for 1.1 % more bytes and does not even
out the work, so it stays.

## Rectangular blocks: 16x8 and 8x16

A priced trial per 16x16 block, one direction, chosen from the horizontal and vertical pixel steps, reusing the modes and
palettes already found. The expected saving comes from bits per pixel and the strength of the direction. The slow end ran out
of candidates before, not of budget: a price 500 times lower changed nothing.

Effort 0 in multiples of the work of speedTune 1: map tiles 6.1 -> 7.4, kartverket 6.3 -> 7.6, Kodak 8.7 -> 10.3.
72 tiles the fits also used (58 maps, 14 Kodak), q30, 60, 85, size at equal work (at 0: at the same setting), against the
version without rectangles, %. An earlier table here turned PSNR differences into bytes with one rate per quality for all
tiles. That is wrong for tiles whose size hardly follows quality, and showed kv-grey as losing. These numbers use each
tile's own slope between neighbouring qualities, and the current code:

| setting | 1 | 0.9 | 0.8 | 0.7 | 0.5 | 0 |
|---|---|---|---|---|---|---|
| speed, maps | .00 | +.02 | +.04 | +.09 | .00 | -.52 |
| speed, kartverket | .00 | -.01 | +.17 | +.10 | -.23 | -1.33 |
| speed, Kodak | -.02 | +.14 | -.21 | -.22 | -.99 | -1.31 |
| effort, maps | .00 | .00 | .00 | -.01 | -.35 | -.67 |
| effort, kartverket | .00 | .00 | .00 | -.04 | -.54 | -1.28 |
| effort, Kodak | .00 | .00 | .00 | -.32 | -.86 | -1.47 |

57 map tiles kept out of every fit, with the version before the last two changes: maps -.57, kartverket -.90 at effort 0; at
the other settings at most +.05 (maps) and +.22 (kartverket).

Modelled time against the version without rectangles, 28 tiles at q60, % (work in brackets):

| setting | maps | kartverket | Kodak | nve-steep | ch-relief |
|---|---|---|---|---|---|
| effort 1 | +1.1 (0) | +1.2 (0) | +2.0 (0) | +1.6 (0) | +1.5 (0) |
| speed 1 | +1.3 (0) | +2.1 (0) | +2.3 (0) | +1.7 (0) | +2.0 (+.7) |
| speed 0.9 | +2.3 (+.8) | +6.6 (+5.1) | +5.9 (+2.7) | +11.5 (+6.8) | +4.1 (+.8) |
| both 0.9 (q30, 60, 85) | +2.1 (+.6) | +4.7 (+3.1) | +3.1 (+.1) | +12.0 (+8.1) | +4.5 (+.4) |

Trials took 1.32 times the time their counted work stood for, palettes 1.7 times. That work is counted now (11.7 ns per unit
against 11.4 for the whole tile). On nve-steep the file is the same at every setting: larger blocks always win, so nothing a
rectangle saves lasts. Trials whose four blocks have already lost to the block around them are no longer made; elsewhere 91 to
96 % of what trials claim reaches the file's partition.

Three-price gzip 126.7 -> 140.4 KB, 137.2 KB after sharing code with the squares; the ordinary build is unchanged.

## The controller's forecast counts the trials

`Controller::work_at` summed the options' work only. The trials bought inside them (rectangles, palettes, further
candidates) grow as the price falls, so the forecast was too flat: with the options exhausted it fell to price 0
(11 / 27 / 65 % of superblocks at speed .8 / .65 / .5), bought poor trials at the floor and paid for them later in the
tile. `trial_share` is real over modelled work by octaves of price x work / bytes, measured at fixed prices on 72 tiles;
refit it when trials are added. The floor falls with the setting at the slow end, to four times effort's price.

Size at equal work, 358 tiles, q20-80, speed 1 / .9 / .8 / .7 / .5: maps -.13 / -.16 / -.16 / -.19 / -.14 %, Kodak
-.32 / -.72 / -.25 / -.21 / .00 %, worst layer and setting +.08 %. Effort alone is unchanged.

## Halves and quarters of 8x8 to 32x32 blocks

8x4, 16x8, 32x16 (halves), 16x4 and 32x8 (quarters), each also upright, bought like 16x8 before: one trial per node and shape
class, the direction from the pixel steps, its price from a table of expected yield per shape and bits per pixel, corrected
by a learned level per shape. Three things decide whether the middle of the scale loses:

- One yield table for all shapes was wrong by 1 to 100 between shapes; with a table each, the best 20 % of the work finds
  42 % of the gain instead of 28 % (tiles left out).
- A unit of work in these trials took 1.15 to 1.4 times the time of one on squares. `rect_extra` charges that.
- `trial_share` has to include the new trials. `fit_trial_work.py` refits both.

.65 of a predicted saving counts (`rect_keep`): .3 and .45 shorten the scale and gain nothing before it.

Speed and effort together, size at equal work, 358 tiles, q20-80, %; from .35 on the version before has nothing left to try
and its best size is the reference:

| setting | 1 | .9 | .8 | .7 | .6 | .5 | .35 | 0 |
|---|---|---|---|---|---|---|---|---|
| maps | +.01 | -.07 | -.04 | -.03 | +.03 | +.09 | -.26 | -.66 |
| kartverket | +.01 | -.10 | +.01 | +.02 | -.03 | +.07 | -.81 | -1.50 |
| Kodak | .00 | -.16 | +.04 | +.10 | +.21 | +.07 | -1.29 | -2.26 |
| 58 tiles outside every fit (part of the 358) | +.01 | | -.05 | | +.06 | +.12 | | -.63 |

Largest layer loss +.39 (ngi at .5): the forecast's error moves work between tiles there, and the large ones get .87 to .9 of
what they had. nve-steep shows +.36 at 0 with the same bytes (+.01 %): on nearly exact palette tiles PSNR jumps.

At equal modelled time (28 tiles, q30 and 60; 1 / .8 / .6 / .4 / 0): maps +.03 / -.08 / -.05 / -.24 / -.88, Kodak +.09 / -.68 /
-.29 / -1.09 / -2.84. Slowest over fastest in modelled time, before -> now: maps 7.3 -> 15.2, Kodak 11.7 -> 27.1,
nve-steep 2.4 -> 3.1; in work: maps 9.4 -> 19.4, Kodak 15.7 -> 35.3.

Left out at equal work, effort 0: both quarters +.23 % on Kodak, +.12 % on kartverket, +.04 % on maps, for .1 KB; 8x4 +.55 %
on kartverket, -.20 % on Kodak.

Three-price gzip 135.5 -> 137.3 KB. The whole search of these shapes hangs on `decide_rect()` and is 9.4 KB of that; 8.1 KB
were there for 16x8.

## Work is priced by real WebAssembly time
Until 2a78d244 the weights followed instruction counts and modelled native time. In the browser's code the same unit then took
very different times: least where a frame is nearly free, most in the coefficient search. `fit_real_time.py` fits them on timed
encodes of the module: 122 pictures, settings 1 to 0, 4:4:4 and 4:2:0, about 7800 encodes, each judged by a fit that has not
seen its picture.

- A frame costs by the pixel (1.43 units, a quarter for alpha), whatever its size, sampling or colours, no longer one sum.
- Blocks over 16x16 cost nothing per pixel beyond what their kernels count.
- No surcharge by shape (`rect_extra`) or on slope trials is left, nor a factor on lossless frames.

Counted work against real time on 2a78d244, 46 tiles and 10 film crops, median error in %; q10 / 30 / 60 / 90 at setting 1:

| | settings 1 / .8 / .5 | all, setting 1 | film, setting 1 | spread |
|---|---|---|---|---|
| before, 4:4:4 | -24 / -12 / -5 | -24 / -22 / -24 / -23 | -93 / -47 / -52 / -30 | 26.6 |
| now, 4:4:4 | +1 / +1 / 0 | +7 / +4 / -2 / -2 | -10 / -3 / -5 / -1 | 8.9 |
| before, 4:2:0 | -29 / -16 / -9 | -36 / -29 / -29 / -26 | -91 / -50 / -50 / -30 | 25.6 |
| now, 4:2:0 | +1 / +2 / 0 | +6 / +4 / -2 / -2 | -10 / -8 / -5 / -3 | 9.0 |

One unit stays 10.6 ns, so settings and option prices keep their meaning.
## One price of a bit for the whole picture

`rate_weight` raised the price of a bit per superblock by its content (pressure, tone, vanishing differences; up to 1.9 times). One
price, 1.2 times the former base, is better on maps and on film, so the weight and all that measured content for it are gone
(`local_content.hpp`; the filters' settings are in `frame_filters.hpp`). What the rounding of the input still needs is counted on
the superblock at hand (`precision_share`). The base is now .0343 of the squared DC step; the quantizer that goes with a quality is the same.

Against 2a78d244, 364 tiles, 23 qualities (8 to 96), size at equal PSNR and equal work, in brackets the change of work:

| setting | q 8-28 | 28-60 | 60-96 | all | tiles over +1 / under -1 |
|---|---|---|---|---|---|
| 1 | -.40 (-3.6) | -.19 (-2.2) | -.12 (-1.6) | -.23 | 1 / 7 |
| .8 | -.29 (-4.2) | -.05 (-2.3) | -.06 (-1.8) | -.13 | 1 / 1 |
| .5 | -.14 (-3.7) | -.06 (-1.2) | -.04 (-.9) | -.08 | 0 / 1 |
| 0 | -.13 (-.8) | -.11 (-.2) | -.06 (-.1) | -.09 | 0 / 0 |

Worst: otm z16_33059_22699 +1.4 at .8, mapterhorn z12_2130_1457 +1.2 at 1.

40 film frames, 4:2:0, at .1-.4 bits per pixel, equal PSNR: -.84 / -1.00 / -.73 / -.55 % at 1 / .8 / .5 / 0 for +.2 / +3.8 / +4.0 / +1.9 %
of work; below .1 -.68 to -.88.

The factor, 113 tiles, all qualities, at 1 / .8 / 0: 1.1 -.09 / -.04 / -.04, 1.2 -.22 / -.07 / -.06, 1.35 -.28 / -.12 / -.04 with
more tiles over +1; on 16 film frames at 0 1.0 and 1.4 gain -.4 where 1.2 gains -.65.
The forecasts did not lean on the weight: moving that of the splits by half an octave gives +.08 / +.07 at 1, -.03 / +.05 at .8,
-.02 / +.01 at .5 (down / up), that of the trials +.38 / -.16, -.04 / +.02, +.08 / -.03. Nothing was refitted.

Three-price gzip 149.9 -> 148.3 KB; the ordinary build is the same file; lossless files are the same.

The forecasts of work follow: those of the trials inside a leaf, of shapes, of the further trials and of a 64x64 block's trial
by the ratio of new to old units in the same trials, the splits' work model and `trial_share` fitted anew. The splits' saving
model stays, as does their work model at 64x64, but for a constant: a fit there rests on too few pictures. Lossless keeps its
time and size with a price 2 to 0 sixteenths of an octave lower.

Below a floor of saving per work, relative to the whole block's own, a split is only tried at random. A whole block that took
next to nothing made any split many times its work, so splits that paid were refused: single steep-slope tiles lost 5 to 8 %.
The floor now counts at least 2 units per pixel for the whole block. nve-steep, 28 tiles, q70 to 95, at equal work against the
version before the refit: +.97/+.72/+.84 % at .8/.65/.5 without it, -.29/-.31/-.26 % with it.

## The forecast of a picture's work knows its quality
The controller finds the price at which a picture's forecast work meets the budget. The options' own work is fitted at three
quantisers and held constant beyond the coarsest, qindex 164, while real work keeps falling there. So low qualities were forecast
too dear and got too little time, and high qualities too much: on film at setting .5, q10 took 37 ms and q90 392 ms per crop.

`with_trials` now also lowers the forecast by 2^(-1/70) for every step of qindex past 164, and raises it by a sixth for twice the
bytes per pixel. `fit_image_work.py` fits both together with `trial_share`; on other pictures (61 tiles, 8 film crops) the
constants in use miss by .66 and .56 octaves, a refit there by .59 and .70 when held out, so they stay.

Against the version before, 182 tiles and 20 film crops at the same total time over all qualities:

| setting | 1 | .9 | .8 | .65 | .5 | .35 | .2 |
|---|---|---|---|---|---|---|---|
| tiles, mean size % | -.19 | -.21 | -.28 | -.18 | -.15 | -.12 | -.04 |
| film crops, mean size % | -.15 | -.17 | -.30 | -.37 | -.36 | -.08 | +.02 |

Time moves from high to low qualities, where the bytes are few: the sum of all bytes grows by .1 to .4 % (film .4 to .8). What a
doubling of the time saves is now nearly the same at every quality: 1.0 to 1.2 % on tiles at .5 to .35, before .9 to 1.7.

The plan for a lossless alpha frame's price is made before colour's quantiser is set, so `start_controller` is given it.

## The settings curve refitted, both readings together
Speed and effort at the same setting (the default) now spend 9.2 ms x 30^(1 - setting) of counted work on average over 91 tiles at
q10 to 90. The prices come from `settings_curve.py`, corrected by encodes with both readings, but for the first three; the budgets
from `fit_budgets.py`, which reproduces them. The steps are even, about 1.5x
an eighth; the last one is shorter, as little is left to try, so 0 takes about 23x as long as 1 by count.

Near setting 1 the balance of the two counts. With the curve's own prices (-119, -147, -167) high qualities lost time and single
small map tiles up to 13 %; with prices of -128, -151, -168 and a smaller budget to pay for them, at most 2.6 % (182 tiles).
A still lower price and budget (-130, budget 10) costs .1 to .2 % more in total.

Real time of the module in ms, 91 tiles and 8 film crops, q10 to 90, settings 1 / .9 / .75 / .5; a second copy of the base within 1.1 %:

| | tiles | film |
|---|---|---|
| 9f02195e | 9.5 / 13.7 / 22.6 / 51.6 | 17.2 / 22.8 / 39.3 / 128.2 |
| 2a78d244 | 9.9 / 14.4 / 26.3 / 63.7 | 17.0 / 23.6 / 48.7 / 164.9 |
| now | 9.5 / 12.7 / 21.3 / 48.4 | 16.8 / 21.8 / 38.8 / 80.6 |

At 0: 231 ms, 21x setting 1 (film 33x); 9f02195e 173 ms. Film at .5 takes 59 to 100 ms from q10 to q90, before 37 to 392.

364 tiles at equal work against 2a78d244, with the new work weights and forecasts, mean size in %:

| setting | .94 | .9 | .8 | .65 | .5 | .25 | 0 |
|---|---|---|---|---|---|---|---|
| all | -.34 | -.20 | -.22 | -.26 | -.21 | -.20 | -.01 |
| worst layer | +.06 kv-grey | +.57 mapterhorn (6 tiles) | +.01 kv-grey | +.09 kv-grey | -.05 kv-grey | +.03 mapterhorn | +.01 swisstopo |
| tiles over +1 % | 6 | 11 | 6 | 3 | 4 | 5 | 5 |

29 held-out frames in 4:2:0: -1.29/-1.11/-1.04/-.97 % at .9/.8/.65/.5, one over +1 % (+1.1).

## 32x32 and 64x64 blocks in four luma transforms

One mode for the block, each quarter with a transform type of its own and predicted from the quarters before it (`cut.inc`, squares of 32x32 and 64x64, one
level). A priced trial after all others of the node. The forecast (`cut_forecast.inc`, from `fit_cut.py`) gives saving and work; the steps are bought one by one: the
block's own mode with cosine transforms, all types, up to three more modes by transformed difference, chroma. Fitted on 91 tiles and 40 film frames.

Against e2ec9e0c. Film: 20 frames neither fitted nor tuned on, 4:2:0, bands by bits per pixel. Size at equal PSNR / counted work / size at equal work, %:

| setting | < .02 | .02-.05 | .05-.2 | .2-.6 | .6-2 | frames, equal PSNR |
|---|---|---|---|---|---|---|
| 0 | -1.29 / +16 / -1.22 | -1.31 / +11 / -1.20 | -.78 / +9 / -.72 | -.24 / +6 / -.22 | -.09 / +4 / -.07 | -.92 |
| .5 | -1.02 / +11 / -.47 | -1.54 / +13 / -.93 | -.86 / +11 / -.44 | -.01 / +2 / +.05 | 0 / 0 / +.01 | -.89 |
| .8 | -.60 / +3 / -.34 | -.88 / +8 / -.03 | -.10 / +2 / +.06 | +.01 / 0 / +.01 | 0 | -.33 |
| 1 | 0 | 0 | 0 | 0 | 0 | 0 |

364 tiles, mean of the map layers and of the photo layers, the same three figures; in the last columns the worst layer at equal work and all tiles over +.5 % at equal PSNR:

| setting | mode | maps | photos | worst layer | tiles over +.5 % |
|---|---|---|---|---|---|
| 0 | 4:2:0 | -.08 / +4.1 / -.02 | -.05 / +2.5 / -.03 | +.05 kv-grey | ngi z16_33277_21911 +.72, kv-grey z16_34124_18958 +.63 |
| 0 | 4:4:4 | +.01 / +3.6 / +.05 | -.05 / +2.9 / -.03 | +.33 mapterhorn (6 tiles) | mapterhorn 12_2130_1457 +1.47, otm z15_17029_9120 +.74, kv-grey z16_34124_18958 +.63 |
| .5 | 4:2:0 | -.03 / +1.2 / +.01 | -.03 / +.5 / -.02 | +.08 otm | otm z16_34198_18044 +1.42, bas z11_1017_1059 +.69, otm z16_34058_18241 +.66, ngi z16_33277_21911 +.60 |
| .5 | 4:4:4 | -.01 / +1.0 / +.02 | -.04 / +.7 / -.02 | +.06 kartverket | otm z16_34058_18241 +.84, bas z11_1017_1059 +.69 |
| .8 | both | 0 / +.1 / +.01 | 0 | +.04 bas | none |
| 1 | both | 0 | 0 | +.01 bas | none |

So a tool for film at low rates; tiles are level. No held-out frame is over +.5 %. The tiles that are, mostly are so by one or two qualities of a file of 300 to 1,100 bytes.
mapterhorn 12_2130_1457 was traced (quality 20, -.93 dB for -3.9 %): one split won a near-tie (.2 % of its cost) in the first superblock with 47 bytes less for more error,
and later superblocks then decide otherwise. That picture gains about twice what a bit is priced at, so fewer bytes at more error lose on its curve. The others were not traced.

Proven: 10,746 encodes in 4:2:0 and 4:2:2 decode to the encoder's own reconstruction, the short set (1,264 encodes each) in 4:4:4 and 4:2:0 in a sanitised build too; no file or work depends on
the picture before it (1,092 encodes); lossless sizes unchanged on all tiles; the ordinary build is byte-identical. Module 317,649 to 321,720 bytes, with gzip -9 149,330 to
150,458 (+1,128; Python's zlib says +2,508).

Open:
- Time grows more than counted work on film: +12 % against +9 % at 0, +13 % against +10 % at .5 (native build, 5 frames, best of 3). Not measured in WebAssembly.
- `cut_keep` 1.2 was chosen on 10 of the tuning frames and 91 tiles, on the state before e2ec9e0c, and not looked at again after the refit.
- The second level (4x4 transforms) and the fuller search in 8x8 and 16x16: `kit/handoff/transform_split`. Not begun as priced trials.
