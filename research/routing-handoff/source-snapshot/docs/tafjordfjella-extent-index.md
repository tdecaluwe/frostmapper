# Waypoint-independent Tafjordfjella index

This prototype builds one exact shortcut overlay on the entire 6,251 × 6,251 terrain grid before reading any query waypoint. It uses the same terrain and ski-style edge scorer as the quantized-bound experiment. The terrain comes from the real 50 km Tafjordfjella extract at nominal 8 m spacing. The scorer is the benchmark approximation, without the production app's full smoothing and traced sampling.

## Construction

Partition the grid into overlapping rectangles that share the vertices on their seams. Keep every perimeter vertex as a portal. A 32-interval block has up to 128 portals. Every horizontal, vertical, or diagonal fine edge is covered by at least one rectangle.

Subdivide each block recursively at an integer row or column. In a parent rectangle, join the two child shortcut graphs on every shared vertex. Eliminate the internal separator vertices with min-plus relaxations. Keep the arcs between outer portals. The arcs need not be an all-pairs closure through other outer portals, since those portal vertices stay explicit in the query graph.

For an arbitrary start or finish, run an exact local search inside its block to connect that pin to all local portals. A pin already on a separator enters the overlay directly. Include the direct local route when both pins are in the same block. Search the joined overlay and recreate each winning shortcut with a local fine-grid search. Verify the summed cost of the unpacked edges against the reported overlay cost. Node counts include both local pin searches and reconstruction, plus any indexed-search fallback.

## Why this preserves the minimum

Eliminating an internal vertex replaces each two-edge traversal through it with a shortcut of the same cost or less, while leaving a genuine witness for every finite shortcut. By induction, all routes between surviving vertices have an equally cheap representation. Every original path between pins decomposes into local paths between shared portals, plus its local start and finish stretches. Conversely, every overlay path can be expanded into an original path of equal cost. These two inequalities give equality of the minima. A route can leave and re-enter a block any number of times without invalidating the proof. It applies to the sampled graph and fixed cost metric, within the benchmark's relative floating-point tolerance of 1e-10.

The preparation has no dependence on endpoints. The prototype uses dense in-memory shortcut matrices and does not yet persist or compress them. Its weights are specific to the chosen cost metric. A changed slider setting requires new shortcut weights even though the block boundaries and elimination order remain reusable.

## Reproduce

```sh
g++ -O3 -march=native -fopenmp -std=c++17 experiments/routing-extent-index.cpp -o /tmp/frostmapper-extent
OMP_NUM_THREADS=4 /tmp/frostmapper-extent tafjordfjella-8m.npy 6251 32
```

The full run uses twelve distinct start/goal pairs. Six cover long crossings and six cover shorter legs. A separate 257 × 257 crop test exercised 36 deterministic pseudo-random pairs and seven special cases including a zero-length route, shared corners, an exact boundary crossing, and partial edge blocks.

To run the crop checks using the same source terrain:

```sh
python -c 'import numpy as np; h=np.load("tafjordfjella-8m.npy",mmap_mode="r"); np.save("/tmp/frostmapper-routing-grid-smoke.npy",np.array(h[2500:2757,2500:2757]))'
OMP_NUM_THREADS=2 /tmp/frostmapper-extent /tmp/frostmapper-routing-grid-smoke.npy 257 31 check
```

The reference uses label-setting A* with the consistent geometric/elevation bound. It rejects any material improvement discovered after settlement. This avoids counting repeated expansions caused solely by floating-point noise on extreme cost plateaus. The indexed search charges its local searches and any fallback work to the same query.

## Full-extent result

All twelve queries matched the reference minimum cost, and unpacking was verified on every route. Starts and destinations were distinct across routes. The same prebuilt index served all twelve.

| Metric | Fine-grid A* | Extent index |
|---|---:|---:|
| Query node visits | 163,148,562 | 12,517,597 |
| Query time, all twelve | 151.81 s | 50.07 s |
| One-time shortcut construction | — | 34.04 s |
| Total time including shortcut construction | 151.81 s | 84.11 s |

The mean per-pair reduction in node visits was 91.26%. The aggregate reduction was 92.33%. Both count start and finish connectors and all unpacking searches. Shortcut data occupied 4.66 GiB before other runtime memory. Reference and indexed times exclude common terrain initialization. This is a workstation prototype of the routing index, with no measured phone performance and no integration into Frostmapper's live planner.
