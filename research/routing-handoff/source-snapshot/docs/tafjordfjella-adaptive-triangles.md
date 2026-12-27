# Adaptive triangle routing benchmark

This prototype uses the same 6,251 × 6,251 Tafjordfjella elevation raster and the same symmetric edge scorer as the portal benchmark. Both searches use the original eight grid neighbors and the same twelve start and destination pairs.

## Mesh and lower bound

Start each 64 × 64 block with two right triangles. Split a triangle into four when the range of its elevation residuals exceeds twice the height tolerance, or its sampled terrain grade range exceeds the grade tolerance. The elevation range can be centered by shifting the fitted plane. Grade comes from the same finite difference stencil used by the exact scorer. Each final triangle stores its outward-rounded residual and grade ranges. A block boundary and an internal diagonal use the same deterministic ownership rule.

The archive stores the subdivision tree, per-triangle ranges, and one record per adjacent triangle pair. The record stores downward-quantized minima of the smaller endpoint grade, the larger endpoint grade, and the absolute elevation change over all original edges crossing between those triangles. A route can enter or leave anywhere in the triangle. No portal-pair matrix is stored. Records are compressed in independent 1 MiB Zstandard chunks.

The alternative archive layout groups the same mesh into 4,096 × 4,096 sample tiles. A directory indexes independent records by tile. Each triangle's geometry follows from the tile origin, root-triangle orientation, and a preorder split tree. Vertex coordinates and a representative center therefore cost zero bytes. The repacker renumbers triangles in tile order and writes each crossing once, including seams between tiles. The prototype query still reads the full mesh for its reverse search.

For a fine edge of length \(d\), absolute elevation change \(v\), terrain penalty \(s\), track penalty \(t\), and elevation weight \(w\), the scorer is \((d+wv)(1+s)+dt\). The octile distance plus weighted endpoint elevation change already lower-bounds the sum of \(d+wv\) along any route. The remaining terms, \((d+wv)s+dt\), increase with the grade inputs. The stored minima therefore lower-bound this surcharge for every crossing. The calculation uses 8 m as the minimum crossing length and the diagonal length as the maximum denominator for track grade.

A reverse search in the mesh gives the cheapest possible remaining crossing surcharge for each triangle, relaxing the cost of travel within triangles. Add that surcharge to the octile and elevation lower bound for A* on the original grid. Every fine-grid route projects to a walk in the mesh, so the added bound cannot exceed its actual crossing surcharge. Quantization and summation round conservatively. The exact grid search can reopen labels and reconstructs and rescores its result. The mesh takes its penalty weights at query time.

## Reproduce

Build the programs with the same flags.

```sh
g++ -O3 -march=native -fopenmp -std=c++17 experiments/routing-adaptive-triangles.cpp -lzstd -o /tmp/fm-triangle
g++ -O3 -march=native -fopenmp -std=c++17 experiments/routing-compact-index.cpp -lzstd -o /tmp/fm-triangle-portal
```

Build and query the two measured meshes. Grade tolerances are percentage points.

```sh
OMP_NUM_THREADS=1 /tmp/fm-triangle tafjordfjella-8m.npy 6251 64 coarse.mesh build 24 100
OMP_NUM_THREADS=1 /tmp/fm-triangle tafjordfjella-8m.npy 6251 64 moderate.mesh build 8 30
OMP_NUM_THREADS=1 /tmp/fm-triangle tafjordfjella-8m.npy 6251 64 coarse.mesh query
OMP_NUM_THREADS=1 /tmp/fm-triangle tafjordfjella-8m.npy 6251 64 moderate.mesh query
/tmp/fm-triangle tafjordfjella-8m.npy 6251 64 coarse.mesh tile coarse-4096.mesh 4096
/tmp/fm-triangle tafjordfjella-8m.npy 6251 64 moderate.mesh tile moderate-4096.mesh 4096
```

For the portal comparison, use the compressed archive and landmark sidecar from the previous benchmark and set the decoded shortcut cache to 48 MiB for warm runs or 24 MiB for colder runs. All queries use one worker.

## Archive size and preprocessing

These are measurements on the Linux prototype. Index sizes exclude the common 149 MiB elevation raster. Time includes opening the raster, building the data, compressing it, and writing the archive. Portal preparation used four workers for shortcut construction and one worker for the landmark pass. Mesh preparation used one worker. The rebuilt portal shortcut archive matched the existing shortcut archive byte for byte.

