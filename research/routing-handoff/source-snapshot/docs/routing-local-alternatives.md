# Can a region retain every route that might win?

An exact regional summary exists for a fixed sampled graph with additive, nonnegative edge costs. A bounded list of representative routes per boundary pair does not suffice in general. This distinction applies even if a terrain mesh identifies every valley, saddle and steep band.

## A bounded list fails with Frostmapper's distance and elevation axes

Turn both steepness controls off. The cost of a terrain path is L + λE, with L its length, E its total absolute elevation change, and λ the elevation slider. Consider one region and one pair of boundary vertices connected by k + 1 alternatives. For i = 0 through k, let

```text
L_i = L₀ + a(k − i)²
E_i = i
```

At λ = 2a(k − i), the difference between candidate j and candidate i is exactly a(j − i)². Thus i is the unique winner at that setting. For a positive slider maximum M, choose a = M/(2k) to fit the entire construction in [0, M]. Interior i values win at strictly positive settings, so the conclusion still holds if the special zero-weight straight-line mode bypasses graph routing. Taking larger k defeats any fixed candidate limit. These are ordinary length/elevation tradeoffs: shorter alternatives spend more total elevation change. Identifying terrain extrema gives no bound on the number of such competing paths.

For a preselected finite set of presets, keeping one winning witness per boundary pair per preset is sufficient. For affine costs, it is also sufficient to keep the lower envelope of the candidate cost functions over the supported parameter range. The family of all nondominated feature vectors can be larger than that envelope.

## Why enumerating every alternative can be expensive

Chain n binary route choices. At step i, use either feature increment (2^i, 0) or (0, 2^i), with any positive common baseline added if desired. All 2^n resulting feature vectors are distinct and their coordinates have the same sum. None dominates another. At equal positive weights they all tie, so this example does not show that 2^n different routes must be returned when any one optimal route is enough.

If the permitted cost assignments are arbitrary per edge, the same chain gives a stronger example. Assign cost 1 to the preferred branch at each step and 2 to its alternative. Each branch sequence becomes uniquely optimal under some cost assignment. An explicit universal route list then needs 2^n entries, although the chain itself has only O(n) edges. This separates the cost of explicit enumeration from the cost of representing alternatives implicitly.

There is also an information limit on exact summaries for unrestricted graphs. Allow a region with k portals linked pairwise through independent hidden corridors. Give each corridor a distance of either 1 or 1.5. Any trip through another portal costs at least 2, so each pair's reported distance reveals its independent bit. Any exact standalone summary for all portal queries requires at least k(k − 1)/2 bits for this family. This is a general-graph lower bound. It does not rule out strong compression for special terrain graphs.

## What an exact summary can retain

A regional portal overlay is exact at a chosen metric if it includes every crossing and uses the exact within-region shortest cost between each ordered pair of portals. Any original route splits at seams into within-region stretches and crossing edges. Replacing each stretch by its corresponding shortcut cannot increase cost. Conversely, expanding every shortcut along its stored witness gives a valid original route of the same cost. This remains true when a route leaves and re-enters a region. Attach waypoints inside regions through exact local searches or explicit connector edges.

There are two ways to keep the summary reusable across costs.

- Compile alternatives into shared minimum and addition operations, as a customizable hierarchy does. Each shortcut computes a minimum over valid ways to cross its region. The winning witness is chosen after the slider settings are known. Keep its original edge inputs or regenerate them from the smoothed terrain. The full graph need not be loaded at once, and the expressions can share subpaths. There is no general guarantee that the compiled index is smaller than the original graph.
- Keep a small set of promising crossings, use a proven lower bound on the unresolved search, and open additional regions as needed. If a feasible candidate costs U and every unresolved possibility has a lower bound at least U, the candidate is optimal. Anything with a lower bound below U remains eligible. A triangulation can propose candidates and region boundaries. Its candidate list alone cannot provide the certificate.

For an affine slider model on a convex parameter cell, there is a useful exact compression test: if the same route is cheapest at every vertex of the cell, it is cheapest throughout the cell. For each competing route the cost difference is affine, so its value at an interior parameter is a convex combination of its values at the vertices. Frostmapper's exponential slope surcharges and slope/elevation interaction are nonlinear, so applying that corner test directly to the full slider model would be unsound.

A graph certificate concerns the fixed sampled terrain graph and its exact edge scorer. To cover finer routes excluded by a coarse mesh, give every unresolved fine region an admissible bound and make its original edges available for refinement.
