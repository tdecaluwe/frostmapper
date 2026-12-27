# Portal interval spacing on the 8 m routing grid

The benchmark uses the 50 × 50 km Tafjordfjella raster with 6,251 × 6,251 samples and 256-cell square tiles. It uses the study’s original symmetric cost profile and the same twelve endpoint pairs. A 64 m interval groups up to eight consecutive 8 m samples. Corner samples retain their own portals, and intervals inherited by neighboring tiles match at their shared edge. An adaptive run starts at the same 64 m maximum and splits intervals whose elevations span more than 16 m.

The interval archive stores a group ID and elevation per boundary sample, adjacency offsets, and a conservatively quantized minimum cost and minimum excess cost per interval arc. The excess is measured against the octile distance plus elevation change of the actual endpoints. To isolate the storage tradeoff, the new query reads the interval archive and the elevation raster. It has no dependency on the exact shortcut archive at query time. The benchmark builds the interval archives by aggregating the existing exact shortcut archive, so the conversion times exclude the original shortcut computation.

## How exact routing works

The interval graph relaxes the fine grid by allowing a route to change its crossing position within an interval for free. Every exact boundary-to-boundary path still projects onto the relaxed graph. Reverse shortest paths on this graph bound the remaining excess above the endpoint distance and elevation floor. An interior fine-grid node can use the minimum residual of any interval on its tile boundary, since a path to a goal in another tile must reach that boundary. The prototype also computes a bound per 32 × 32 search page by adding the minimum distance and elevation cost from the page to each possible exit interval to that interval’s bound to the goal. It takes the larger of the two estimates. Within a goal tile, interior nodes use the geometric and elevation floor.

The ordinary A* run searches the original 8-connected graph, permits reopening a label if a cheaper path arrives, and verifies the returned path by recomputing its original edge costs. Admissibility implies the first goal removed from the queue is optimal in exact arithmetic. The benchmark uses downward rounding and numerical slack for the lower bounds, and verifies all costs to a relative tolerance of (10^{-10}) against the independent fine-grid reference.

An experimental bounded mode first finds a valid route using weighted A*. It then searches in increasing fine-grid cost, discarding prefixes whose cost plus the admissible estimate exceeds the verified route’s cost. The first pass only supplies the upper bound. This keeps the exact pass from reopening vertices even when the lower-bound estimates are inconsistent across neighboring fine-grid nodes.

## Reproduce

Run the builds from the Frostmapper checkout with the study raster and the prebuilt 256-cell exact shortcut archive available.

```sh
g++ -O3 -march=native -fopenmp -std=c++17 experiments/routing-interval-search.cpp -lzstd -o /tmp/fm-interval-search
g++ -O3 -march=native -fopenmp -std=c++17 experiments/routing-interval-grid.cpp -lzstd -o /tmp/fm-interval-grid

export OMP_NUM_THREADS=1 FROSTMAPPER_CACHE_MIB=48
/tmp/fm-interval-search tafjordfjella-8m.npy 6251 256 b256.fmrc intervals64.dat build 8 inf
/tmp/fm-interval-grid tafjordfjella-8m.npy 6251 256 intervals64.dat
/tmp/fm-interval-grid tafjordfjella-8m.npy 6251 256 intervals64.dat 4 3 bounded
```

Use 2, 4, 8, or 16 samples for the 16, 32, 64, and 128 m spacings. Use `8 16` for the adaptive version. The route logs count fine-grid label expansions for the new prototype and overlay plus local expansions for the point-index baseline.

## Results on hut-scale routes

The four routes in the matched subset have 9.2–12.3 km straight-line distances. The reconstructed point-router tracks measure 14.7, 17.7, 26.3, and 44.6 km at the nominal raster spacing. Every completed configuration matched the fine-grid reference on all four routes. Times are aggregate CPU seconds for the query process, including archive loading and route verification. Each query uses one worker. Peak RSS includes terrain pages, index data, and search labels. Index size excludes the common elevation raster.

| Query method | Index (MiB) | Interval conversion (wall s) | Four routes (CPU s) | Peak RSS (MiB) | Expansions (M) |
|---|---:|---:|---:|---:|---:|
| Fine-grid bidirectional, no index | 0 | — | 6.56 | 291 | 10.59 |
| Exact point shortcuts + 12 landmarks, 48 MiB cache | 138.96 | — | 2.29 | 71 | 1.15 |
| 16 m intervals | 255.25 | 17.69 | 14.12 | 1,077 | 10.53 |
| 32 m intervals | 84.26 | 10.00 | 9.26 | 467 | 16.06 |
| 64 m intervals | 26.53 | 6.65 | 19.15 | 283 | 25.28 |
| 128 m intervals | 8.81 | 4.41 | 20.16 | 253 | 27.54 |
| Adaptive 64 m intervals, 16 m elevation span | 36.27 | 6.90 | 16.49 | 362 | 22.13 |
| 64 m intervals, 500,000-arc heuristic budget | 26.53 | 6.65 | 13.31 | 357 | 15.51 |
| 64 m intervals with bounded fine-grid search | 26.53 | 6.65 | 9.50 | 320 | 12.41 |
| 64 m intervals, both query changes | 26.53 | 6.65 | 29.91 | 357 | 17.57 |