| Measurement | Portal shortcuts and landmarks | Coarse mesh, ±24 m / 100 pp | Finer mesh, ±8 m / 30 pp |
|---|---:|---:|---:|
| Triangles | — | 935,019 | 6,117,333 |
| Index, original layout | 165.57 MiB | 40.36 MiB | 255.33 MiB |
| Index, 4,096-sample tiles | — | 37.18 MiB | 234.31 MiB |
| Preprocessing, original layout | 424.3 s | 9.33 s | 46.94 s |
| Preprocessing peak RSS | 1.97 GiB | 665 MiB | 1.84 GiB |
| Additional 4,096 tile repack | — | 3.22 s | 21.58 s |
| Tile repack peak RSS | — | 173 MiB | 989 MiB |

The 4,096 layout produced four archive tiles. It reduced storage by **7.88%** for the coarse mesh and **8.23%** for the finer mesh. The coarse result consists of **0.21 MiB of split trees**, **11.49 MiB of triangle bounds**, and **25.48 MiB of crossing records**. A round-trip check verified the triangle membership of all 39,075,001 original grid points and every crossing on both meshes.

## Query measurements

Query time includes process startup, opening or loading the index, all twelve searches, and reconstructing and verifying the routes. The triangle runs include a destination-specific reverse search on the mesh before each fine-grid search. The full batches used the original archive layout. The different programs used separate pinned cores and some runs overlapped, so the warm and eviction-request runs should be read as measured configurations. Each warm run read the input files to prime the OS page cache first. The eviction-request runs used `POSIX_FADV_DONTNEED` and the portal router's smaller decoded shortcut cache.

| Measurement | Portal shortcuts and landmarks | Coarse mesh | Finer mesh |
|---|---:|---:|---:|
| Warm batch | 15.22 s | 316.01 s | 394.15 s |
| Warm query peak RSS | 71.8 MiB | 1.11 GiB | 1.76 GiB |
| Eviction-request batch | 18.05 s | 237.71 s | 347.86 s |
| Eviction-request query peak RSS | 48.3 MiB | 1.11 GiB | 1.76 GiB |
| Expanded nodes, all routes | 3,384,681 | 163,148,083 | 162,808,271 |
| Part of warm batch spent in the reverse mesh search | — | 16.29 s | 102.89 s |

The original fine-grid reference expanded 163,148,562 nodes. The coarse mesh pruned 479 of those expansions, while the finer mesh pruned 0.21%. The portal count includes its search and local path reconstruction. The fine mesh gives up the surcharge of travel inside a triangle. That permitted a cheap contracted walk through areas whose fine-grid costs still had to be explored. The finer mesh also increased the time spent computing a coarse bound for each destination.

All twelve routes in each of the six full batches matched the fine-grid reference at a relative cost tolerance of 1e-10. Both layouts also returned identical costs and expanded the same number of nodes on the tested short real-terrain route. A separate small-terrain check exercised an alternate profile with nonzero track steepness penalties and matched all twelve reference costs.

## Bidirectional fine-grid search

The original coarse-mesh query allocated a 21-byte record per cell in every touched fine page. At 38,346 pages of 1,024 cells, the records alone took 786 MiB. The mapped raster, reverse mesh graph, and queue added to that. The coarse mesh saved only 479 expansions relative to plain fine-grid A*. Its small archive therefore had little effect on the work or process memory of a query.

The `bidir` mode uses two exact fine-grid searches. Each direction keeps nine bytes per cell for distance and predecessor, allocated in fine pages as needed. A separate terrain cache caps decoded heights and slope penalties at roughly 48 MiB. It reads elevation windows with a one-sample halo. A radix queue uses the monotone binary64 distance keys of Dijkstra. When the sum of the two smallest unsettled distances reaches the cost of the best complete witness, the search can finish. If a mesh is supplied, either direction can discard an expansion when its admissible lower bound exceeds that witnessed cost. The route is reconstructed and rescored on the original grid.

```sh
OMP_NUM_THREADS=1 /tmp/fm-triangle tafjordfjella-8m.npy 6251 64 coarse-4096.mesh bidir
OMP_NUM_THREADS=1 /tmp/fm-triangle tafjordfjella-8m.npy 6251 64 - bidir
OMP_NUM_THREADS=1 /tmp/fm-triangle tafjordfjella-8m.npy 6251 64 - bidir-mapped
```

The paged bidirectional implementation completed the twelve-route benchmark in **135.31 s and 559 MiB peak RSS** with the coarse mesh and **97.99 s and 436 MiB peak RSS** with the raster alone. Both runs processed the same **82,263,187** grid states. Computing the mesh bounds took **35.33 s** and removed zero expansions from the batch. The paged terrain cache keeps only the recently read windows resident. The faster mapped option uses an elevation file mapping and completed the same raster-only batch in **70.21 s at 579 MiB peak RSS**. All three runs matched all twelve reference costs at a relative tolerance of 1e-10.
