# Lower-memory routing and custom cost profiles

The previous prototype mapped the entire raster and held two decoded copies of each symmetric shortcut. This variant reads a bounded rectangle with a one-sample halo when searching a pin's tile or unpacking a shortcut. It derives the same slopes from those samples. Portal heights still arrive with the paged landmark data.

Each undirected shortcut now has one decoded binary64 cost. Reverse adjacency points to that cost. The decoder reuses its scratch buffers and context, while evicted decoded arrays return their mapped pages to the OS. An indexed heap has at most one current priority entry per portal. A settled portal can still reopen if a landmark interval makes the heuristic inconsistent. The landmark page-cache limit is 32 instead of 96. None of these changes drops possible routes or rounds their edge costs.

## Full 50 km benchmark

These runs use all twelve unrelated start and destination pairs on the same 6,251 × 6,251 Tafjordfjella elevation grid. All twelve costs matched reference A* with a relative tolerance of 1e-10 and every result was unpacked and rescored. The on-disk shortcut archive and landmark sidecar from the prior experiment were reused, so the total derived index remains **432,046,305 bytes**. The sampled height raster is a separate shared input. Peak RSS is from the whole Linux query process.

| Cache and load condition | Previous peak RSS | New peak RSS | Previous time | New time |
|---|---:|---:|---:|---:|
| 48 MiB decoded shortcuts, warm files | 196.3 MiB | 73.7 MiB | 11.62 s | 9.31 s |
| 24 MiB decoded shortcuts, after requesting file-cache eviction | 178.1 MiB | 48.8 MiB | 24.51 s | 20.93 s |

The two case-matched peak reductions are **62.46%** and **72.61%**. Times include index open, endpoint searches, reads, decompression, and route reconstruction. The new colder run completed under a 128 MiB virtual-address limit and used one query worker. The two measurements are Linux runs with OS file cache behavior outside the guarantee. They are not iOS or Android benchmarks. The previous fine-grid A* reference spent 151.81 s across the same queries. Including indexed work and unpacking, aggregate visits remain 97.93% lower.

## Cost-profile verification

Set `FROSTMAPPER_METRIC=elevation_weight,terrain_doubling_grade,track_doubling_grade` to customize the symmetric additive metric. Grades are percentages. Use `inf` to disable a slope surcharge. The stored grid topology and tile layout are reusable. The numerical shortcuts and landmark intervals are recomputed for each profile and tagged with all three parameters. A mismatched index or landmark file is rejected. Legacy archives are accepted only with the original profile. Arbitrarily directed metrics and Frostmapper's endpoint-dependent Traverse mode are outside this prototype.

On the real 25 km crop, `8,55,35` exercised a different nonlinear track penalty as well as different elevation and terrain penalties. It matched a fresh fine-grid reference on all 12 endpoint pairs. Query time was **4.81 s versus 36.64 s**, with a **67.4 MiB** process peak and a 48 MiB shortcut cache. One fixed coordinate pair produced a different verified GPX under the changed costs. Both stale-archive and stale-landmark checks rejected mismatched files. Offline rebuilding took about 68 seconds for shortcuts and 12.5 seconds for landmark preparation on this crop. Sliders cannot yet be recustomized interactively.

## Reproduce

```sh
g++ -O3 -march=native -fopenmp -std=c++17 experiments/routing-compact-index.cpp -lzstd -o /tmp/frostmapper-lower-memory

FROSTMAPPER_CACHE_MIB=48 FROSTMAPPER_PORTAL_BOUNDS=tafjordfjella-portal-landmarks.dat \
  /tmp/frostmapper-lower-memory tafjordfjella-8m.npy 6251 192 tafjordfjella-compact-b192.fmrc query

export FROSTMAPPER_METRIC=8,55,35
export FROSTMAPPER_PORTAL_BOUNDS=tafjord-25km-alt.dat
OMP_NUM_THREADS=4 /tmp/frostmapper-lower-memory tafjord-25km.npy 3073 192 tafjord-25km-alt.fmrc build
FROSTMAPPER_CACHE_MIB=1024 /tmp/frostmapper-lower-memory tafjord-25km.npy 3073 192 tafjord-25km-alt.fmrc landmarks
FROSTMAPPER_CACHE_MIB=48 /tmp/frostmapper-lower-memory tafjord-25km.npy 3073 192 tafjord-25km-alt.fmrc query
```

The 25 km crop is `height[1589:4662,1589:4662]` of the full sample. The benchmark scorer and resolution are unchanged from the previous prototype, including its limitations relative to production terrain smoothing and edge tracing.

## Lossless shortcut encoding

Shortcut tiles are still independent Zstandard records. Each record stores upper-triangle row offsets and target IDs. For the cost, the decoder predicts the binary64 bit pattern from the previous cost in the row and its two neighbors in the preceding row. When those three numbers have the same exponent, differences in their integer bit patterns represent equal-sized numeric increments. Otherwise the predictor uses an available preceding-row or same-row cost. The shortcut tile keeps two rows of predictor state.

The encoder subtracts the prediction from the original 64-bit pattern modulo 2⁶⁴. Zigzag encoding gives small positive and negative residuals many leading zero bits for Zstandard to compress. Fixed-width residuals support a single load per weight after decompression. The decoder reverses the mapping and adds the prediction modulo 2⁶⁴, using integer arithmetic throughout. Predictor inputs are previously decoded bits, so induction over the tile record gives identical costs at every edge. This leaves the route graph and landmark intervals intact for all queries using that profile.

Existing archives can be converted without recalculating terrain shortcuts or landmark intervals. The converter checks the endpoints and cost bits of every tile against the input as it writes.

On the same 50 × 50 km Tafjordfjella data, it verified **117,167,170** shortcuts. The tile archive fell from **379,481,193** to **121,047,627 bytes**. Including the landmark file, the routing index fell from **432,046,305** to **173,612,739 bytes**, a **59.82%** reduction. The index and sampled height raster together fell from **588,346,437** to **329,912,871 bytes**, a **43.93%** reduction. All 12 route costs matched fine-grid A* at the same 1e-10 relative tolerance, and the route witnesses were unpacked and rescored.

The Linux benchmark alternated the previous and new archives with one query worker. Times include archive open and all 12 routes. Warm results use the median of three runs with the same 48 MiB shortcut cache. The colder results use two runs with the same 24 MiB cache after requesting OS file-cache eviction. RSS is the maximum process peak measured in each set.

| Cache condition | Previous time | New time | Previous peak RSS | New peak RSS |
|---|---:|---:|---:|---:|
| Warm, 48 MiB | 9.88 s | 10.33 s | 73.7 MiB | 71.8 MiB |
| After eviction request, 24 MiB | 20.77 s | 21.37 s | 48.9 MiB | 48.3 MiB |

The individual warm runs took 9.85–10.08 s before and 9.75–11.91 s after. The colder runs took 19.88–21.65 s before and 21.07–21.67 s after.

```sh
g++ -O3 -march=native -fopenmp -std=c++17 experiments/routing-compact-index.cpp -lzstd -o /tmp/frostmapper-lossless

/tmp/frostmapper-lossless tafjordfjella-8m.npy 6251 192 tafjordfjella-compact-b192.fmrc \
  repack tafjordfjella-fixed-b192.fmrc

FROSTMAPPER_CACHE_MIB=48 FROSTMAPPER_PORTAL_BOUNDS=tafjordfjella-portal-landmarks.dat \
  /tmp/frostmapper-lossless tafjordfjella-8m.npy 6251 192 tafjordfjella-fixed-b192.fmrc query
```
