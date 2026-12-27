# Frostmapper portal retention with incomplete coverage

The original storage sweep assumed that a valid summary had already been saved for every tile. This follow-up tests leaving gaps in that cache. It uses the same 625 tiles, 8 m routing resolution, original symmetric profile, lossless fine-tile byte weights, twelve verified routes, and incumbent costs at optimal, 5% above optimal and 10% above optimal. The four hut-scale routes are reported separately. The cache masks are synthetic and fixed before each run. The **clustered** mask grows from the center of the fixture. The **spread** mask retains a deterministic spread of tile IDs. Neither mask uses the routes or their solutions when choosing tiles.

## What survives eviction

For a full tile, keeping 64, 128 or 256 boundary states gives average encoded absolute summaries of 1.12, 2.84 or 7.21 KiB at 16 bits. At each coverage level, only previously retained tiles store portal costs or fine elevation minima and maxima. Missing records use a cheaper geometric model. Exact local searches in the endpoint tiles supply the original fine-point connections in all cases.

| States | Summary coverage | Total cache, clustered | Hut pruning, clustered | Hut pruning, spread | Clustered with +10% incumbent | Spread with +10% incumbent |
|--:|--:|--:|--:|--:|--:|--:|
| 64 | 25% | 0.17 MiB | 30.5% | 19.4% | 18.6% | 18.4% |
| 64 | 50% | 0.34 MiB | 44.6% | 19.9% | 20.6% | 18.9% |
| 64 | 75% | 0.51 MiB | 68.4% | 31.5% | 32.6% | 22.1% |
| 64 | 90% | 0.62 MiB | 74.6% | 66.5% | 38.0% | 33.0% |
| 64 | 100% | 0.68 MiB | 76.0% | 76.0% | 40.2% | 40.2% |
| 128 | 25% | 0.43 MiB | 43.1% | 19.4% | 18.7% | 18.4% |
| 128 | 50% | 0.87 MiB | 47.1% | 19.9% | 21.8% | 18.9% |
| 128 | 75% | 1.30 MiB | 78.8% | 35.8% | 34.2% | 23.0% |
| 128 | 90% | 1.56 MiB | 83.1% | 75.8% | 42.1% | 35.5% |
| 128 | 100% | 1.73 MiB | 86.2% | 86.2% | 45.7% | 45.7% |
| 256 | 25% | 1.10 MiB | 44.2% | 19.4% | 18.9% | 18.4% |
| 256 | 50% | 2.20 MiB | 49.2% | 19.9% | 22.7% | 18.9% |
| 256 | 75% | 3.31 MiB | 86.2% | 43.9% | 45.5% | 24.0% |
| 256 | 90% | 3.98 MiB | 91.4% | 83.6% | 51.1% | 43.0% |
| 256 | 100% | 4.40 MiB | 93.2% | 93.2% | 53.5% | 53.5% |

![Hut-route pruning versus retained cache coverage](coverage.png)

- **Preserve coverage before increasing precision.** Fully covering this footprint with 64-state records used 0.68 MiB and pruned 76.0% of hut-route fine bytes at an optimal incumbent. Covering only 50% with 256-state records used about 2.2 MiB and pruned 49.2% for clustered coverage and 19.9% for spread coverage. With no retained records the corresponding score was 19.0%.
- **The layout of missing tiles changes the bound.** The same number of 256-state records at 75% coverage pruned 86.2% of hut-route fine bytes in the clustered case and 43.9% in the spread case. Many fine routes can detour through optimistic gaps in the latter case. A fixed tile count or byte budget cannot predict pruning without information about the spatial coverage.
- **Extra residual tables gave limited returns.** At 50% spread coverage, storing excess in addition to absolute costs improved optimal-incumbent hut pruning by about 5.8 points, from about 19.9% to 25.7%, at 1.7–1.8× the payload. With the looser incumbent the gain was under 0.6 points. The CSV records eight such comparisons.

## Missing-tile lower bounds

Represent a retained tile with its original absolute interval costs rounded down. For a tile with missing summary data, the horizontal fallback joins every pair of boundary intervals with the minimum octile distance between the interval extents. It assumes zero excess above the geometric floor. A cheaper fallback connects every boundary interval to a zero-cost hub. The hub shortcut can only make the relaxed problem cheaper, and takes a linear number of arcs in the number of seam states. The horizontal fallback can use a quadratic number of arcs. The query can independently apply the through-tile geometric lower bound for either fallback.

