# Frostmapper portal retention

## What the benchmark measured

On the 50 × 50 km Tafjordfjella fixture, a **7.21 KiB average payload per tile** using 256 boundary states and 16-bit costs retained most of the pruning available from full portal costs on the four hut-scale routes. It certified **93.2%** of compressed fine-tile bytes as unnecessary with an optimal incumbent and **53.5%** with a 10% looser incumbent. The full-cost figures were **97.8%** and **58.4%**. A smaller **1.12 KiB** payload using 64 states certified **76.0%** and **40.2%** on the same four routes.

The experiment used a 6,251 × 6,251 grid at 8 m spacing and 625 routing tiles, covering 2.048 km per side for a full tile. It evaluated all twelve existing test pairs at three valid incumbent costs, $C^*$, $1.05 C^*$, and $1.10 C^*$. The four hut-scale test pairs span 9.2–12.4 km straight-line distance. All configurations had complete retained-summary coverage within the fixture and exact local endpoint connections. The test counts the compressed fine-terrain bytes and tile count that an admissible certificate rules out. The denominator is the same 72.47 MiB of lossless, halo-inclusive elevation records on each route. The results are averages by route and measure potential tile avoidance. Real downloads depend on traversal, incumbent discovery, cache coverage, and HTTP grouping.

The benchmark evaluated 48 explicit configurations. The losslessly stored sparse exact archive is a further storage comparator for the same exact graph. The cost profile used the original symmetric terrain penalty with elevation weight 24, terrain steepness doubling at 15°, and track steepness off. One stress pair has cost on the order of $10^{283}$ in this old profile. That unitless optimization cost is separate from route length. The stress cases make the all-route precision results particularly sensitive to rounding and incumbent quality. All twelve exact witness costs matched the independent fine-grid reference with maximum observed relative difference $4.6 \times 10^{-12}$. No configuration pruned a tile touched by any reference witness in 576 route checks.

## Storage and pruning

Storage figures are summary payload averages. Each tile uses the smaller of raw storage and Zstandard level 3 for the portal table, plus the height-range records. Browser storage metadata, tile keys, and transaction overhead are outside these figures. The smallest rows especially need packed storage in the browser.

The figure shows the measured Pareto fronts for four combinations of route set and incumbent quality. A point is on the front if it sets a new pruning maximum as stored size increases. The full CSV includes the 5% results and absolute tile counts.

![Encoded storage and pruning frontier](frontier.png)

The table below halves the **encoded** payload budget each step. Each row selects the best all-route result at $C^*$ within the cap and lists the other scores for that same configuration. The machine-readable budget table also selects separate winners for the hut workload and for 5% and 10% looser incumbents. For example, at 32 KiB and $C^*$ the hut winner is 512 states at 16 bits, averaging 17.13 KiB and pruning 95.45% of hut-route fine bytes.

| Cap per tile | Retained summary | Mean bytes | All at $C^*$ | Hut at $C^*$ | All at +10% | Hut at +10% |
|:--|:--|--:|--:|--:|--:|--:|
| 64 B | 8 × 16 | 64 | 8.4% | 22.6% | 7.2% | 20.0% |
| 128 B | 8 × 16 + excess | 103 | 11.2% | 30.2% | 7.9% | 20.8% |
| 256 B | 16 × 16 | 181 | 17.9% | 44.6% | 11.9% | 27.1% |
| 512 B | 32 × 16 | 458 | 24.6% | 56.1% | 17.3% | 34.1% |
| 1 KiB | 32 × 16 + excess | 727 | 26.7% | 62.0% | 17.7% | 35.2% |
| 2 KiB | 64 × 16 + excess | 1,935 | 36.8% | 76.9% | 24.1% | 41.0% |
| 4 KiB | 128 × 16 | 2,904 | 41.8% | 86.2% | 27.2% | 45.7% |
| 8 KiB | 256 × 16 | 7,381 | 48.2% | 93.2% | 30.9% | 53.5% |
| 16 KiB | 256 × 16 | 7,381 | 48.2% | 93.2% | 30.9% | 53.5% |
| 32 KiB | 256 × 24 | 24,893 | 67.0% | 94.3% | 31.5% | 54.3% |
| 64 KiB | 256 × 32 | 40,411 | 69.4% | 94.3% | 31.5% | 54.3% |
| 128 KiB | 512 × 32 | 118,855 | 75.8% | 96.5% | 33.7% | 57.7% |
| 256 KiB | Sparse exact | 168,787 | 79.5% | 97.8% | 34.1% | 58.4% |
| 512 KiB | Sparse exact | 168,787 | 79.5% | 97.8% | 34.1% | 58.4% |
| 1 MiB | Sparse exact | 168,787 | 79.5% | 97.8% | 34.1% | 58.4% |
| 2 MiB | Sparse exact | 168,787 | 79.5% | 97.8% | 34.1% | 58.4% |
| 4 MiB | Sparse exact | 168,787 | 79.5% | 97.8% | 34.1% | 58.4% |

