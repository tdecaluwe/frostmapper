# Tiny AVIF cost-based speed control

The C++ build treats speed as a budget for encoder search. AV1 quantization still
comes from quality. The speed control changes which alternatives the encoder
tries, so bytes and decoded quality can both move at a fixed quantizer.

## Author a tune

Add a proposal to [speed_tunes.def](src/speed_tunes.def):

```cpp
SPEED_TUNE(DeeperRdoq,
    (Bid{Work<1>{{operation_work(250'000, 12'000)}}, MarginalReturn{4, 2}}),
    Bind{rdoq_tail_candidates, scale(2)})
```

The work estimate is the added work at full activation, per 256×256 tile.
`operation_work` combines sample visits and coding operations using the two
weights in [speed_costs.inc](src/speed_costs.inc). The weights convert both
counters to one work unit. Their ratio controls how the model prices the
two kinds of work. Ultra's own estimate uses the same units.

`MarginalReturn{4, 2}` means the marginal equal-quality compression benefit
falls linearly from 4 to 2 as activation rises. Give all proposals the same
return units. For example, express the instantaneous return per doubling of
work at one common reference workload. The resolver needs the relative
returns, so multiplying every return by the same positive constant gives
the same allocation. Return values must be finite, nonnegative and
nonincreasing. Supply several `Work` samples for a piecewise-linear work
estimate. A bid can use the compile-time `lossless` flag to price a
proposal differently for the two encoding modes.

Use one proposal for coupled settings. The tune expression can combine
several binds with `+`, and the marginal return and work estimates apply to
the resulting change as a whole. Separate proposals must touch distinct
block-search knobs. Any remaining interaction in work or compression is a
reason to price those proposals jointly. A multiplier on the encoder's
entire current work couples it to every other proposal. Price it inside
a joint model or express its marginal work against an explicit reference
before giving it to the additive allocator.

## Resolve the allocation

The compiler walks marginal returns from highest to lowest and folds the
allocation into work breakpoints. Two active proposals progress at the same
marginal return. For returns falling from 4 to 2 and from 3 to 1, their
activations overlap between 3 and 2. At return 2.5, they are three-quarters
and one-quarter active respectively. Work estimates determine the budget
at which each change occurs. A shared return with constant slopes uses
the same activation fraction for the tied proposals.

At runtime the encoder converts `speedTune` to a work target of
`Ultra work × 100^(1 − speedTune)`. The numbered scale runs from s1 at
`speedTune = 1` to s100 at `speedTune = 0`. Each numbered step multiplies
the budget by `100^(1/99)`. Adding a more expensive tune can extend the
active range without changing the step size.

The internal resolver can continue on the same curve beyond s100. Search
holds at full activation once there is no more work to allocate, even when
that happens before s100. The encoder interpolates the compiled allocation
once per frame and prepares the settings for that frame's thresholds. A deterministic
block hash selects the complete settings for each search decision. Using a
shared draw gives each proposal its requested activation probability and
keeps the number of settings combinations linear in the number of proposals.
Block decisions remain discrete, so nearby budgets can produce identical
output on a finite tile.

## Place work within a frame

The experimental [block work bias](src/block_work.hpp) is disabled by
default. Set its weights to `{2, 1}` and rebuild to reproduce the edge trial.
It scores luma and chroma edges from
gradients sampled inside each block. For a deterministic subset of horizontal
pairs of equally sized blocks, the higher-scoring block receives the more
expensive search assignment. The pair keeps its original two assignments.
The luma and chroma weights control how the encoder ranks the blocks.

The bias applies when a lossy colour frame mixes search levels. The tile's
modeled budget and each visited pair's mix of search levels stay fixed.
The feature probes take a little work, and different partition decisions can
change which pairs are visited, so operation counts and runtime can move.

### Experimental luma trial quota

In a C++ stats build, pass `luma_trial_quota=N` through `fm_config` to let
the luma search try one additional, previously untested mode on eligible
lossy colour blocks. A 4×4 trial costs one unit, an 8×8 trial costs four,
and larger trials are charged by area. The 64×64 prediction-only path
does not use this quota. The default is zero.

