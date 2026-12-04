# Cost model (COST_QUAD, COST_ONE)

`cheapest()` in `core/surface_builder.js` charges a split by the field evaluations
of its children: COST_QUAD per child of a split in both axes, COST_ONE per child
of a split in one. Both are fit by weighted least squares (weight 1/evaluations)
to whole builds: evaluations ≈ COST_QUAD · q + COST_ONE · o, where q is the number
of quad children (4 per XY split, plus the root) and o the number of one-axis
children (2 per X or Y split). The builds use the final acceptance (the cheap set
with its 24-point fallback) and a ratio axis rule (the cost model was fit before
the rule it feeds), and two isotropic builds pin COST_QUAD.

| build (stress field, τ) | q | o | evaluations | fit |
|---|---:|---:|---:|---:|
| periodic .001 | 257 | 470 | 10734 | 9291 |
| steep .001 | 865 | 3278 | 56895 | 54075 |
| osc2 .003 | 77965 | 31478 | 1308931 | 1324548 |
| ridge .001 | 805 | 1960 | 39411 | 35660 |
| logsing .001 | 1217 | 290 | 18434 | 17968 |
| lowsing .0001 | 3225 | 784 | 45283 | 47824 |
| osc2 .003, isotropic | 87297 | 0 | 1020068 | 1009181 |
| periodic .001, isotropic | 1197 | 0 | 13776 | 13838 |

Result: COST_QUAD = 11.56, COST_ONE = 13.45 (a one-axis child costs 1.16 quad
children; with the 24-point check alone the fit was 20.4 against 11.1, 1.84×). Per leaf, measured
directly: a one-axis leaf takes about 7.5 new evaluations, a quad leaf 7.5 to 12.
Most of a one-axis child's checks are hits in the sampler's cache: the
parent's lattice in it was read by the parent's `axes()`.

The model only ranks the choices; certification does not depend on it.