The heuristic budget caps the reverse interval search. When it stops, the smallest unsettled Dijkstra key provides an admissible residual estimate for all unsettled intervals. The exact grid can still route anywhere. On these routes, the cap reduced the lower-bound phase to roughly 55–71 ms per route. The weaker estimates increased work in the combined bounded variant. The recorded graph counts for 16, 32, 64, and 128 m were 39.77M, 12.71M, 3.75M, and 1.07M undirected interval-pair records, respectively. The adaptive layout used 7.31M. The archive stores both adjacency directions.

The storage reduction only appeared once intervals were wide enough. At 16 m, the interval archive was larger than the point index. The latter uses a sparse shortcut graph and compact encoding. Counting pairs in a dense perimeter matrix overstates the storage of the existing point index. At 64 and 128 m the relaxed intervals offered inexpensive crossings that used different samples on arrival and departure. Resolving those transitions took more fine-grid work than the point overlay needed. Elevation-based splitting reduced expansions around 13% compared with uniform 64 m intervals. It added roughly 10 MiB of disk and 79 MiB of peak RSS and did not overcome the gap to the point overlay.

The longer-route screen started in the original order, with six routes of 33.5–51.3 km straight-line distance. I stopped the interval-only full sweeps after the first three completed routes at 128 m and five completed routes for each other spacing. All returned costs matched the reference. The 64 m interval-only A* run expanded 53.11M labels on pair 3, a 47.0 km route. The bounded variant reduced that to 21.90M combined expansions across both passes. It still needed 67 CPU seconds for that single route. These partial runs are excluded from full-batch timing comparisons.

The preprocessing numbers are incremental conversions from a 100.60 MiB exact shortcut archive. In the earlier study, building that base archive took 1,574 CPU seconds and building the 12-landmark file took another 83.6 CPU seconds. This prototype does not test a direct GPU interval builder.

## Intervals alongside the exact point index

A separate test kept the exact point index and its 12 landmarks, then used the larger of the point and interval lower bounds. All three configurations below completed the full twelve-route suite with the 48 MiB cache and matched the independent reference. The table uses sequential runs after the parallel stress jobs stopped.

| Query method | Index (MiB) | Twelve routes (CPU s) | Peak RSS (MiB) |
|---|---:|---:|---:|
| Exact point shortcuts + landmarks | 138.96 | 14.79 | 74.93 |
| Exact point shortcuts + landmarks + 64 m intervals | 165.49 | 14.43 | 165.91 |
| Exact point shortcuts + landmarks + 128 m intervals | 147.77 | 14.08 | 104.24 |

The 128 m hybrid cut CPU time by about 5% in this repeat and used 29.3 MiB more peak RAM. The heuristic trimmed only about 11,000 expansions out of 4.87 million. Time savings of this size need repeated, interleaved runs before attributing them to the coarse index. The experiments support using intervals where small index downloads matter, while keeping the point index for latency-sensitive queries on this workload.

## Where coarser terrain can help

| Resolution choice | What changes | Role in exact routing |
|--------------------|--------------|-----------------------|
| Coarser DEM or routing grid | Fewer terrain samples and possible crossings | Propose a corridor. Rescore a real 8 m route before using its cost as an upper bound. |
| Wider portal intervals | More 8 m crossings share an abstract boundary state | Lower-bound transfers between intervals, using the fine-grid costs to account for possible crossings. |
| Larger exact shortcut tiles | Each shortcut covers more ground | Preserve every original boundary crossing and the fine cost of the routes represented. |

A coarse DEM can rapidly suggest which valley or pass to try. Resampling can also obscure a narrow crossing or soften a steep wall, so the cost of a coarse-grid path alone cannot certify a cutoff. The corridor serves as a starting point for finding an 8 m witness. Its verified fine-grid cost supplies an upper bound. If finding that witness fails, the exact search still covers the full area.

A separate coarse layer can rule out expensive alternatives using conservative summaries derived from the fine graph. Every fine path must project into the coarse graph, including diagonal crossings, shared corners, endpoint attachments, and any permitted route around the proposed corridor. Store lower bounds for paths through each region or crossing its boundary. A separator indicates a costly wall where **every** eligible fine crossing has a high lower bound. Passes and valley openings stay available even if the average grade of a coarse cell is high.

A lower bound for an unresolved alternative must include the approach from the start and onward travel to the goal. That alternative can be skipped when its lower bound reaches or exceeds the verified route cost, allowing for numerical tolerance. The certificate is global when the least remaining lower bound reaches the verified route cost. If the bound is too loose, split the relevant intervals or cells, or search the original samples there. Keep the region boundaries soft so a detour can still win. This is a proposed coarse-to-fine benchmark, separate from the measured portal spacing experiment.
