# Quantized lower bounds on Tafjordfjella terrain

The zoom-15 Mapterhorn extract has 7,921 tiles and covers bbox 7.045,61.872,8.015,62.328. Its SHA-256 is 67efb12d19956061e1e6be686d9fc8e19d07bd63fd91760ba515e6064c9dff7d. The decoder bilinearly samples the 512-pixel Terrarium source tiles onto a 6,251 × 6,251 lattice with nominal 8 m spacing. Its Web Mercator step is about 16.97 projected metres and was chosen to keep ground spacing around 8 m or less over the area.

The benchmark uses a shared graph and one symmetric ski-style metric for both A* variants. It uses finite-difference slope estimates from the decoded terrain, nominal planar edge lengths, and endpoint terrain penalties. It does not reproduce Frostmapper's production smoothing or all edge trace samples. The results concern this fixed terrain graph and cost model. The exact edge score is evaluated during search. Quantization is used only in the lower bound.

## Triangular quotient

Let p(u) be octile distance plus the elevation weight times absolute net elevation change from u to the target. The per-edge residual c(u,v) + p(v) − p(u) is nonnegative by consistency of p. Partition the grid into squares split along their diagonal. For each direction across a region seam, use the smallest residual lower bound over every fine edge crossing the seam. Ignore the residual inside regions. Ordinary shortest-path distances on the reverse quotient graph give a lower bound r on the residual cost to the target region.

To bound a fine edge's cost, round its total vertical change down to whole metres, both sample grades down to multiples of two percentage points, and the resulting cost down to a whole equivalent metre. Every penalty is monotone in these quantities. Clamp the resulting residual lower bound at zero, since the true residual is nonnegative. Any fine path maps to a quotient walk whose total residual is no greater, so p(u)+r(region(u)) is admissible. It is also consistent because the quotient arc weight is no greater than the corresponding fine-edge residual. All seam edges contribute, including diagonals. The bound can lose most slope information when a single inexpensive crossing lowers the minimum over an entire seam.

## Quantized landmarks

Use the same per-edge quantization as a symmetric, nonnegative landmark metric and additionally cap its edge weights. Compute exact integer shortest-path distances in this lower metric. The absolute difference of two landmark distances is a lower bound by the triangle inequality and because the lower metric is no more expensive edge by edge. Unlike the residual quotient, the resulting table does not depend on the destination. The experiment uses a single landmark at grid coordinates (781,1562), distinct from all timed endpoints.

## Reproduce

```sh
python experiments/prepare-routing-terrain.py tafjordfjella-z15.pmtiles tafjordfjella-8m.npy
g++ -std=c++17 -O3 -fopenmp experiments/routing-quantized-bound.cpp -o /tmp/frostmapper-routing-bound
OMP_NUM_THREADS=4 /tmp/frostmapper-routing-bound tafjordfjella-8m.npy 6251 landmark
```

The program compares minimum route cost on three waypoint pairs against A* with the geometric and elevation bound. Initialization, bound construction, and query runtime are reported separately.

## Observed results

All three queries returned the same minimum cost with their geometric/elevation, triangular, and landmark bounds.

| Query | Baseline A* | Triangular A* | Landmark A* | Baseline nodes | Landmark nodes |
|---|---:|---:|---:|---:|---:|
| 1 | 4.25 s | 3.94 s | 3.89 s | 19,192,593 | 19,186,690 |
| 2 | 5.11 s | 5.15 s | 5.37 s | 7,254,622 | 7,245,332 |
| 3 | 4.69 s | 4.99 s | 4.74 s | 6,018,033 | 5,623,868 |

Building each triangular quotient and its residual bounds added about 0.48 s per query. The reusable landmark took 14.0 s to compute and held 298 MiB of integer distances. Although the scalar lower bound was much higher at each start for the landmark, the search expanded almost as many fine nodes. The wall-clock results do not show a consistent speedup. Each timing is one run and excludes terrain initialization, with baseline measured first for each query.

## Destination-bound follow-up

