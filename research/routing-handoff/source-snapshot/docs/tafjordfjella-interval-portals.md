# Adaptive interval portals with excess-cost bounds

This prototype uses the 8 m Tafjordfjella graph and its original symmetric metric. It keeps corner samples as individual portals. Along each edge it groups consecutive fine-grid samples into intervals. An interval splits if it exceeds the maximum sample count or the allowed elevation range. The same interval is shared on both sides of a seam.

For an exact crossing from sample \(u\) to sample \(v\), let \(C(u,v)\) be its cost and let \(F(u,v)\) be octile distance plus the elevation weight times the absolute endpoint elevation difference. The latter bounds the geometric and elevation components of any fine-grid path. Each interval pair stores these two quantities:

- The minimum exact crossing cost \(C_{\min}\).
- The minimum excess \(R_{\min}=\min[C(u,v)-F(u,v)]\), subtracting the floor for each actual endpoint pair before taking the minimum.

At query time, set \(P(u)=F(u,\mathrm{goal})\). The triangle inequality gives \(P(u)-P(v)\le F(u,v)\). Therefore \(C(u,v)+P(v)-P(u)\) is at least both \(R_{\min}\) and \(C_{\min}+\min(P(v))-\max(P(u))\), where the extrema are over the destination and source intervals. The interval arc uses the maximum of these two bounds and zero. Movement within an interval is relaxed to zero reduced cost. This is admissible, including for a path that crosses several intervals. Summing the reduced costs telescopes in the original sample path, so the search adds the full start-to-goal floor once. It also keeps the stronger of this result and the ordinary interval bound. A crossing that uses the same fine sample twice can genuinely cost zero.

The square experiment reads the existing exact shortcut archive. The triangle experiment splits each full 192-cell square along its diagonal, builds exact crossings inside each half by recursive elimination, and groups the diagonal samples into intervals too. The 8-connected grid allows an edge to cross a diagonal without hitting a sample on the separator. The triangle graph therefore includes the two adjacent guard lines and the exact edges between them. Partial boundary blocks reuse the square archive. The triangles are fixed right triangles, with adaptive portal intervals shared wherever the regions have the same boundary. Both variants allow every fine-grid route to project onto the interval graph. The grouped graph reports lower bounds, and the benchmark checks those against the existing exact reference.

## Reproduce

```sh
g++ -O3 -march=native -fopenmp -std=c++17 experiments/routing-interval-portals.cpp -lzstd -o /tmp/fm-interval-portals

OMP_NUM_THREADS=1 /tmp/fm-interval-portals tafjordfjella-8m.npy 6251 192 tafjordfjella-fixed-b192.fmrc 16 inf
OMP_NUM_THREADS=1 /tmp/fm-interval-portals tafjordfjella-8m.npy 6251 192 tafjordfjella-fixed-b192.fmrc 8 inf
OMP_NUM_THREADS=1 /tmp/fm-interval-portals tafjordfjella-8m.npy 6251 192 tafjordfjella-fixed-b192.fmrc 32 16
OMP_NUM_THREADS=4 /tmp/fm-interval-portals tafjordfjella-8m.npy 6251 192 tafjordfjella-fixed-b192.fmrc 32 16 triangle
```

The final two numeric arguments set the maximum interval length in fine samples and the maximum elevation range in meters. The comparison uses the same 12 routes as the previous Tafjordfjella benchmarks.

## Measured bounds

Each ratio is the computed lower bound divided by the exact fine-grid reference cost. The ordinary bound already takes the maximum of the geometric floor and the minimum-cost interval graph. The excess variant adds the reduced-cost search to that comparison.

| Region shape and interval rule | Interval states | Median ordinary bound | Median with excess | Largest gain on a route |
|---|---:|---:|---:|---:|
| Square, up to 16 samples | 36,516 | 65.525% | 65.543% | 12.01 percentage points |
| Square, up to 8 samples | 71,876 | 91.714% | 91.731% | 9.91 percentage points |
| Square, up to 32 samples and 16 m relief | 65,390 | 95.310% | 95.326% | 11.55 percentage points |
| Triangle, up to 32 samples and 16 m relief | 177,766 | 91.152% | 91.180% | 7.74 percentage points |

The excess bound improved seven routes under each rule and remained admissible on all twelve. For example, pair 9 rose from 69.66% to 81.21% with squares and to 76.89% with triangles. For pair 11, it raised the triangle bound from 43.91% to 51.64%. Elevation-based splitting gave the square graph a tighter median than the 8-sample rule with 9% fewer states. The triangle graph had extra separator states from its diagonal and guard lines, and its ordinary bound was weaker on several routes. Intervals still relax the precise point at which a path meets the next region.

In a separate 65 × 65 grid check, shrinking every triangle interval to a single sample recovered all twelve exact costs. These are lower-bound measurements. No exact route refinement or query speedup is attributed to them.
