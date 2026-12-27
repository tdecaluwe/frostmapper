# Compact exact Tafjordfjella routing index

The comparison budget is half of the actual 866,124,273-byte Mapterhorn zoom-15 PMTiles download, or at most 433,062,136 bytes. It includes the complete derived routing archive. The predecessor dense overlay stored 5,006,040,320 bytes of shortcut weights.

The compact prototype uses 192-interval blocks. Blocks overlap on their shared boundary vertices, which remain explicit in the graph. It computes interior shortcut costs as in the exact full-extent study. The waypoint-independent archive has a 24-byte header and a four-byte size followed by a compressed record for each block, including partial edge blocks. The geometry and global portal IDs are derived from the extent and block size. A block record holds upper-triangle adjacency offsets, target indices, and the retained binary64 costs. It uses byte planes, with an optional reversible XOR transform, and Zstandard compression. The query reads records directly from disk and expands their symmetric adjacency on demand in a 256 MiB decoded-record cache. The existing terrain working set and search allocations are separate.

## Why pruning is safe

For a shortcut a→b of cost c with a finite two-shortcut witness a→v→b, discard the direct shortcut if the witness costs at most c and each of its two arcs is strictly cheaper than c. Every discarded witness arc can be expanded in the same way through strictly decreasing shortcut weights. This terminates at retained arcs and preserves an equal or cheaper route. Comparing the rounded sum and the sign of its exact binary64 rounding error avoids accepting a rounded equality when the represented witness costs sum to a greater number. The original model is symmetric. As with the dense prototype, the comparison to the original graph includes floating-point tolerance.

The index has no approximate or quantized shortcut costs. It retains every geometric boundary crossing. At query time the start and finish connect through local shortest paths. The selected stretches are unpacked and rescored on the original edges. Consecutive shortcuts through the same block can share an unpacking search because the globally shortest result cannot be improved by a cheaper in-block connection.

## Reproduce

```sh
g++ -O3 -march=native -fopenmp -std=c++17 experiments/routing-compact-index.cpp -lzstd -o /tmp/frostmapper-compact
OMP_NUM_THREADS=4 /tmp/frostmapper-compact tafjordfjella-8m.npy 6251 192 tafjordfjella-compact.fmrc build
OMP_NUM_THREADS=4 /tmp/frostmapper-compact tafjordfjella-8m.npy 6251 192 tafjordfjella-compact.fmrc query
```

Compare the twelve returned costs with the independent fine-grid reference in the full-extent benchmark. Query expansions include local endpoint searches and route unpacking. Measured query time includes storage reads and decompression. Index construction is a separate offline step. The model and numerical tolerances are the same as the initial full-extent test, not Frostmapper's full production terrain pipeline.

## Full-extent result

The on-disk archive is **379,481,193 bytes (361.9 MiB)**, or **56.19% smaller** than the PMTiles download. It is also below half the 866,101,994 bytes of unique source tile payloads, excluding PMTiles headers and padding. The archive covers all 1,089 blocks and all 423,912 distinct portals. Building it took 260.2 seconds. Opening its directory and constructing the in-memory portal metadata took 24.8 milliseconds in the full query run.

All twelve shortest-path costs matched the fine-grid reference within the same numerical tolerance. They also passed the separate witness reconstruction check. The compact overlay visited **6,091,101 nodes**, including endpoint searches and unpacking, versus **163,148,562** with fine-grid reference A*. The aggregate reduction was **96.27%** and the mean of the twelve per-route reductions was **92.41%**.

With a workstation cache large enough to retain the decoded sparse index, total query time was **18.32 s** versus **151.81 s** for reference A*. That run's decoded-record cache peaked at **2,346,647,756 bytes (2.19 GiB)**, excluding terrain and other state. The query time includes the initial archive reads, decompression, and reconstruction, but excludes the 260.2-second offline build.

The 256 MiB cache run matched the first five route costs. One long route took 102.4 s, compared with 28.3 s for fine-grid reference A*, and decoded 45,106 records due to evictions and reloads. The smaller-cache run was stopped during the sixth route after recording this failure mode. Batching some tile expansions on that hard route reduced the reloads to 38,528 and took 82.7 s, which also lost to reference A*. The compact disk budget is demonstrated. Comparable latency within a phone-sized memory budget remains unresolved.

```sh
FROSTMAPPER_CACHE_MIB=3072 OMP_NUM_THREADS=4 /tmp/frostmapper-compact \
  tafjordfjella-8m.npy 6251 192 tafjordfjella-compact.fmrc query
python experiments/compare-compact-routing.py \
  tafjordfjella-z15.pmtiles tafjordfjella-compact.fmrc \
  tafjordfjella-extent-index-b32.txt tafjordfjella-compact-b192-workstation.txt
```
