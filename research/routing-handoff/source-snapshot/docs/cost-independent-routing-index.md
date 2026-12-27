# Cost-independent routing index

Use **Customizable Contraction Hierarchies (CCH)** on a fixed routing graph. The immutable index is an elimination order and the extra arcs and lower triangles that this order creates. Order spatially with nested dissection. Eliminate interior vertices first, then separators shared by several regions. The same index works for arbitrary nonnegative, directed edge costs, including zero-cost edges and temporary closures represented by infinity. The index must be rebuilt or extended when the underlying graph gains edges or changes node connectivity.

## What a region stores

- The original node IDs, arcs, and cross-region arcs. The region partition can be independent of elevation tile boundaries. Keep diagonal crossings and edges in both directions when they exist.
- The separator tree, elimination ranks, and upward arc identifiers. For each lower triangle, identify the two arcs through the eliminated vertex and the arc they can update. A production representation should use packed arrays and can derive triangle lists from ordered adjacency when this saves memory.
- Separately, temporary or cached customized forward and reverse weights and unpacking witnesses. Key those by the graph and terrain versions and the active edge metric. Unchanged weights can serve many waypoint edits. For arbitrary sliders, customization recomputes weights, and a changed tile can affect its enclosing separators. Traverse can customize with a waypoint-specific metric if its edge costs use the same graph.
- Optionally, metric lower-bound tables for region boundary vertices. These can be shared across an explicit family of slider settings, as described below.

A real waypoint can be attached through a small set of explicitly scored connector edges. Start the upward searches with the connector costs and retain their witnesses. If the route graph can legally go outside loaded regions, keep a lower bound on all unresolved exits and postpone certification until none can improve the candidate. A closure changes only weights. Newly discovered edges are topology changes. GPU edge scoring and independent lower triangles at a given separator-tree level are candidates for batching. The prototype is CPU-only.

## Exactness for arbitrary weights

When eliminating vertex v, connect every pair of its remaining neighbors. For an arc a→b, relax its weight with a→v plus v→b, keeping the winning witness. Process vertices low to high. Induction gives each shortcut the cheapest original path whose internal vertices have lower ranks than both endpoints. Each finite shortcut expands back into genuine original arcs with the same total weight.

Take a shortest simple original path. If an internal vertex has rank lower than both neighbors, replace that two-arc subpath by its shortcut. This never increases cost. Repeating leaves a path that rises in rank and then falls. The two upward searches, one from each end and one using reverse costs, recover the cheapest such meeting. Thus the answer cannot be above the original optimum. Unpacking proves it cannot be below that optimum. This proof requires that every fill arc be retained even when some preset would make it unnecessary.

## Reusing numerical lower bounds across sliders

The topology proof makes no assumption about what an edge costs. A meaningful numerical bound needs some assumption. If a permitted metric can assign zero to every arc, every universally positive bound would be invalid.

For Frostmapper, form a vector of nonnegative additive edge features, such as length, total vertical change and exposure above slope thresholds. Keep length and vertical change as separate channels. Encode terrain exposure as distance or vertical change times the fraction contributed by samples above each threshold. Frostmapper's terrain surcharge uses a trapezoid average of the two sampled grades per trace interval, so use the same half weights in these features. Build an analogous distance-weighted feature for each threshold of absolute track grade. A staircase approximation to each monotone surcharge from below turns slider settings into nonnegative coefficients on those features. If threshold t_i has surcharge s_i, use the increment s_i minus s_(i-1) as the coefficient on exposure at or above t_i, with zero as the initial surcharge. Include the vertical exposure channels with the elevation weight to account for the existing slope multiplier on elevation cost. The resulting dot product is no greater than the actual traced edge cost. Refine or coarsen the thresholds to trade storage for tightness. Skip this particular bound for Traverse unless a separate lower model is derived.

For each region and ordered pair of portals, store local shortest-path distances for a few anchor coefficient vectors, plus the unit vector of each feature. For current lower coefficients w and an anchor a, scale a by the largest nonnegative lambda such that lambda times a is componentwise at most w. For any in-region path, the following is a lower bound on its current cost.

```text
lambda × shortest_distance_under_anchor
  + sum_i (w_i − lambda × a_i) × shortest_distance_under_unit_feature_i
```

Each term is bounded by the corresponding cost of the same path. The maximizing paths for the terms can differ without invalidating the sum. Take the maximum over anchors. Include distance in some anchors with slope exposure so the bound accounts for a tradeoff between going over and going around a wall. Optimistic values should be rounded downward on serialization and evaluation if a strict numerical certificate is required.

Use these local bounds on an overlay with all directional cross-region edges. Any original path decomposes into within-region stretches and seam edges, preserving its portal sequence. This makes the overlay's shortest optimistic path a global lower bound, even if the real route exits a block and re-enters. A selected optimistic shortcut can be replaced with its exact local distance and witness. When a shortest overlay candidate is fully validated, its cost is both an incumbent and a lower bound, so it is optimal. Dense portal tables and repeated validation can be expensive. Use the bound to guide or certify a sparse search. Do not infer from its tightness that a dense overlay will be faster.

## Prototype results

Run `node experiments/routing-regions.mjs`. The 48 × 32 fixture uses a fixed eight-connected grid, 24 regions, and two soft walls with openings on opposite sides. Its cost vectors are illustrative and use integer features. The program checks the lower bound, exact minimum cost, and reconstruction against original-graph Dijkstra on 45 queries, including asymmetric costs, zero costs, and a closure.

- Wall-sensitive query: endpoint bound 92, regional lower bound 242, and exact cost 242.
- Heavier out-of-anchor query: endpoint bound 98, regional lower bound 356, and exact cost 356.
- For the wall-sensitive query the customized hierarchy examined 6,199 upward arcs versus 11,507 edge scans for original-graph Dijkstra. This excludes customization and is a work count, not an end-to-end speed benchmark. The hierarchy has 28,912 arcs and 382,521 lower triangles. Naively customizing all of them is noticeable.
- The dense optimistic overlay examined 27,936 arcs plus 2,940 local edge scans for that same query, despite the tight bound. Its portal matrices held 90,860 numerical entries across seven metrics, about 710 KiB at Float64 before indexing. These results favor a sparse hierarchy for repeat queries and selective use of regional bounds.

These are synthetic results. The production decision depends on the cost of creating the fixed grid, fill growth at real terrain resolutions, metric customization latency during slider changes, and how many queries reuse each customized metric.
