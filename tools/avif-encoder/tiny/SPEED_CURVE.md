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
estimate. The optional `content` argument in the bid expression lets an
author choose rates or costs by content class.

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
applicable. The per-content costs are hand estimates informed by the old
preset totals. The marginal returns are also estimates. Intermediate speed
values can select combinations absent from the original ladder.

Edit [search_groups.hpp](src/search_groups.hpp) to change a built-in group's
settings, [speed_costs.inc](src/speed_costs.inc) to change its operation
estimates, or [speed_policy.hpp](src/speed_policy.hpp) to change its return
estimates. Add a separate proposal for block-search knobs without an existing
owner. Each group can apply to a different fraction of blocks.

Colour and auxiliary alpha frames resolve separately. Frame-syntax changes
still need to be applied at frame scope. For example, if any selected
settings enable transform split, the frame permits signaling it.

## Optional measurements

The build uses hand-supplied costs and returns. A stats build can check them
against work, wall time and AVIF size. Use 256×256 RGBA inputs and pass an
output directory to save AVIFs for decoded quality comparisons.

```sh
cd tools/avif-encoder
CPP=1 STATS=1 sh tiny/build_wasm.sh /tmp/tiny-speed-stats.wasm
node bench/calibrate_speed_curve.mjs /tmp/tiny-speed-stats.wasm /path/to/tiles speed 75 /tmp/speed-avifs
```

The `stages` benchmark mode measures the original preset transitions for
comparison. Use `speed` or `all` to measure the current allocation.
