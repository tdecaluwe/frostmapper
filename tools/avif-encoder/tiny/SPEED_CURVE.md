# Tiny AVIF cost-based speed control

The C++ build treats speed as a budget for encoder search. AV1 quantization still
comes from quality. The speed control changes which alternatives the encoder
tries, so bytes and decoded quality can both move at a fixed quantizer.

## Define the relative order

A `Stage` names the policy reached at full activation and prices the transition
from the preceding policy. The same stage can change one setting or a coupled
group. Give related settings one measured transition when changing one would
alter how often another runs.

```cpp
constexpr auto table = invert_cost(
    Policy::Fast, 120'000'000.0,
    Stage{Policy::ExpandedChroma, Work<2>{{2'000'000, 6'000'000}}},
    Stage{Policy::FullSearch, WorkFactor{0.5}});
static_assert(table.valid);
```

This example starts at 120 million instructions. The chroma stage adds two
million at half activation and six million at full activation. The next stage
increases the incoming total geometrically, up to a factor of `2^0.5`. Neither
stage specifies a public speed step. The bounds can also be in milliseconds or
a unitless ratio relative to a measured baseline. Each callable must return
the incoming cost at zero activation and increase monotonically over its
supported activation counts.

The compiled profile orders Ultra → chroma and palette refinement → Fast →
Balanced → Best. The refinement stage restores the CfL window, the DC/chroma
comparison, directional chroma, and palette search together. Fast tightens
partition stopping and brings back transform split search on maps. Balanced and
Best retain their coupled partition, transform, and mode choices. Lossless
reuses the endpoints' mode shortlist, gradient screen and filter-intra changes.
The underlying legacy effort interface is still available.

## Invert once at compile time

For each of 99 steps, the compiler chooses a target between the cheapest and
most expensive total costs. Equal step changes multiply the target cost by
the same factor. The inverse maps that target to the two adjacent policies and
an activation fraction in increments of 1/256.

The WASM runtime looks up the result after classifying the frame. It does not
evaluate the fitted curves, exponentiate, or search for a cost target. The
block search selects one complete policy using a deterministic hash of block
coordinates and partition level. Both policies share frame syntax. If either
enables the transform-split search, the frame permits split signalling and each
block still follows its own search policy. A change that requires a different
frame header must be applied at the frame boundary and priced at that scope.

The lookup uses the existing colour analysis to distinguish flat, sparse,
palette, map, grayscale relief, and photo content. Lossless frames have their
own curve. Colour and auxiliary alpha frames resolve separately. A tile with
both frames can deviate from a single geometric curve for total time, especially
if alpha dominates.

## Portable work scales

The shipped fit uses two deterministic counts from the benchmark build:

| Axis | What it counts |
|---|---|
| Sample work | Sample visits in prediction, transforms, reconstruction, comparisons, and palette processing, plus transform and clustering operations. |
| Coding work | Coefficient visits in quantization and rate costing, palette-map visits, and entropy-symbol operations. |

Each axis is linear in its counters. Before fitting, divide each axis by
that tile's Ultra count for the same axis. Fit the two relative curves
separately, then combine them by a weighted arithmetic mean. For example,
at the shipped 1:1 ratio, doubling sample work and leaving coding work fixed
gives a combined cost of 1.5 times Ultra.

Change `portable_work_mix` in `tiny/src/speed_policy.hpp` to adjust the ratio.
A ratio of 2:2 has the same meaning as 1:1. Rebuild to invert the combined
curve, with no need to recollect counters or refit the two axes. The runtime
still contains only the resulting policy tables.

This scale measures algorithmic work. SIMD width, CPU instruction cost,
and Node or browser timing can change without changing the meaning of an axis.
The two weights express what the speed policy values. Memory traffic and
other uncaptured work can still affect timing. Native instruction estimates,
the WASM time model, and wall time remain comparison metrics.

Use a log multiplier for a stage that genuinely scales the work already
accumulated. A codec knob that multiplies a distortion weight does not
necessarily multiply total encoding cost. The shipped fit prices complete
setting changes through the two axes, then logarithmically spaces the final
99-step curve.

## Reproduce the fit

Use 256×256 RGBA files. The stage runner takes quarter-activation measurements
with the same block selector the encoder uses. The fitter pools normalized costs
geometrically within each axis, then fits monotone component curves before
C++ mixes and inverts them. Pass `--metric native` or `--metric wasm` to generate
a comparison curve using one of the CPU-weighted models.

```sh
cd tools/avif-encoder
CPP=1 STATS=1 sh tiny/build_wasm.sh /tmp/tiny-speed-stats.wasm
for quality in 65 85 100; do
  node bench/calibrate_speed_curve.mjs /tmp/tiny-speed-stats.wasm /path/to/train stages "$quality" > "/tmp/stages-$quality.jsonl"
done
python3 bench/fit_speed_curve.py /tmp/stages-65.jsonl /tmp/stages-85.jsonl /tmp/stages-100.jsonl > tiny/src/speed_costs.inc
CPP=1 STATS=1 sh tiny/build_wasm.sh /tmp/tiny-speed-stats.wasm
node bench/calibrate_speed_curve.mjs /tmp/tiny-speed-stats.wasm /path/to/holdout speed 75
CPP=1 sh tiny/build_wasm.sh /tmp/tiny-speed.wasm
node bench/test_speed_curve.mjs /tmp/tiny-speed.wasm
```

The reference fit used 21 tiles at quality 65, 85, and 100. Fifteen source tiles
came from Kartverket, OpenTopoMap, Swisstopo, Swiss aerial imagery, and Swiss
relief. The remaining six were synthetic flat, band, edge, and gradient cases.

## Validation

On 13 independent tiles at qualities 65, 85 and 100, 17 sampled settings per
tile were compared with the geometric curve between that tile's measured
endpoints. Both policies were evaluated on the same 1:1 portable work scale.

| Policy | Portable work error, median / p90 / maximum | Modeled WASM time error, median / p90 | Node wall-time error, median / p90 |
|---|---:|---:|---:|
| Previous WASM-time fit | 1.3% / 8.6% / 34.8% | 0.8% / 8.7% | 4.3% / 16.6% |
| Portable work fit | 1.9% / 10.9% / 32.7% | 1.4% / 12.6% | 5.1% / 16.4% |

No neighboring sampled settings on the portable curve reversed by more than
0.2% of the tile's slow-end portable work. The largest absolute error still
came from a palette tile. Wall times use the production build at quality 75,
with five interleaved runs per setting. They are observations on one runtime,
and they do not participate in the fit.

The original speed-curve migration matched 112 lossy preset encodes byte-for-byte
in each build and decoded all 224 sampled AVIFs with exact alpha and visible
lossless colour. The portable calibration keeps the same policy states and
changes only the intermediate activation fractions.
