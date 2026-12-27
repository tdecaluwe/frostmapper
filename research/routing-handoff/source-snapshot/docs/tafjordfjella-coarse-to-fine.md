# Coarse-to-fine routing on the 8 m graph

This follow-up measures whether coarser terrain can accelerate exact route planning across the same 50 × 50 km Tafjordfjella raster. Every prototype uses the original 8 m eight-neighbor graph for its certified result. The coarse levels are factors of 4, 8, and 16 in nominal grid spacing (32, 64, and 128 m). The cost profile is the original symmetric Tafjordfjella benchmark profile.

## What was implemented

| Prototype | Coarse operation | Exact operation |
|---|---|---|
| Corridor | Average fine elevations within a coarse cell, solve the proxy graph, and try an 8 m route with a two-cell halo around the proxy path. | Use the rescored fine route as an upper bound in bidirectional search. The halo only constrains the first candidate. |
| Fixed boundary bounds | Store the cheapest exact cost of crossing between each pair of neighboring coarse cells. Also store the minimum excess over the fine edge's distance and weighted elevation-change floor. | Use the larger of the absolute and residual estimates to prune fine labels and regions. |
| Adaptive boundary bounds | Start at eight times the base coarse spacing. Split a region when its lower bound remains competitive and its elevation spans more than 24 m. | Aggregate the same crossing records into the mixed region layout, then certify on the fine grid. |
| Fixed or adaptive with corridor | Find a valid upper bound from the coarse DEM and use the conservative boundary data for lower bounds. | Prune where bounds allow and certify globally. |
| Guided A* | Use the coarse boundary estimates in the ordering of the exact fine-grid search. Variants combine the same estimates with a corridor seed or adaptive regions. | Verify the fine path and certify it using admissible priorities. |
| Faster proposal and selective refinement | Use A* with lazily evaluated penalties on the coarse DEM, and optionally limit adaptive refinement to the 128 root regions with the smallest through-region lower bounds. | These budgets govern the proposal and heuristic work. Fine search can still reach any 8 m sample. |

The guide archive stores mean elevations. The boundary archive stores minimum, maximum and mean elevation per coarse cell and four undirected boundary records per cell. Each record has a downward-quantized binary64 minimum absolute cost and minimum residual cost. The cell geometry is implicit in the archive dimensions and spacing. Boundary records include both diagonal directions and corner crossings. Archives use Zstandard compression and carry the routing metric in their header.

## Why the certificate holds

A fine path projects to consecutive visited regions. Crossing a boundary pays at least its stored minimum. Movement within a region is relaxed to zero in the absolute quotient graph. In the residual quotient graph, a crossing pays only a lower bound on the cost in excess of fine edge distance and weighted elevation change. Adding the octile distance and weighted net elevation change between the actual endpoints gives a lower bound on the original path cost. Taking the maximum of the absolute and residual lower bounds remains admissible. A path through a candidate region also has to pay at least the corresponding quotient distances to reach and leave that region.

Refinement changes the partition while preserving every fine edge. Selective refinement can leave loose bounds but cannot exclude a competing route. The coarse DEM scores a proxy graph and only helps find an initial fine-grid witness. The guide certificate is based on the cost of that witness after rescoring its original edges. The exact pass keeps any prefix that could improve that witness, including prefixes far outside the proposal. The benchmark checks every returned cost against the independent fine-grid reference to relative tolerance of one part in ten billion.

## Workloads

- The matched hut subset has four routes at 9.2–12.3 km straight-line separation. Verified tracks span 14.7–44.6 km, with two tracks over 25 km.
- A second subset covers the two routes at about 20–21 km straight-line separation.
- The full original suite includes six longer stress cases at about 33.5–51.3 km straight-line separation. Timed-out batches retain their verified route rows. Full-batch comparisons use completed runs.
- Two small adversarial rasters test narrow passes. The hidden-pass fixture places a low false saddle near the straight line and opens the actual fine crossing far from it. The coarse corridor can choose the wrong saddle, and certification must recover the fine-grid detour.

