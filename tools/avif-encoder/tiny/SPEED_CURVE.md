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

## Which cost scale to use

Native instruction estimates are deterministic and useful for attribution.
The existing WASM work-counter model gives different weights to the same
operations and is the better fit for this browser-facing control. Direct
timing is a useful cross-check, but it fluctuates with JIT state and scheduling.
The estimates leave out some work, including overhead that has no counter.

Fit marginal stage curves in a common work unit. Using normalized WASM time
preserves the shape while avoiding an arbitrary reference in milliseconds.
Log multipliers are useful when a stage scales the work already accumulated.
An extra independent search of known cost belongs in an additive curve.
A multiplicative control such as an RD weight is not itself a measurement of
work. The shipped curves measure the work of the whole setting change and use
logarithmic spacing only for the final public control.

## Reproduce the fit

Use 256×256 RGBA files. The stage runner takes quarter-activation measurements
with the same block selector the encoder uses. The fitter pools normalized costs
geometrically, then fits a monotone curve before compiling the inverse.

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

On 13 independent tiles at qualities 65, 85 and 100, the 17 sampled settings
per tile followed the geometric curve between that tile's measured endpoints
with median absolute modeled WASM cost error **0.8%** and p90 **8.7%**.
The worst sample missed by **39.9%** on a palette tile. No neighboring sampled
settings reversed by more than 0.2% of the tile's slow-end cost. The
smaller reversals and the palette and sparse outliers matter for any claim
about a particular tile. A separate all-99-step sweep on one tile per content
class found one reversal above that threshold, a 0.85% increase on the
sparse tile.

The same tiles at quality 75, timed in Node with five interleaved runs per
setting using the production build, had median absolute wall-time error
**4.3%** and p90 **16.6%**. The cohort's geometric mean was within **4.4%**
of its endpoint curve. On the ten raster tiles, Ultra used about 23% of
Best's time in the geometric mean and had a median 4.4% larger output and
0.22 dB lower RGB PSNR at the same quantizer.

An offline check on the measured quality-75 transitions compared three
inversions against modeled WASM cost. Native instruction curves gave
**6.4% median** error. The sampled WASM curves gave **3.6%**, and fitting a
single log multiplier per transition gave **3.7%**. Samples retain nonlinear
transition behavior for little runtime cost because the samples themselves
are compiled out.

The migration matched 112 lossy preset encodes byte-for-byte in each of
the C and C++ builds. All 224 sampled AVIFs decoded, with alpha and visible
lossless colour exact. This test exposed an existing lossless CfL ordering
bug: the encoder now makes the current block's exact luma available before
it predicts chroma.