A full tile has 1,024 distinct boundary samples and 523,776 unordered pairs. A dense binary64 table uses **3.996 MiB per full tile** before compression. Its equivalent sparse exact archive averaged **164.83 KiB**, including the one elevation range per tile, and achieved identical pruning. The measured compressed fine elevation averaged **118.73 KiB** per tile. On this dataset, keeping raw fine terrain is more space-efficient than keeping full exact shortcuts if the aim is simply to avoid a later download. Full shortcuts can cover a different purpose, such as avoiding recomputation for an unchanged profile.

The second table is the strict **nominal uncompressed** halving ladder, starting with full portal costs. A 32-bit step can retain more fine distinctions than the preceding 16-bit step even when it has fewer boundary states. Use the encoded table to set storage budgets.

| Nominal cap | States × bits | Mean encoded bytes | All at $C^*$ | Hut at $C^*$ | All at +10% | Hut at +10% |
|:--|:--|--:|--:|--:|--:|--:|
| 4 MiB | 1024 × 64 | 758,914 | 79.5% | 97.8% | 34.1% | 58.4% |
| 2 MiB | 1024 × 32 | 315,120 | 79.3% | 97.8% | 34.1% | 58.4% |
| 1 MiB | 1024 × 16 | 38,167 | 49.9% | 96.0% | 33.6% | 57.7% |
| 512 KiB | 512 × 32 | 118,855 | 75.8% | 96.5% | 33.7% | 57.7% |
| 256 KiB | 512 × 16 | 17,541 | 49.6% | 95.4% | 33.1% | 57.1% |
| 128 KiB | 256 × 32 | 40,411 | 69.4% | 94.3% | 31.5% | 54.3% |
| 64 KiB | 256 × 16 | 7,381 | 48.2% | 93.2% | 30.9% | 53.5% |
| 32 KiB | 128 × 32 | 12,298 | 46.7% | 87.5% | 27.8% | 46.7% |
| 16 KiB | 128 × 16 | 2,904 | 41.8% | 86.2% | 27.2% | 45.7% |
| 8 KiB | 64 × 32 | 3,579 | 38.9% | 78.0% | 24.0% | 40.6% |
| 4 KiB | 64 × 16 | 1,146 | 36.5% | 76.0% | 23.8% | 40.2% |
| 2 KiB | 32 × 32 | 1,086 | 25.1% | 57.5% | 17.3% | 34.1% |
| 1 KiB | 32 × 16 | 458 | 24.6% | 56.1% | 17.3% | 34.1% |
| 512 B | 16 × 32 | 351 | 17.9% | 44.8% | 12.0% | 27.1% |
| 256 B | 16 × 16 | 181 | 17.9% | 44.6% | 11.9% | 27.1% |
| 128 B | 8 × 32 | 112 | 8.4% | 22.6% | 7.2% | 20.0% |
| 64 B | 8 × 16 | 64 | 8.4% | 22.6% | 7.2% | 20.0% |

## What to keep

