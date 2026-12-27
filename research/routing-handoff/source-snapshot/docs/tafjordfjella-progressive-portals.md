# Progressive portal summaries on Tafjordfjella

The strongest measured arrangement for the hut-scale routes was **a 68-state, 16-bit base with an independently readable 260-state refinement on promising tiles**. Under the 25% refinement cap, it read 3.26 KiB of summary payload per tile of the full footprint on average and certified 91.6% of fine-terrain bytes at an optimal incumbent. The uniform 260-state table reached 92.3% at 7.36 KiB per tile. With an incumbent 10% above optimal, the same comparison was 49.4% versus 53.6%. These figures concern summary reads in screening. The underlying terrain files were local benchmark data.

## Fixture and layouts

The experiment used the existing 50 × 50 km Tafjordfjella terrain fixture at 8 m routing spacing. It contains 625 regular routing tiles, with partial tiles at the outer edge, and approximately 72.47 MiB of compressed fine elevation with halos. The routes, cost profile, exact shortcut source, endpoint connections, and verified route witnesses match the earlier screening experiments. Four of the twelve routes are hut-scale. Each route was screened at the known optimum, 5% above it and 10% above it. Tile-weighted and byte-weighted results are in the raw output.

Corners are singleton states. Each side's remaining samples are grouped into 8, 16, 32 or 64 intervals, giving 36, 68, 132 or 260 total states on a full tile. Choosing boundaries at integer dyadic fractions makes every higher-resolution interval a subset of one in the previous layer. Partial edges saturate at individual samples. The prototype checked the parent of every fine boundary state. To keep the sweep practical, it used the sparse exact shortcut fixture and obtained parent pair minima from the finer pair minima. Summary costs use the original symmetric scoring profile.

Each 16-bit weight is the high word of a positive binary64 cost. The 24- and 32-bit variants add eight bits at a time. This retains the exponent and rounds down. A spatial delta represents the child 16-bit **code** minus the parent code, with a zero predictor for child pairs inside a single parent interval. The experiment checked that decoding each increment recovered the child code. Missing edges use an infinity code. Encoded sizes use the smaller of a raw record and Zstandard level 3, plus a five-byte allowance per record and eight bytes of height range per tile. A browser record store or HTTP transport may add more overhead.

## Measured pruning

The adaptive policies begin from the 68-state, 16-bit table. They select from tiles that survive the cutoff at 10% above optimum. Corridor-first selection prioritizes the lowest current through-tile bound. Near-threshold selection prioritizes the largest bound still below the cutoff. The displayed budget is a cap on the percentage of tile records read **per refinement pass**. The payload columns divide mean per-route summary bytes by all 625 tiles in the footprint. The complete results include the 5% incumbent and all 12 routes.

| Policy | Hut KiB per tile | All-route KiB per tile | Hut optimal | Hut +10% | All optimal |
|:--|--:|--:|--:|--:|--:|
| 36 states, 16 bits | 0.53 | 0.53 | 61.0% | 34.7% | 26.6% |
| 68 states, 16 bits | 1.22 | 1.22 | 75.7% | 40.7% | 35.5% |
| 68 states, 24 bits | 2.53 | 2.53 | 77.6% | 41.1% | 38.1% |
| 132 states, 16 bits | 2.99 | 2.99 | 85.5% | 50.0% | 44.2% |
| 132 states, 24 bits | 7.02 | 7.02 | 86.7% | 50.5% | 58.1% |
| One spatial delta pass, 25% cap | 1.94 | 1.97 | 85.2% | 45.1% | 43.7% |
| Two spatial delta passes, 25% cap per pass | 3.83 | 4.00 | 91.6% | 49.4% | 47.1% |
| Direct to 260, corridor first, 10% cap | 2.14 | 2.10 | 87.1% | 45.0% | 43.0% |
| Direct to 260, corridor first, 25% cap | 3.26 | 3.30 | 91.6% | 49.4% | 47.1% |
| Direct to 260, corridor first, 50% cap | 4.84 | 5.09 | 92.3% | 49.8% | 47.6% |
| Direct to 260, near threshold, 25% cap | 2.82 | 2.82 | 79.2% | 44.6% | 37.2% |
| 260 states, 16 bits | 7.36 | 7.36 | 92.3% | 53.6% | 47.8% |
| 260 states, 24 bits | 19.92 | 19.92 | 93.7% | 54.6% | 66.6% |
| 260 states, 32 bits | 33.62 | 33.62 | 93.7% | 54.6% | 68.4% |

![Summary payload and certified pruning for uniform and adaptive policies](frontier.png)

