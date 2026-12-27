# Exact long-distance routing with cached landmark distances

The current terrain graph is generated relative to each leg. Moving a waypoint changes where the grid samples the terrain, so distances cached on that graph cannot be reused across legs. Use a fixed, tiled routing lattice first. Its node IDs, connectivity, interpolation, edge tracing and source terrain versions define one graph. Fix the resolution for a certified result and attach waypoints through explicitly costed connector edges. A finer grid is a new result with its own certificate.

## What to build and cache

1. Decode the versioned smoothed terrain. Generate fixed-grid edges and validate their complete traces, including tile seams. GPU preprocessing can batch the existing terrain work and the independent sampling for these edges. The benchmark leaves shortest-path preprocessing on the CPU.
2. Choose landmarks near opposite sides of the region and across major divides. Candidate landmarks can come from valley or ridge detection, a mesh, or distance-based farthest-point sampling. Landmark placement changes how much work A* does. It never removes an edge from the graph.
3. Compute distance fields from the landmarks using the full fixed graph for that region and metric. Start with the built-in symmetric ski touring, cross-country and hiking presets for regions where repeated planning will amortize the cost. Run one Dijkstra per landmark. A region with a fixed, intentionally isolated boundary can be preprocessed directly. If production routes are allowed to leave and re-enter, a distance table built with a closed boundary can overestimate. Use a table from the wider graph or explicitly relax the exterior, for example by linking all admissible boundary crossings to a common exterior vertex at zero cost. Such a relaxation admits every real path at the same or lower cost.
4. Store landmark distance chunks in the existing tile store and retain them under the routing owner. The experiment uses its MemoryStore interface with one record per 64 × 64 node chunk. The production producer should key records on graph resolution, region and boundary model, landmark set, metric, and terrain dependencies. Publish a versioned manifest only after a consistent set has been built. A change to terrain anywhere in the landmark search can affect a distant record, so invalidation cannot be limited to the changed node chunk. Use the existing persistence and eviction policies for these derived records. Four Float64 distances require 32 bytes per node. Compress only with a lossless representation or explicit error intervals included in the bound.
5. Keep query graph edges at their exact requested costs. Missing or mismatched distance chunks fall back to the geometric bound. Never use a landmark table built with a metric that can make an edge more expensive than the current request. Custom sliders can use a landmark metric known to be edgewise lower, or the geometric bound if no suitable metric exists. The current Traverse cost depends on the two waypoints, so a normal preset table cannot be reused for it. A directed metric would need both incoming and outgoing landmark distances.

## Proof and interactive behavior

For an undirected landmark metric with edge costs bounded above by the active metric, the triangle inequality gives

```text
|distance(landmark, goal) − distance(landmark, node)|
    ≤ distance_in_landmark_metric(node, goal)
    ≤ distance_in_active_metric(node, goal).
```

Taking the maximum over landmarks and the geometric bound preserves admissibility. With complete tables and the same landmark metric at every node, the bounds are also consistent. If tables are missing at some nodes, use A* with reopening, as the prototype does. For an off-grid finish, take the minimum of the bound to each connector vertex plus that connector's exact cost. This remains a lower bound on the actual remaining route.

For interactive planning, start with a valid incumbent route of cost U, if available, and run the certifying query in the background. The current adaptive router could supply a candidate after mapping it to legal edges and rescoring it on the same graph. Pending terrain tiles and exits from the loaded region must remain represented in the search frontier with optimistic lower bounds until they are resolved. With L the smallest remaining lower bound, the optimum is between min(L, U) and U. When L ≥ U the incumbent is optimal. A budget or missing coverage leaves a measured gap or an uncertified result. This does not promise a fixed completion time, and the guarantee concerns the fixed sampled graph. Any display smoothing should be identified separately from the certified path.

Add separator shortcuts only if measurements show that landmark A* still visits too many nodes. Exact shortcuts would store shortest distances between every relevant boundary crossing of each region, including diagonal crossings, and unpack through original edges. Dense boundary tables and preset-specific customization make this a larger cache and build-time commitment than landmarks. A reduced mesh is also useful for proposing the incumbent, provided the certifying search still has access to the rest of the graph.

## Smoothing deltas

A smoothing delta is a storage optimization, independent of the search bound. A reversible scheme can keep the current quantized smoothed height code and encode its signed difference from a deterministic predictor made by quantizing the original DEM sample with that same tile's scale and base. Keep the original source identity and decoding version, smoothing parameters, and halo dependencies. If the source tile is evicted or its ancestor fallback changes, reuse requires reloading the same source or rebuilding the derived tile. Compare cache size and cold-read latency against the existing absolute encoding before choosing the format. The routing experiment doesn't depend on this migration.

## Reproduce

Run `node experiments/routing-landmarks.mjs` on a checkout. The experiment compares straight-line A* and landmark A* against Dijkstra on the same 100 m synthetic lattice and verifies the returned path's cost. Four corner landmarks and alternating ridge openings model a long detour. The fixture deliberately uses a fixed artificial metric and already-decoded data. It does not measure live elevation downloads, IndexedDB, GPU performance, a production-resolution lattice, or a phone.