Each superblock releases a share of the quota, and unused work carries
forward. The next superblock relaxes the SAD-gap threshold after an
underspend and tightens it after spending the available work. Near-exact
predictions are skipped. The threshold uses the cheapest prediction and
the best mode still untested, scaled by block area and quantizer. The
`luma_quota_spent` and `luma_quota_trials` stats include extra trials on
blocks the partition search later discards. The quota adds work above the
selected `speedTune` for this experiment.

### Shared tile work budget

The C++ encoder adjusts search using measured work per tile. It
counts partition, chroma, palette, luma and transform trials,
including trials in discarded branches. As work is spent, the
controller adjusts the remaining superblock allocations.

The extra cutbacks are reserved for the cheap end of the search.
The marginal allocator provides the rate–distortion return at the
requested work budget. Color cutbacks fade in as that return rises
from 4.0 to 4.6 in the allocator's existing units. When the work
deadline is exceeded, this share selects a cheaper block policy
with an 8×8 minimum, fewer coefficient trials, and shorter
angle search. All tested candidates still use normal rate–distortion
scoring. More generous budgets use the normal floor and can spend
work on higher-return candidates.

Lossless alpha scores rate alone because decoded samples must be
exact. Its cutbacks fade in from a marginal return of 1.2 to 4.0
on the lossless curve and limit approximate palette and prediction
search after the work deadline. The price bands are policy estimates
on the model's scale.

At q65 and above a translucent tile with at most five visible RGB colors
uses the exact color palette path. This shortens search on categorical
overlays without smoothing their edges. Required reconstruction,
entropy coding and device timing can still put individual tiles
outside a twofold range.

The tile budget weights a coding operation eight times as heavily as a
sample visit. It uses the same weights for its reference and measured
work. The speed curve's search allocation uses its own work estimates.

At the fast end, tiles with lossy color and lossless alpha can share a work
budget. The encoder searches alpha first and charges its measured work to
color after an allowance for simple masks. Costly alpha uses a shorter
lossless search once its deadline is reached. The color budget remains
positive because required coding still needs work.

The cheap color policy restores the wider palette ladder where alpha work
leaves room for it. Larger palette trials require the four most frequent
luma values to cover at least 40% of the block. With a costly alpha frame,
a 16×16 parent can stop if its rate–distortion cost per pixel is below the
split trial price. The parent cost bounds the possible gain from a split.
The split trial price increases with both measured alpha work and the
marginal return required by the requested speed. The extra split charge
ramps up between marginal returns of 4.70 and 4.80, near the fastest end
of the speed curve. When the split price exceeds four lambda-scaled bits
per pixel, the cheap color policy defers the DC chroma transform. It
skips that transform when a valid chroma-from-luma candidate reduces
squared prediction error by at least 15%. The saved work allows more splits at
the fastest setting.

When alpha work prices a full split out of the budget, the encoder can
still try four 8×8 blocks with one ranked luma mode each. This reduced
search skips the additional luma mode and transform-split trials.
For tiles with that same alpha pressure, the color encoder samples
squared opacity per superblock and uses delta-qindex to favor visible
regions. Lossless alpha coding is unaffected by this color allocation.

Before search begins, the tile budget uses the existing ramp prepass's
8×8 luma ranges to distribute discretionary work across superblocks.
Each cell's range is capped in quantizer-scaled units. The shares sum
to the same tile budget, and actual work still updates the remaining
allocation as the encode proceeds.

Mixed search policies can still compare chroma-from-luma when DC
quantizes both chroma residuals to zero. This keeps a useful prediction
available for gentle color gradients. The comparison is available through
q44 and fades out by q60. Saturated endpoint policies keep their original
choices.

When the tile feedback tightens search, it also reduces the fraction of
luma palette blocks screened down to one candidate. Full rate–distortion
comparisons of the existing palette sizes can recover compression on
tiles whose other search was curtailed. These comparisons count against
the same work budget.