- **64 B to 1 KiB.** Keeping 16–32 boundary states had the largest measured improvement over height ranges at these budgets. A single tile height range takes 8 B and pruned 20.3% of hut-route bytes with $C^*$. Even 32 KiB of height ranges per tile reached 22.0%. Height ranges remain useful for bounds that survive changes to the cost profile.
- **1–8 KiB.** Keep 16-bit absolute costs and spend extra space on more crossings. The tested 64, 128 and 256 state layouts gave about 76%, 86% and 93% hut-route pruning at $C^*$. These are respectively 15, 31 and 63 intervals on each side plus four singleton corners. Interval widths are roughly 136, 65 and 32 m on a full tile. The residual table is helpful at the smallest sizes. At 128–512 states, adding it to the absolute table gave under 0.2 percentage points more hut pruning at $C^*$ and consumed materially more storage.
- **24–128 KiB.** For the full workload, more cost precision helped on stress routes. With 256 states, 24-bit codes raised all-route pruning at $C^*$ from 48.2% to 67.0% at 24.31 KiB. The four hut-scale routes gained only 1.1 percentage points. For a 10% looser incumbent, the all-route increase was 0.6 points. Prioritize finding a good feasible route early if screening starts from such an incumbent.
- **Full costs.** The sparse exact representation reaches the full-cost pruning ceiling for this certificate. Its gain over the 256-state 16-bit summary is 4.6 percentage points on hut-scale routes at $C^*$ and 5.0 points with the looser incumbent. At that storage level, also consider the 118.73 KiB average cost of retaining fine elevation, which allows new scoring profiles to be evaluated directly.

## Why the pruning is safe

Every fine path can be split where it crosses tile boundaries. Each within-tile segment maps to the corresponding shortcut chain. The exact sparse representation preserves point-to-point distances. Merging points into shared seam intervals creates extra ways to join segments. Keeping the cheapest shortcut edge for each interval pair and rounding down the stored cost can only decrease the cost of the represented chain. Across touched boundaries, the same interval IDs are used by both neighboring tiles. Full binary64 costs keep all point states.

Let $d_s(p)$ and $d_g(p)$ be relaxed distances from the endpoints to interval $p$. Any true route entering a tile must cross at least one of its boundary states. The minimum of $d_s(p)+d_g(p)$ across those states therefore lower-bounds the cost of any route visiting the tile. The experiment combines this with an independent geometric bound using the minimum and maximum fine elevation in each measured patch. It skips portal-only pruning on endpoint tiles. A strict comparison against the cost of a valid fine route keeps every tile that can contain a better route. The benchmark uses conservative rounding and a relative tolerance of $10^{-10}$ in comparisons.

For the excess variant, the per-edge geometric floor is octile horizontal distance plus weighted absolute elevation difference. Every real edge or shortcut can be decomposed into its floor and nonnegative excess. The sum of floors is at least the geometric through-tile floor by the triangle inequality. Add that floor once to a lower bound on the **sum of the excesses**. The absolute and excess searches may choose different relaxed walks, so the maximum of the two resulting lower bounds remains admissible. The geometry can recover a positive cost even when crossing intervals meet at a corner.

## What a static browser would need

Keep summary records only for tiles already fetched on-device and identify the DEM revision, routing grid, seam layout, bound format, and matching profile. The absolute and excess numbers here depend on the profile. Absolute elevation ranges remain reusable as terrain facts, and their bound can use the active elevation weight. Lower-zoom average elevations can guide the order of terrain fetches. A previously unseen tile needs a valid fallback floor, such as pure geometric distance, or it must be refined before excluding it. A known region boundary can be treated the same way when routing beyond the benchmark area. Exact routing still needs fine edges or trusted witnesses to verify the incumbent.

The native prototype derives portal summaries from a prepared exact shortcut fixture. The earlier build of that fixture took about 1,574 CPU seconds across the 625 tiles, around 2.5 CPU seconds per tile, on the native benchmark machine. The per-configuration build timings in the CSV cover reading and reducing that fixture, compressing the payloads, and preparing endpoint attachments. They do not measure generating a cache record on a phone from downloaded terrain. There is no GPU, browser-network, or partial-cache coverage measurement in this sweep.

The native prototype also materializes the screening graph, so disk cost does not predict working memory. The 64-state 16-bit run measured 98 MiB peak process RSS and 0.52 s for all twelve screening passes. The 256-state 16-bit run measured 581 MiB and 3.12 s, and the full binary64 run measured 4.55 GiB and 21.65 s. These are local C++ timings with other configurations running concurrently. Peak RSS includes preparation and the terrain view. They are separate from route search and download time. A phone implementation needs to read compact summaries as needed and reuse search buffers. This experiment made no changes to the route planner.

## Reproduction and data

The companion archive contains all raw logs, exact witness tile sets, the independent reference log, the frontier plot, all CSV tables, and the C++ and Python used for the benchmark. The original terrain raster and large analysis fixtures are separate inputs. The archive README gives their formats and rebuild commands.