For any fine route segment in a missing tile, the true horizontal distance is at least the octile distance between its actual endpoints. The minimum interval-to-interval distance is no greater than that endpoint distance. The hub replacement has cost zero. Every fine route therefore has a walk of no greater cost in either relaxed graph. If a fine route touches a tile, it crosses a shared boundary state unless the tile contains an endpoint. Consequently the minimum over boundary states of relaxed distance from the start plus relaxed distance to the goal is a lower bound on all fine routes through that tile. A strict comparison with a feasible incumbent preserves every tile that could improve the incumbent. The experiment uses downward rounding, protects endpoint tiles from portal-only pruning, and checks every certificate against the original fine-path witness. This guarantee within the fixture does not establish an admissible bound outside its boundary.

## Measured speed

A matched single-worker comparison ran six absolute and excess configurations at 16, 32 and 64 states, on all twelve routes per configuration. One trial ran individual processes first and the second trial ran the batch first. Reusing exact endpoint attachments reduced mean wall time from **26.56 s** to **23.09 s**, a **13.1%** reduction. Every per-route output was identical in both trials. The full reuse sweep re-ran 48 configurations in 182.2 s with three workers while a separate coverage sweep was also running. It reproduced every original certificate and encoded size. The six-configuration A/B is the matched timing comparison.

The single-worker fallback comparison below uses the same retained summaries, tile mask and incumbent for both implementations. Time is the sum of all twelve screening passes within one run. Peak process RSS includes preparation and screening.

| Case | Horizontal time | Hub time | Horizontal RSS | Hub RSS | Hut % horizontal | Hut % hub |
|:--|--:|--:|--:|--:|--:|--:|
| 128 states, 50% clustered | 2.66 s | 0.54 s | 211 MiB | 134 MiB | 47.11% | 47.03% |
| 256 states, 50% spread | 11.21 s | 1.67 s | 685 MiB | 317 MiB | 19.89% | 19.89% |
| 256 states, 90% spread | 4.99 s | 2.45 s | 601 MiB | 528 MiB | 83.64% | 82.81% |

The hub is a useful first-pass fallback for missing summaries. It retains almost all the measured pruning in these cases and substantially cuts the materialized graph cost. The horizontal fallback can still tighten the bound where a first pass leaves too many candidates. Even the hub runs materialize the retained portion of the graph, so these RSS numbers do not establish a phone memory target.

All 50 coverage comparison configurations and six matched fallback runs checked all twelve witnesses. There was no pruned witness tile. The stage timing does not include fine route search, network transfer, or finding the supplied incumbent.

## Reproduction

The run manifests specify one configuration per line. The columns are name, boundary states, bytes per cost, model, patches per tile side, and optional coverage percentage, coverage layout and missing-tile fallback. Models are `abs` and `both`. Layouts are `spread` and `cluster`. Fallbacks are `horizontal` and `hub`. The default preserves the original fully retained benchmark. The attachment batch runs the original local endpoint searches once and gives each configuration its own process and memory accounting. Shared setup time is in the batch header.

The companion archive includes the source, manifests, raw logs, exact witness and independent references, analyzed data, and the original halving tables. It uses these existing fixture inputs.

- `tafjordfjella-8m.npy`, the 6,251 × 6,251 Float32 elevation raster.
- `scratch/routing-pareto/b256.fmrc`, the original-profile sparse exact shortcuts.
- `scratch/streamed-routing/p512-32-12-spatial.pack`, the lossless fine payloads used for per-tile byte counts.
- `reference.txt` from this archive for the original reference costs and exact witness tiles.

Compile the harness and run a batch with a worker count chosen for the RAM limit. A full binary64 run can use over 4 GiB by itself.

```sh
g++ -O3 -march=native -fopenmp -std=c++17 \
  source/routing-portal-retention.cpp -lzstd -o fm-retention
OMP_NUM_THREADS=1 FROSTMAPPER_CACHE_MIB=48 ./fm-retention batch \
  tafjordfjella-8m.npy 6251 256 scratch/routing-pareto/b256.fmrc \
  reference.txt scratch/streamed-routing/p512-32-12-spatial.pack \
  2 manifests/coverage.txt rerun/coverage
python source/report-portal-coverage.py rerun/coverage.csv rerun/coverage \
  --plot rerun/coverage.png --frontier rerun/coverage-frontiers.csv
```

These are native screening measurements. They measure the fraction of known fixture terrain that could safely be skipped with a specified incumbent. Mobile network transfers, building summaries from raw terrain on the phone, and partial-cache correctness beyond the fixture boundary remain separate from the measured results. The experiment does not change the app's route solver.
