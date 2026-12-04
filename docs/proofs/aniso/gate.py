"""Split side of the one-axis family: the largest gauge (parent's plain-fan error at the
leaf's surplus points) a quartic can have with the leaf's own error sup <= 1 (grid of
the leaf: an upper bound up to the grid's resolution). Also the largest spokes and
residual relative to e (EDGE_PEAK by construction)."""
import os, sys, itertools, numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from model_rect import *
from certify import lp_max
B = Basis(4, 4)
for kind in ['xy', 'x']:
    worst = 0
    for ls in itertools.product(range(3), repeat=4):
        leaf, parent = config(kind, ls)
        own, par, F = functionals(leaf, parent, B)
        G = np.array([own.error(i / 48, j / 48) for i in range(49) for j in range(49)])
        G = G[[g is not None for g in G]]
        A = np.array(list(G), float); b = np.ones(len(A))
        m = max(lp_max(r, A, b)[0] for _, r in F['S'])
        worst = max(worst, m)
    print(kind, 'max gauge / e over configurations:', round(worst, 3))
