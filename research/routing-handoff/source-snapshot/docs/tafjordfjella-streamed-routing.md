# Exact routing with streamed terrain and shortcuts

This prototype answers a single exact route on the existing 8 m, 50 × 50 km Tafjordfjella graph without opening a full elevation raster at query time. It retains the benchmark's symmetric terrain cost profile. Its downloadable units are addresses in one archive. The implementation and measurements are native C++, and the mobile-link timings are a transport model plus four paced runs. The browser benchmark is a separate implementation.

## Algorithm

1. Load the 7.4 KiB directory for the 256-cell pack. Turn every requested shortcut, landmark page or elevation window into a byte range.
2. Fetch elevation at the endpoint tiles and connect each endpoint to the original boundary points. Use landmark-distance intervals to guide exact A* across the shortcut graph. Request a shortcut record only when the search opens it. Fetch grouped landmark pages because these small records otherwise generate many round trips.
3. Expand the winning shortcut chain into a fine-grid route. Fetch only the elevation records needed for the endpoints and path reconstruction. Each record includes the one-sample halo required by the original finite-difference slope calculation. Recompute the real edge costs and verify the route.

The broad archive stores the same sparse, exact shortcuts as the original native point router. Compact landmark intervals round the lower endpoint down and the upper endpoint up. They affect the ordering of the search. When it considers the difference between two landmark intervals, their minimum possible separation lower-bounds the real distance. All fine crossings remain represented, so the route can leave the first promising region wherever doing so could improve its cost.

The final elevation layout uses a reversible two-dimensional predictor. It preserves Float32 bits, including the overlap across tile edges. The test unpacked all 625 elevation records and compared them bit for bit with the source samples. All reported exact routes matched the fine-grid reference within the existing relative tolerance of one part in ten billion.

The native range cache deduplicates compressed requests within a route. It separately caches up to 256 MiB of decoded shortcuts. The broad search and fine reconstruction use the same compressed-range provider. Simulating a shared compressed cache across routes is reported separately.

## Measured tradeoffs

Twelve routes span the original hut-scale and long stress workloads. Each table row is a median over cold, independent queries unless stated otherwise. CPU time includes the original witness reconstruction and local file reads. The delay model adds a 4.08 MiB/s transfer rate and 35 ms per serial range request. Its full-raster comparison assumes four requests in flight across 33 original terrain chunks. The streamed estimates use the exact read sizes, including overfetch. Actual phone performance and request concurrency can differ.

| Method | Broad + fine download | Median local elapsed | Median modeled cold delay | CPU, all 12 | Cost bound |
|---|---:|---:|---:|---:|---:|
| Full raster, native bidirectional | 79.72 MiB | 5.26 s | 25.11 s | 63.78 s | Exact |
| Streamed exact | 17.50 MiB | 1.26 s | 8.85 s | 16.22 s | Exact |
| Lazy shortcut refinement | 18.71 MiB | 1.94 s | 10.78 s | 31.54 s | Exact |
| Quantized shortcut search | 11.91 MiB | 1.12 s | 6.98 s | 14.53 s | +0.390625% |
| Weighted A*, exact archive | 16.55 MiB | 0.74 s | 7.63 s | 14.70 s | +0.5% |

For one cold route, the streamed exact mode reduced median transfer by 78% and modeled wall time by 65% relative to downloading the full raster. Total CPU for the twelve searches fell 75%. The four hut-scale routes used a median 7.96 MiB. Four paced executions of the same grouping with the earlier elevation codec took 3.00, 3.46, 4.84 and 8.81 seconds end to end on the simulated link. Their median payload was 8.13 MiB. The later codec reduced compressed elevation archive size from 81.22 to 72.47 MiB and is used in the main exact row.

For the full twelve-route session, deduplicating the production grouping's requested compressed ranges gives **81.91 MiB**, including 498 requests and the directory. The raster mode downloads **79.72 MiB** once. The serialized link model, with those distinct ranges, gives **53.75 s** for streamed routing and **83.56 s** for raster routing. This reuse figure accounts for the compressed object cache. The CPU timings are the sum of independent searches. A session-level browser cache and HTTP integration are future work.

