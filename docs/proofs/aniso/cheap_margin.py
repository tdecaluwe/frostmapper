"""CHEAP_MARGINS (core/surface_builder.js): per one-axis configuration (per side
in the child's frame, v = 0, u = 1, v = 1, u = 0, its finer vertices: 0 none,
1 the midpoint, 2 the quarters; up to the mirror v -> 1 - v) the least M with
the quartic part's sup <= 1 given: the cheap set's errors <= 1/M (PL: the
parent's 24-point lattice in the child; SP: its spokes; MV: its own vertex
points, the side midpoints among them; X: the 4 points at u = 1/8, 7/8 and
v = 1/4, 3/4), its residual R <= 1 and every side segment midpoint times
EDGE_PEAK (RA) <= 1. Writes cheap_margin.json; the code takes these rounded
up to 0.01 and only those <= 3.4 (CHEAP_MAX). About 20 min on 4 cores."""
import os, sys, json
from multiprocessing import Pool
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import pl_lib
spec = [('PL', 'M'), ('SP', 'M'), ('R', '1'), ('RA', '1'), ('X', 'M'), ('MV', 'M')]
ex = [(0.125, 0.25), (0.125, 0.75), (0.875, 0.25), (0.875, 0.75)]
def f(ls): return ls, pl_lib.margin(ls, spec, ex, steps=24)
if __name__ == '__main__':
    with Pool(4) as p: res = p.map(f, pl_lib.KEYS)
    json.dump({''.join(map(str, l)): m for l, m in res}, open(os.path.join(HERE, 'cheap_margin.json'), 'w'))
    print(json.dumps({''.join(map(str, l)): round(m + 0.005, 2) for l, m in res}))