The point router uses the 256-cell exact shortcut archive, 12 landmarks and a 48 MiB decoded-tile cache. The other baselines are raster-only bidirectional, a matched fine-search control running the new certifier with no coarse guidance, the old 128 m interval-only router, the 128 m hybrid point-plus-interval router, and the earlier adaptive triangle residual guide. The original four-axis study has separate build costs for the point and interval archives.

## Measured results

### Offline data and preprocessing

| Coarse spacing | DEM guide (MiB) | Guide build (wall s) | Boundary data (MiB) | Boundary build (wall s) |
|---:|---:|---:|---:|---:|
| 32 m | 7.70 | 0.59 | 85.80 | 5.40 |
| 64 m | 1.95 | 0.20 | 21.61 | 3.00 |
| 128 m | 0.49 | 0.09 | 5.45 | 1.42 |

The 128 m boundary build used 3.60 CPU seconds and reached 161 MiB peak RSS, including mapped elevation pages. Building both 128 m layers took about 1.50 elapsed seconds for separately timed stages, starting from the sampled raster. The combined index contains 5.94 MiB. A previous full build of the exact shortcut archive plus 12 landmarks used about 1,658 CPU seconds. Those preparation times describe different products, with very different query performance.

### Four hut-scale routes

The point and raster baselines were rerun. The following uses the sequential shortlist and the earlier completed screening batch for the two indicated rows. Fine expansions exclude the candidate pass. Point totals also include local shortcut attachment and reconstruction.

| Method | Index (MiB) | Batch CPU (s) | Peak RSS (MiB) | Fine or overlay expansions (M) |
|---|---:|---:|---:|---:|
| Exact point with landmarks | 138.96 | 5.57 | 71 | 1.15 |
| Raster bidirectional | 0.00 | 17.87 | 290 | 10.59 |
| Fine-grid control | 0.00 | 39.12 | 290 | 10.59 |
| Old 128 m intervals (screen) | 8.81 | 19.74 | 253 | 27.54 |
| 128 m DEM corridor with coarse A* | 0.49 | 9.06 | 295 | 10.05 |
| 128 m fixed boundary bounds | 5.45 | 9.27 | 318 | 10.59 |
| 128 m adaptive bounds, 128-root budget | 5.45 | 9.32 | 300 | 10.59 |
| 128 m corridor and budgeted adaptive bounds | 5.94 | 10.71 | 305 | 10.05 |
| 128 m adaptive bounds, uncapped (screen) | 5.45 | 8.84 | 318 | 10.59 |

The original spacing sweep completed every corridor, fixed-bound, and adaptive configuration in the four-route subset. The 32 m and 64 m fixed indexes consumed more query work to compute bounds. Changing from 128 m to 32 m removed just 125 bidirectional expansions across all four routes in the screening comparison. The standalone fine A* variants and the old triangle method each finished two of the four hut routes before their 85-second screen cutoff. Those rows are incomplete and excluded from batch speed comparisons.

Limited adaptive refinement reduced the bound setup on the four hut routes to roughly 19–24 ms each in the combined configuration, compared with 305–388 ms in the uncapped screening configuration. It used roughly 8,600–9,300 regions instead of about 141,000. Total fine expansions stayed near 10.05 million. The coarse DEM proposals arrived in 0.10–0.21 s on this subset. Two of the four costs were at the reference value and one was about 0.004% above it. The fourth proposal cost roughly 2.26 million times the verified optimum. That route had a 9.2 km straight-line distance and a 44.6 km exact track.

Sequential rerun CPU medians and ranges over four routes: Point 4.38 s (1.81–5.57 s, 3 complete runs); Raster bidirectional 15.54 s (7.39–17.87 s, 3 complete runs); 128 m corridor A* 13.48 s (9.06–14.79 s, 3 complete runs); Combined 128 m 11.19 s (10.71–19.23 s, 3 complete runs). CPU times varied more than the search counts.

