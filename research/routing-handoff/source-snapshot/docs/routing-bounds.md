# Cached terrain bounds for routing

Each smoothed elevation tile can also store a 3 KiB routing summary in its existing tile record. Each 16 × 16 pixel block stores its minimum grade and, when all pixels have the same finite height and grade, those two values. The first route that uses a legacy tile adds the summary under the same tile lock. The summary is built from the decoded, quantized tile that the router actually reads. This is one CPU pass over data already available after GPU or CPU terrain generation, with no additional GPU dispatch or readback. Route changes can reuse the summary because it does not contain preset weights or waypoints.

## What the search can prove

For a segment, the enclosing blocks include every pixel that could contribute to its bilinear samples. A bilinear interpolation is a convex combination, so none of its grades can be below the minimum of those blocks. If a tile is missing or the rectangle is too large to inspect cheaply, the router uses the existing sampler.

For the non-Traverse profiles, let *d* be segment length, *Δz* the absolute endpoint height difference, *w* the nonnegative elevation weight, and *s* the terrain surcharge at the minimum grade. Then the edge cost is at least

```text
(d + w × Δz) × (1 + s)
```

The distances sum to *d*, the sum of absolute sampled height changes is at least *Δz*, the terrain surcharge is monotone, and the track steepness surcharge is nonnegative. The router skips a trace only when this lower bound makes the edge a strict loser against an already discovered path to the same node, with a margin for floating-point rounding. When the enclosing blocks all agree on height and grade, every sample has those values and the router can evaluate the cost directly. Traverse still samples its height-relative cost.

For non-Traverse profiles the A* heuristic is straight-line distance plus *w* times net elevation change to the finish. Both obey the triangle inequality and together are bounded by every edge cost, so a settled goal is optimal on that search graph, within floating-point precision. Traverse uses zero as its cost heuristic, with a distance lower bound for ties.

If the goal settles before A* reaches any boundary, no cheaper route can leave that grid on the same lattice with fixed DEM samples and edge availability. Every such route would first cross a boundary node whose best in-grid prefix plus admissible remaining cost was below the goal cost, so A* would have settled it first. If a boundary does settle first, the search can widen. The pass, node and tile budgets can end widening before this condition holds.

These results concern the sampled graph and its edge cost. The coarse and fine grids can use different DEM resolutions, fine routing searches a band about a coarse candidate, and final path smoothing can change costs. The planner does not certify a globally best continuous route or a finest-resolution optimum outside the searched band. A feature mesh can propose paths for a future search, but dropping areas solely because a mesh labels them as ridges or walls would lose the sampled-graph guarantee.