At higher search effort, the tile budget also spends more of its work on
coefficient rate–distortion search. The change fades in from q20 to q40
and from about s15 to s23. At full strength the frame keeps the
split-transform signalling selected by the requested speed policy unless
the lower-quality probe needs to enable it.

At lower quality the budget also gives certain 8×8 blocks a cheaper
split-transform trial. When ordinary split search was curtailed and the
unsplit coefficient scan reaches position 12, the encoder can try
splitting with the luma mode it already selected. The trial shares the
tile budget and uses no tile classification.

The same budget can retain both parts of a partition search when a
16×16 palette candidate costs at least 0.9 estimated bits per pixel.
In that case the search compares four 8×8 children with their usual
split-transform candidates available. The lower-quality coefficient
search uses a gentler rate weight to preserve decoded quality.

For costly unsplit 16×16 blocks near the learned split cutoff, the tile
budget also checks the four 8×8 children with one split-transform mode
available per child. The comparison counts against the same budget. The
cutoff margin grows from q48 to q80.

At higher quality the budget can screen directional chroma using angle
deltas −3, 0 and 3 for horizontal and vertical prediction. It also
tries the selected luma direction when that supplies a distinct
candidate. The coarser scan fades in from q50 to q60.

From the third superblock, unused budget can buy up to two more luma
mode trials and one more split-transform trial. At coarse quantizers the
feedback also measures the setup work for 4×4 transforms. Loose budgets
can buy up to three more luma trials, with half as many additional
split-transform trials in expectation. The deterministic block hash
rounds fractional trial counts. At q54 through q66 the search preserves
the option of shared chroma prediction in an 8×8 partition and increases
primary chroma CDEF by one level. Plain lossless color uses the lossless search ladder.

At q76 through q86, the share of flat samples and strong edges can raise
luma deblock and CDEF while reducing chroma deblock and primary chroma
CDEF. This uses two counts from the existing source scan.

Stats builds default to open-loop search. Set `work_feedback=2` through
`fm_config` to enable the tile budget, or `work_feedback=1` to try the
reference-superblock experiment. The stats build collects detailed
counters, so use the normal C++ build to measure production wall time.

## Built-in proposals

The original preset differences are split into four proposals. Each keeps
its own search levels and advances on its own activation:

| Proposal | Coupled settings |
|---|---|
| Partition | Learned and fixed split stopping, coarse-block gate and ramp screening |
| Chroma and palette | CfL and DC gates, directional chroma, palette eligibility and palette search |
| Luma and transforms | Luma shortlist, transform candidates and splits, and their rate-search settings |
| Lossless | Intra shortlist, filter-intra shortlist and directional gradient pruning |

Lossy frames allocate work across the first three proposals. Lossless frames
allocate to the last one. Local levels use the original settings where
applicable. The original operation estimates and marginal returns set
the default allocation. Replacing them with a fit from isolated search
groups shifted work toward more expensive policies in closed-loop
encodes. At normalized speed 0.82, the fitted allocator on its own
increased median CPU time from 16.5 ms to 18.4 ms on the 18 held-out q75
tiles. The shared tile budget remains separate from these estimates.
Intermediate speed values can select
combinations absent from the original ladder.

Edit [search_groups.hpp](src/search_groups.hpp) to change a built-in group's
settings, [speed_costs.inc](src/speed_costs.inc) to change its operation
estimates, or [speed_policy.hpp](src/speed_policy.hpp) to change its return
estimates. Add a separate proposal for block-search knobs without an existing
owner. Each group can apply to a different fraction of blocks.

Colour and auxiliary alpha frames resolve separately. Frame-syntax changes
still need to be applied at frame scope. For example, if any selected
settings enable transform split, the frame permits signaling it.

## Lossless proposals