The follow-up kept the same three destinations and tested three starts for each, including the original start and offsets of about 1.56 km north and south. Nothing was removed for a difficult cliff or an unusually large cost. It compares cold bidirectional Dijkstra, a conservatively scaled reverse bound, and a tighter reverse bound. A warm destination table is reusable across starts at the same destination on the same graph and metric.

The reverse search for the tight table starts at the destination and uses the normal edge weights represented as doubles. Each path addition is rounded toward the lower representable value. FastTwoSum detects an addition that rounded up and adjusts only that case. Thus the table lower-bounds the mathematical path cost for the fixed graph. A query combines that table with the original geometric/elevation lower bound, scores edges with the original scorer, and favors lower remaining cost when the priority and prefix cost tie. The approach changes the queue order, and the benchmark compares the returned minimum cost against the original A*. The relative cost tolerance is 1e-10. It does not assert identical geometries across equal-cost paths.

The looser table multiplied each edge by 1 − 1e-9 and rounded every addition down. This proved materially weaker when a single cliff dominated the total price. For the first destination, it expanded 18.43 million and 25.48 million nodes on the two cliff starts; the tighter variant expanded 8,948 and 10,179. Retaining the significant digits in a lower bound can matter far more than retaining a stronger geometric estimate.

```sh
OMP_NUM_THREADS=4 /tmp/frostmapper-routing-bound tafjordfjella-8m.npy 6251 destination-tight
python experiments/summarize-routing-visits.py tafjordfjella-destination-tight.txt --expect 9
```

The dense destination table occupies 298 MiB. Its reverse search visits the full raster once per destination, and the table remains specific to a fixed terrain metric. These costs are reported separately from warm node expansions. This test does not establish faster cold queries, speed after arbitrary slider edits, or memory suitability on a phone.

### Nine-query result

| Variant | Aggregate node visits, warm | Reduction vs. baseline | Visits including table builds |
|---|---:|---:|---:|
| Geometric/elevation A* | 149,721,382 | reference | 149,721,382 |
| Scaled reverse lower bound | 118,299,663 | 21.0% | 235,524,666 |
| Tight reverse lower bound | 117,491 | 99.92% | 117,342,494 |

For the tight variant the mean of the nine per-query reductions was **99.86%**. All nine minimum costs matched within the checked relative tolerance. The preprocessing accounted for almost all the remaining visits. Including the three table builds, the observed aggregate reduction was **21.63%**. The builds took about 30–33 seconds per destination in this run, with some overlap with the other experiment. On the original three start/goal pairs, the cold bidirectional test expanded 34.83 million, 26.00 million, and 27.46 million nodes. It expanded more than baseline A* on every pair.

A separate 257 × 257 smoke test cropped from the same raster exposed a large queue on one severe floating-point plateau. The final benchmark implementation falls back to Dijkstra if a destination-guided query expands more than twice the grid's node count, and charges all work before and after fallback to that query. The smoke test completed and matched all nine reference costs with that safeguard. The safeguard threshold exceeds every expansion count in the earlier full-grid tight benchmark and would not have affected its results.

### Repeated edits toward one destination

The amortized mode holds the first destination fixed and chooses 20 distinct start positions with deterministic row offsets and a rotating column offset. It times full baseline and warm batches with up to four concurrent queries, checks every minimum cost, and counts the full reverse pass once. It is a separate workload from nine queries sharing three destinations.

```sh
OMP_NUM_THREADS=4 /tmp/frostmapper-routing-bound tafjordfjella-8m.npy 6251 amortized
python experiments/summarize-routing-visits.py tafjordfjella-destination-amortized.txt --expect 20
```

The repeated-edit workload matched the reference minimum cost for **all 20 distinct starts**. Baseline A* expanded 225,381,867 nodes. The reverse pass expanded 39,075,001 nodes and the 20 warm queries expanded 325,685 more, for **82.52% fewer nodes including preprocessing**. The mean warm reduction per edit was **99.81%**. Wall time for the four-thread batch was 45.34 s for baseline versus 26.64 s including the reverse pass and the guided queries, a **41.25% reduction**. The reverse pass alone took 25.46 s. This workload holds the destination and metric fixed, and the cost table is built inside the timed workload. It does not include common terrain loading or repeated table builds after slider edits.
