# Tafjordfjella routing Pareto benchmark

The workload uses the same 6,251 × 6,251 raster, symmetric cost profile, and twelve routes as the original 8 m benchmark. Every complete timed batch is checked against the fine-grid reference within relative cost tolerance 1e-10. Route verification and reconstruction are included. The shared 149 MiB elevation raster is required in each case and is excluded from the index column.

## What is varied

- **Exact subdivision.** Regular 64-, 96-, 192-, and 256-cell tiles. The mixed archives split 25%, 50%, or 75% of eligible 192-cell tiles into 96-cell subtiles. The selection orders parents by the packed-byte cost of splitting. Every retained boundary sample still has exact shortcuts, including at T-junctions. The landmark coverage changes separately.
- **Adaptive interval density.** Group consecutive fine-boundary samples up to a maximum span. Elevation-limited intervals split when their height range is too large. Seam-cost intervals instead split when the cost of traveling along the interval is too large. That provides a bound on the cost of moving between any two samples on the same interval. The exact point graph remains available for refinement. A reverse interval search gives an admissible remaining-cost estimate for each fine portal by adding the endpoint floor to the interval's remaining excess. Both the underlying exact index and the interval summary count toward disk usage.
- **Heuristic storage.** The regular 192-cell archive is tested with one, two, four, eight, and twelve exact landmark columns. Two columns use opposite map corners. Four columns use all corners. Eight columns use the top and bottom rows of the original twelve-point layout. Mixed layouts and smaller regular layouts use four corner landmarks for the matched comparison.
- **RAM budget.** The decoded-tile cache is swept independently. The comparison uses actual peak process RSS, which also includes the queued labels, landmark pages, decompression buffers, tile metadata, and any loaded interval graph. A run can exceed the configured decoded cache by the size of the tile being loaded.

## Timing and dominance

Each run primes the file cache and uses one query worker. CPU time is user plus system time for the whole twelve-route batch. Wall time is recorded separately because neighboring benchmark jobs and preprocessing runs can compete for the CPU. A point is on the measured front when no other completed case uses at most its disk, peak RSS, and CPU time and improves at least one of them. This is a front over sampled configurations at the fixed test resolution and cost profile. Preprocessing costs are recorded separately.

Selected near-frontier runs were repeated with the remaining shortcut build paused. Both CPU and wall measurements varied between screening and these quieter repeats. For example, the 192-cell, twelve-landmark case at 48 MiB measured RSS went from 26.39 to 17.72 CPU seconds, with identical node visits and disk usage. Use the repeat measurements when comparing the highlighted settings. The full screening matrix remains available separately.

Three exploratory cases were stopped after partial runs. The regular 192-cell 4 MiB cache case completed two routes in over 230 wall seconds. The 48 MiB cache case with intervals and zero landmarks completed two routes in over 200 CPU seconds. The 256-cell 8 MiB cache case completed three routes in 135 CPU seconds. Those partial results are excluded from the front. The 192-cell 8 MiB cache case completed all twelve.

The code and benchmark helpers are in `experiments/routing-compact-index.cpp`, `experiments/routing-interval-search.cpp`, `experiments/prepare-routing-pareto.py`, and `experiments/benchmark-routing-pareto.py`. The benchmark helper validates the log before writing a data row and exports the three-dimensional front.

The adaptive 96/192 archives copy byte-identical exact tile records from the two regular archives. They put more boundary samples inside parents selected for subdivision by the relative packed size of their children. The build numbers for these layouts should distinguish assembly from the cost of building their two source archives. The triangle interval variant uses the same exact square index for refinement, so it isolates the effect of a triangular lower-bound graph. It does not benchmark a router that replaces the exact square backing index with triangles.

The original 192-cell shortcut archive was rebuilt in 365.1 wall seconds at 1.97 GiB peak RSS in the previous comparison. In this sweep, the 64-cell archive took 107.5 wall seconds and 421 CPU seconds at 1.89 GiB peak RSS. The 96-cell archive took 169.4 wall seconds and 550 CPU seconds at 1.91 GiB peak RSS. The 256-cell archive took 1,574 CPU seconds at 2.06 GiB peak RSS. Its elapsed 740.6 seconds include the pause for query repeats. The shortcut builds used four workers. Timing the build and timing the twelve-route query batch are separate measurements.

## Measured choices

The final matrix contains **64 completed configurations** and **27 nondominated rows** after substituting seven quieter repeats for their matching screening runs. The two CSV files in the benchmark output directory contain the raw screening front and the front with repeat measurements preferred.

| Layout and decoded cache | Disk MiB | Peak RSS MiB | CPU s per 12 routes | Wall s per 12 routes |
|---|---:|---:|---:|---:|
| 192 cells, 12 landmarks, 8 MiB | 165.57 | 32.14 | 79.40 | 80.46 |
| 192 cells, 12 landmarks, 24 MiB | 165.57 | 48.25 | 17.72 | 17.94 |
| 192 cells, 12 landmarks, 48 MiB | 165.57 | 71.80 | 13.33 | 13.58 |
| 256 cells, 12 landmarks, 48 MiB | 138.96 | 75.02 | 13.43 | 13.44 |
| 256 cells, 4 landmarks, 96 MiB | 114.21 | 120.79 | 24.27 | 24.36 |
| 256 cells, 2 landmarks, 384 MiB | 108.02 | 408.28 | 17.51 | 17.51 |
| 256 cells, 12 landmarks, 384 MiB | 138.96 | 412.21 | 8.00 | 8.00 |
| 256 cells, 12 landmarks, 1,024 MiB | 138.96 | 1,001.32 | 7.83 | 7.84 |
| 256 cells, 4 landmarks, 1,024 MiB | 114.21 | 1,050.87 | 10.07 | 10.08 |

The completed sweep covers a **32.7×** range in measured RSS. With just the original 192-cell, twelve-landmark index, the range is **29.9×**. The 256-cell, twelve-landmark combination at a 48 MiB cache used 16.1% less index disk than the corresponding 192-cell case and had nearly identical query time. At a 384 MiB cache, the 256-cell layout was already within 0.2 CPU seconds of its 1,024 MiB cache run, while using about 589 MiB less peak RAM.

The coarsest interval graph used about 10,000 intervals of up to 64 samples with no elevation-range split. In the quiet four-landmark comparison at a 48 MiB cache, it improved the batch from **25.88 to 20.77 CPU seconds** and added **2.67 MiB of disk** and **10.27 MiB of RSS**. The seam-cost thresholds produced 200,000 to 221,000 intervals and 806 to 923 MiB of query RSS at the same cache setting. The triangular interval graph used 270.63 MiB of query RSS and 43.59 CPU seconds with the four-landmark square backing index. The point-portal and landmark combinations gave the fastest overall results.

At four landmarks and a 96 MiB decoded cache, selectively splitting 25% of the 192-cell parents improved CPU time from 16.74 to 14.47 seconds in the matched repeats. Its index and peak RSS rose from 133.23 and 118.46 MiB to 145.78 and 127.92 MiB. The 256-cell, twelve-landmark configuration with a 48 MiB cache used less disk, less peak RAM, and less CPU than that mixed configuration. The mixed geometry also matched fine-grid A* for 42 random and boundary-crossing routes on a small comparison raster.