- More crossings were better for the hut routes. At 68 states, 24-bit costs added 1.9 percentage points with an optimal incumbent. Raising the spatial resolution to 132 states at 16 bits added 9.8 points. On the full workload, precision still helped on stress routes. At 132 states, 24 bits added 13.9 points at the optimal incumbent and 0.5 points with the 10% looser incumbent.
- Corridor-first selection performed better than selecting tiles just below the cutoff. At a 25% cap, it certified 91.6% of hut-route bytes with the optimal incumbent versus 79.2% for near-threshold selection. The gap was smaller with a 10% looser incumbent, at 49.4% versus 44.6%. At a 100% cap both policies select the same tiles and have identical pruning.
- A direct jump saved a layer. The direct and two-pass variants at a 25% cap returned identical byte counts at all three thresholds across all twelve routes. The direct variant read 3.26 KiB per footprint tile on the hut routes, against 3.83 KiB over the two passes. With a looser incumbent, the uniform 132-state table still slightly beat the 25%-cap jump in hut pruning while using slightly fewer bytes, at 50.0% for 2.99 KiB.
- Delta encoding gave little compression benefit. Across the area it reduced the 132-state record by 2.3% relative to a standalone record, and increased the 260-state record by 4.7%. Retaining the complete 68→132→260 chain cost about 60.7% more than the standalone 260-state table. Keeping a broadly available base and independent refinements means the expensive record can be fetched, replaced, or evicted separately.

The earlier standalone, non-nested 64-, 128-, and 256-state tables pruned 76.0%, 86.2%, and 93.2% of hut-route fine bytes at the optimal incumbent, using 1.12, 2.84 and 7.21 KiB per tile respectively. The measured cost of switching to nested intervals at similar densities was small on these routes.

## Single-worker comparison and reuse across a session

The 25% policies were rerun serially on one worker. The direct, corridor-first policy took **3.26 s** to screen the twelve routes, against **4.78 s** for two passes and **4.21 s** for two passes that dropped already-certified tile arcs. The three had identical pruning by route and threshold. The near-threshold variant took **2.95 s**, with weaker pruning. The single-worker screening times include the adaptive graph builds and a base search per route. They exclude the common layer preprocessing and graph setup. Building and measuring all the layer payloads from the prepared shortcut index took approximately 4.5–4.7 s in the earlier concurrent runs.

A separate union of the requested records over the twelve matched routes shows what a cache would need to keep for this whole session. The direct policy requested 449 distinct 260-state records. The base plus those records used **4.14 MiB**. The two-pass policy requested the same 449 finest records and also needed 449 middle records, for **5.53 MiB** with the base. The uniform 260-state records for the whole region used **4.49 MiB**. Thus the measured per-route read savings were larger than the retained-capacity savings for this diverse twelve-route session. Results will vary with how much successive routes overlap.

## Exactness

The benchmark projects every fine shortcut into its boundary intervals. Moving to a parent interval contracts more crossings, and each parent pair uses a minimum over its represented edges. Rounding down makes the relaxed graph cheaper. At mixed seams, the graph joins incident tiles at the common coarser intervals, so every real fine crossing is still represented, including singleton corners. A route through a tile therefore has relaxed start and goal legs through some state on its boundary whose combined cost is no greater than the true route cost. The minimum over those states is a lower bound for screening that tile. An independent geometry and elevation-range bound can raise it. Tile certificates use strict comparison against a valid upper cost with a numerical margin. Endpoint tiles use the independent geometry bound.

The optional certified-exclusion run also omits arcs from tiles already proven above the 10%-looser test threshold. Its claim applies to routes at or below that threshold. Any fine route within the threshold could not have crossed one of those omitted tiles. Thus none of the three tested thresholds can lose a feasible fine route under that omission.

All 480 route-policy rows from the five primary sweeps passed the witness check. Both precision and spatial refinement were checked for monotonic pruning, and the mixed-layer code checked that each per-tile lower bound stayed at least as strong as the earlier one up to the numerical tolerance. This tests certificates on the original graph and does not approximate the final fine route.

## Reproduction

The companion archive includes the C++ and Python programs, exact witness data, fine-grid reference results, raw outputs, and the previous non-nested results. Supply the existing analysis fixtures at the paths in the example below.

```sh
g++ -O3 -march=native -fopenmp -std=c++17 \
  source/routing-progressive-portals.cpp -lzstd -o fm-progressive
mkdir -p rerun
for mode in uniform adaptive adaptive-pruned adaptive-jump adaptive-near; do
  OMP_NUM_THREADS=1 FROSTMAPPER_CACHE_MIB=48 ./fm-progressive \
    tafjordfjella-8m.npy 6251 256 scratch/routing-pareto/b256.fmrc \
    reference.txt scratch/streamed-routing/p512-32-12-spatial.pack "$mode" \
    > "rerun/$mode.csv" 2> "rerun/$mode.log"
done
python source/report-progressive-portals.py rerun rerun-summary.csv \
  --tiles 625 --fine-bytes 75990122 --plot rerun-frontier.png
```

This is a screening prototype built over pre-existing exact shortcut data. The byte figures do not include the cost of generating that source from raw terrain and do not measure actual browser fetches. Timings cover native bound search and, for adaptive passes, rebuilding the materialized mixed graph. For uniform passes the shared graph build is reported separately in the logs. The prototype's peak RSS includes the materialized graph and all summary layers loaded in memory. A phone implementation needs a different working-set strategy.