The tuning sweep varied tile sizes, landmark precision and page size, decoded-cache capacity, range grouping, and heuristic weight. A 512-portal page with outward-rounded 32-bit interval codes is a good balance here. Opening single pages saved bytes, but raised median modeled delay because of extra requests. Reading up to 64 consecutive landmark pages at a time brought the median request count to 87 at a modest byte cost. Batching shortcut or elevation records together frequently downloaded terrain or graph records the route never touched. The result depends on the link and workload. Coarse 16-bit landmarks with a small decoded cache generated enough extra work to time out on some stress routes. The narrow-memory screening trials are retained separately from the completed comparison.

## Bounded alternatives

The best observed bounded variant drops low bits from each exact shortcut weight, retaining 20 total bits of the binary64 representation. Each edge is rounded down and each nonzero weight is within a factor of 1 + 1/256 of the original. The graph still includes the same portals and edges. Landmark estimates remain in the original metric. At least one open prefix of the true optimal route has its rounded score no greater than the true prefix cost. Adding that prefix's original-metric heuristic keeps its priority no greater than the original optimum. The first goal priority therefore bounds the true optimum from below. The algorithm then reconstructs and rescores the selected path from the original elevations. Its actual cost is at most 1 + 1/256 times the optimum, apart from the benchmark's floating-point tolerance.

That option cut median modeled delay another **21%** and median download **32%** compared with streamed exact routing. It reduced total CPU over the twelve routes by about **10%**. The largest observed cost increase was **0.114%**, within the **0.391%** guarantee. Individual routes can save more or less. Weighted A* keeps the exact archive and multiplies the admissible heuristic. The first verified goal has cost at most that weight times the optimum. The 0.1%, 0.5% and 1% limits were all checked. The 0.5% variant in the table produced a largest observed increase of 0.287%.

Lazy refinement tries to obtain the bounded variant's transfer savings with an exact certificate. It first opens rounded-down shortcut records. It then loads the exact versions of unopened tiles used by the provisional winning path and repeats the search. The mixed graph gives a lower bound on the true optimum. When its winner is entirely exact, the verified path meets that lower bound. The tested implementation switched to a fully exact search after at most three refinement rounds. It loaded fewer data on some hut routes, but revisiting the graph and fetching both versions made the median slower. Keep it experimental.

## Reproduction and deployment constraints

Compile the standalone experiment with C++17 and Zstandard. To build the pack, supply the elevation raster, matching exact shortcut archive and landmark index. The directory encodes index geometry, metric, and a fingerprint of the fine raster and exact shortcut source. Lazy refinement requires the lower and exact pack to carry the same source fingerprint.

```sh
g++ -O3 -march=native -fopenmp -std=c++17 experiments/routing-streamed.cpp -lzstd -o /tmp/fm-streamed
/tmp/fm-streamed build tafjordfjella-8m.npy 6251 256 b256.fmrc b256-r12.dat exact.pack 512 4 12
FROSTMAPPER_CACHE_MIB=256 FROSTMAPPER_RANGE_SPANS=1,64,1 /tmp/fm-streamed query exact.pack 6 1 ranges.csv
FROSTMAPPER_CACHE_MIB=256 FROSTMAPPER_RANGE_SPANS=1,64,1 /tmp/fm-streamed route exact.pack 1937 2625 3062 3375 1
/tmp/fm-streamed build tafjordfjella-8m.npy 6251 256 b256.fmrc b256-r12.dat bounded.pack 512 4 12 20
FROSTMAPPER_CACHE_MIB=256 FROSTMAPPER_RANGE_SPANS=1,64,1 /tmp/fm-streamed bounded-query bounded.pack 6 1
```

`FROSTMAPPER_RANGE_RATE_MIB` and `FROSTMAPPER_RANGE_RTT_MS` pace physical file reads to reproduce the modeled serial link. Query traces contain actual offsets and lengths. The experiment therefore needs a range-serving backend and browser decoder to become an on-device network benchmark. Cost preferences can change the optimal graph; a pack is tied to its scoring profile and terrain source.

The exact pack totals about 180 MiB on the server. Its transfer advantage comes from addressing records independently. Repacking the exact archive and source raster took 4.26 seconds elapsed in the measured build. That conversion used the previously prepared shortcuts and landmarks. Their earlier offline build took about 1,658 CPU seconds combined, apart from extracting and sampling the raster. The CPU and download gains therefore apply to routing against installed coverage.