[speed_tunes.def](src/speed_tunes.def) adds lossless search beyond the
Lossless group: palette colour choice, 8×8 to 16×16 intra blocks, chroma
intra under luma palettes, decisions with adapted CDFs, adaptive palette map
rates and wider chroma, palette and intra searches. Each proposal's work is
its measured added time with every higher-return proposal active, as a
fraction of the frame's s1 time in units of the lossless Ultra work. Its
return is the measured size saving per unit of that work, scaled by the
Lossless group's ratio of nominal to measured return on the same frames.
Colour tiles and single-plane frames (alpha planes and grey tiles, priced
on alpha planes) resolve separate allocations. Single planes do not bid for
chroma search or for proposals that do not reduce their size. An alpha plane
whose work is charged to the colour budget keeps the earlier search, since
the proposals are priced on the plane's own time.

All returns are below the Lossless group's, so up to s2 the encoder matches
the earlier ladder exactly. Lossless time then follows the Ultra work curve
until the proposals are fully active near s52; single planes stay below it.

These proposals change the coding style of a frame: its mode and palette
mix and its rate model. Mixing styles within one frame dilutes the adapted
CDFs and makes the decisions a partition search compares inconsistent. A
hash of the frame's samples therefore draws one setting for the whole frame,
and a proposal's activation is the share of frames that use it. Blocks on
the alpha budget floor keep the floor's search.

## Content controls

`photo_palette_min_top4_share` (`p4`) can admit a palette trial inside a
photo-classified frame when its local sample is sufficiently concentrated.
Zero keeps the default palette policy. The sample uses 16 regularly spaced
pixels and measures luma or chroma separately. Rate–distortion search
still chooses the predictor. A threshold of 0.75 recovered some Swiss
topo palettes and left the sampled aerial encodes byte-identical. It
remains opt-in because screening itself costs work.

`smooth_aq_qindex_delta` (`aq`) and `smooth_aq_max_variance` (`aqv`) can be
composed in a normal C++ build. AQ remains off at zero. The variance-based
AQ reduced plateaus on Swiss relief more than the tested plane-fit
gates. CDEF and deblock remain independently adjustable.

## Best tune on the speed curve

The lossy colour curve also has a high-work interval for the joint tune.
The explicit profile supplies the partition and palette settings together
at its measured rate–distortion point. The adjacent stock policies and
the tuned policy interpolate in the existing logarithmic work scale.
The allocation credits the tuned share with up to 5.5% extra work at q75
and above, with the credit fading in from q60. The feedback strength
ramp and search deadline use the requested speed. The deadline keeps
the existing redistribution of work across superblocks.
The block hash distributes the two policies, and the frame's deblocking
level follows the same share. Tile feedback still accounts for work on
the faster side of the interval. Lossless and auxiliary alpha frames keep
their own search allocation.

## Measurements

A stats build can check the speed curve against work, wall time and AVIF size. Use 256×256 RGBA inputs and pass an
output directory to save AVIFs for decoded quality comparisons.

```sh
cd tools/avif-encoder
sh bench/build_tiny_stats_wasm.sh /tmp/tiny-speed-stats.wasm
node bench/calibrate_speed_curve.mjs /tmp/tiny-speed-stats.wasm /path/to/tiles speed 75 /tmp/speed-avifs
```

Use `speed` for a sampled sweep or `all` for the full set of public speed settings.

To measure isolated search groups with the native C++ stats CLI:

```sh
cd tools/avif-encoder
c++ -std=gnu++20 -O2 -ffp-contract=off -DTINY_DEV \
  tiny/src/av1.c tiny/src/tavif.c tiny/gen/tiny_cli.c -o /tmp/fm-tiny-cli
python bench/calibrate_search_groups.py /tmp/fm-tiny-cli /path/to/rgba-tiles > /tmp/fm-search-groups.csv
```

Each file is a raw 256×256 RGBA tile. The CLI accepts `TINY_SPEED` between
0 and 1 together with `TINY_AVIF=1` to measure the full policy. Set
`TINY=work_feedback=2` to enable feedback in the stats build.
