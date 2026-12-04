"""y-levels (long axis, leaf units) of every point a one-axis leaf reads: fan vertices,
interior points, gauge/residual/spoke/look-ahead points, and c0 stencil nodes at
spacing size/2 per axis around each vertex. Largest gap G."""
import sys, itertools, numpy as np
sys.path.insert(0, sys.argv[1])
from model_rect import *
B = Basis(4, 4); worst = 1
for kind in ('x', 'xy'):
    for ls in itertools.product(range(3), repeat=4):
        leaf, parent = config(kind, ls)
        own, par, F = functionals(leaf, parent, B)
        ys = set()
        for P, c, q in own.patches:
            ys.add(q[1])
            for p in P:
                for o in (0, .5, -.5, 1, -1): ys.add(p[1] + o)
        for g in ('S', 'R', 'SP', 'MV', 'MI'):
            for p, _ in F[g]: ys.add(p[1])
        ys = sorted(y for y in ys if 0 <= y <= 1)
        G = max(np.diff(ys)); worst = min(worst, G)
print('smallest largest-gap over configurations: G =', worst, 'leaf units')
# all levels on the 1/16 lattice?
off = 0
for kind in ('x', 'xy'):
    for ls in itertools.product(range(3), repeat=4):
        leaf, parent = config(kind, ls); own, par, F = functionals(leaf, parent, B)
        pts = [q for _, _, q in own.patches] + [p for P, _, _ in own.patches for p in P] + [p for g in ('S','R','SP','MV','MI') for p, _ in F[g]]
        off = max(off, max(abs(16 * p[1] - round(16 * p[1])) for p in pts))
print('max distance of a level from the 1/16 lattice (in 1/16 units):', off)