### Medium routes, stress cases, and the hidden pass

The two medium cases include 20.3 km and 21.2 km straight-line separations. Raster bidirectional search expanded 17.63 million states. Fixed and budgeted adaptive boundary estimates visited the same count. The combined method visited 17.59 million and ran an additional candidate pass. The point index visited 0.87 million. Timings for those runs varied substantially across the machine workload, so the result does not establish a fixed-bound speedup.

- Point index on the full suite, 44.17 batch CPU seconds.
- Old 128 m hybrid on the full suite, 38.48 batch CPU seconds.
- Raster bidirectional on the full suite, 89.75 batch CPU seconds.
- Final combined coarse-to-fine on the full suite, 4 of 12 verified routes before the batch stopped.

The first full stress route goes through extremely expensive sampled terrain. With costs on the order of 10²⁸³, much smaller totals become indistinguishable in binary64. Some equally scored fine-search witnesses can meander for thousands of nominal kilometres. The stress checks certify the benchmark cost under its tolerance. The track-length figures for the four hut routes come from their verified point-router witnesses.

The synthetic hidden-pass route gave the corridor an initial fine cost of about 3.13 × 10⁹⁶ at the false saddle. Global certification found the remote opening and recovered the independent reference cost of 2,486.88, with a 2.49 km track. Adaptive guided A* visited 26,453 nodes versus 60,617 for raster bidirectional on this fixture. The real-terrain A* screening results did not reproduce this improvement.

### Decision

Keep the exact point router for repeated planning where its index is available. A coarse DEM can quickly supply a provisional route and the new coarse indexes are cheap to build. The provisional cost varied widely on the benchmark. Boundary-crossing minima alone usually leave too much freedom to switch crossing positions. Limiting adaptive refinement cuts the cost of looking for exclusions but did not materially reduce the exact search here. The measured results support trying stronger within-region transfer bounds or using the coarse pass for early guidance, with exact certification still required.

## Reproduction

Compile the prototype with a C++17 compiler and Zstandard. The full experiment reads a float32 NumPy raster and uses four preprocessing workers and one query worker.

```sh
g++ -std=c++17 -O3 -march=native -fopenmp experiments/routing-coarse-to-fine.cpp -lzstd -o /tmp/fm-coarse-to-fine-final
OMP_NUM_THREADS=4 /tmp/fm-coarse-to-fine-final tafjordfjella-8m.npy 6251 16 guide-16.bin build-guide
OMP_NUM_THREADS=4 /tmp/fm-coarse-to-fine-final tafjordfjella-8m.npy 6251 16 cuts-16.bin build-cuts
OMP_NUM_THREADS=1 /tmp/fm-coarse-to-fine-final tafjordfjella-8m.npy 6251 16 cuts-16.bin combined-fast guide-16.bin 10 6 16
```

The final three arguments select one past the last pair, the first pair, and the separate guide stride in fine-sample units. The archive paths can be `-` when a mode does not use them. The guide contains only elevations and can be reused under a different route preference. The absolute and excess crossing bounds are specific to the benchmark's scoring profile. Both archives are eagerly loaded by this prototype. The supplementary archive includes the synthetic rasters, raw process logs, timing logs, per-route and aggregated CSVs, the native source, and the benchmark launcher. The large Tafjordfjella raster and earlier indexes remain separate.

Timing used the same shared machine, with parallel screening followed by a sequential shortlist. Some screening or stress jobs overlapped the shortlist, and CPU times varied even at identical visit counts. Reported first-route time starts after file load and ends at the first fine witness discovered or rescored. For the coarse search, that is the end of the corridor pass when it succeeds. Total CPU time includes loading, query-time coarse processing, routing, and verification. Exit status 124 identifies the imposed benchmark timeout in seconds. Status 143 identifies a stopped screening run. Those limits only applied to the harness. The algorithms retained the complete fine routing graph.
