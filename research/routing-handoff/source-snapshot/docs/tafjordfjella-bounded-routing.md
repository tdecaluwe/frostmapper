# Bounded-memory exact routing prototype

This native CLI routes between arbitrary longitude/latitude pins on the existing 50 km Tafjordfjella terrain and writes a GPX track. It uses the same 8 m sampled graph and fixed ski-style benchmark metric as the extent-index study. All comparison tolerances and baseline definitions remain the same. This is a single-query-worker Linux prototype. It does not use Frostmapper's full production smoothing and edge sampling, and it has not been deployed to or timed on an iPhone or an Android device.

## Search and storage

The exact shortcut archive is unchanged. Twelve waypoint-independent landmarks add interval bounds at the shared portals. A bound stores a binary64 lower distance and a 16-bit outward rounding offset. Directed rounding gives a lower distance from Dijkstra and an upper distance from its witness path. When the upper offset cannot fit, that component is conservatively unbounded. The triangle inequality makes the maximum interval separation over landmarks admissible. Local finish connectors extend those bounds from the portals to an arbitrary destination. Grouping destination connectors by cost gives an additional bound from their interval envelopes. Taking the minimum across groups keeps all connectors eligible. Taking the maximum of that result, the ordinary landmark bound, and the geometric bound further tightens the estimate. The query allows a label to reopen.

Each route pays one start and one finish connector, so their common minimum costs can be removed from the search and restored at the end. This is a constant shift on every candidate route. A direct route within one block is included when determining that shift, so reduced connector costs stay nonnegative. Removing common endpoint costs prevents a compulsory, extremely expensive edge from erasing meaningful differences between the remaining corridors in binary64 arithmetic. The selected shortcut chain is unpacked and rescored against the original terrain.

Data are paged rather than loaded for the full extent. Portal coordinates come from arithmetic grid IDs, tile geometry is only materialized while its record is decoded, and query labels are allocated in pages only when used. Shortcut records have a configurable LRU limit. Landmark pages have a separate fixed LRU. The underlying height raster is mapped read-only, slope penalties are computed and cached locally, and the process releases mapped terrain pages during reconstruction and between routes. The limit on decoded shortcuts and the limit on decoded landmark pages stay fixed with area. Query labels and the heap can still grow with the search.

The routing index consists of 379,481,193 bytes of exact shortcuts and 52,565,112 bytes of landmark intervals and heights. The combined **432,046,305 bytes (412.0 MiB)** are **50.12% smaller** than the source PMTiles extract. The CLI additionally reads the 156,300,132-byte sampled height raster, which is the common terrain input for both benchmark solvers. The CLI does not need the original PMTiles file at query time. If another app keeps that file too, the raster is extra storage.

## Full-grid verification

All 12 unrelated start/end queries matched the fine-grid minimum cost within the relative tolerance of 1e-10. Every indexed route was reconstructed and rescored. Both cache configurations expanded **3,384,629 nodes** including local work, versus **163,148,562** for fine-grid A*. The aggregate reduction was **97.93%** and the mean per-route reduction was **93.64%**.

| Full 50 km workload | Query total | Whole process peak RSS | Decoded shortcut cache |
|---|---:|---:|---:|
| Fine-grid A* reference | 151.81 s | Not measured | — |
| Paged index | 11.61 s | 196.3 MiB | 48 MiB |
| Paged index after requesting file-cache eviction | 24.00 s | 178.1 MiB | 24 MiB |

The colder test used one query worker under a 420 MiB virtual address-space limit and requested eviction of the input files through POSIX fadvise. The operating system controls whether it grants that request. Adding its 0.51 s index open to the 24.00 s queries still gives **83.9% lower elapsed time** than the reference. The 48 MiB cache run was **92.4% faster**. These are desktop Linux timings with memory constraints, independent of phone CPU, storage and browser behavior. They exclude the offline build. The exact shortcut archive took 260.2 s in the previous experiment and the 12 landmark computations took about 40.8 s here. The build used a larger workstation cache and is not a handset operation.

## Coverage scaling

With identical coordinates and cache limits, the 25 km crop and full 50 km extent produced **byte-identical GPX files** and the same cost of 17,045.1216522. The grid grew from 3,073² to 6,251² nodes, or **4.14× the area at the same spacing**. Process RSS for that route grew from **48.6 to 54.4 MiB**, about 12%. The full workloads had different endpoints and longer routes in the larger area. Their respective peaks were 117.5 and 196.3 MiB. This demonstrates sublinear peak growth on the measured workloads. There is no constant-memory guarantee for arbitrarily difficult routes.

## Run

```sh
g++ -O3 -march=native -fopenmp -std=c++17 experiments/routing-compact-index.cpp -lzstd -o /tmp/frostmapper-route
FROSTMAPPER_CACHE_MIB=48 FROSTMAPPER_PORTAL_BOUNDS=tafjordfjella-portal-landmarks.dat \
  /tmp/frostmapper-route tafjordfjella-8m.npy 6251 192 tafjordfjella-compact-b192.fmrc \
  route 7.58716970 61.98385556 7.80624397 61.94358414 result.gpx
```

The raster's companion JSON supplies the projected grid origin and spacing. Waypoints snap to grid nodes. Use the matching terrain, shortcut archive, and landmark file for this fixed metric. The sample command's geographic pins produced a valid 1,586-point GPX track. To reproduce the workload timings, use `query` in place of `route ...`, and compare the raw log with the full-extent A* reference using `compare-compact-routing.py --extra-index tafjordfjella-portal-landmarks.dat`.

The independent crop reference also matched all 12 crop queries. The indexed time was 3.00 s versus 34.56 s for fine-grid A*. On the full dataset, the separately exported 14.67 km GPX track has 1,586 finite points, valid snapped endpoints, and no step longer than 12 m in the lattice.
