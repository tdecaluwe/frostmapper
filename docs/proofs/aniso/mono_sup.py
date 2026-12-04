"""MONO_SUP (core/surface_builder.js, axes()): the sup over the leaf of each
quartic monomial's error (u^4, u^3 v, u^2 v^2, u v^3, v^4, in the leaf's own
units) on a plain fan (no finer neighbour), on a 41 x 41 grid; and its error
at the side midpoints across each axis and at the 24 lattice points (MV, MI).
Prints, per monomial: sup, ex, ey, meas."""
import os, sys, numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from model_rect import *
B = Basis(4, 4)
leaf, parent = config('xy', (0, 0, 0, 0))
own, par, F = functionals(leaf, parent, B)
grid = [(i / 40, j / 40) for i in range(41) for j in range(41)]
def sup(q): return max(abs(own.error(*p) @ q) for p in grid)
def edge(q, axis):
    pts = [(.5, 0), (.5, 1)] if axis == 0 else [(0, .5), (1, .5)]
    return max(abs(own.error(*p) @ q) for p in pts)
def meas(q): return max(abs(r @ q) for _, r in F['MV'] + F['MI'])
for name, q in [('u4', [1, 0, 0, 0, 0]), ('u3v', [0, 1, 0, 0, 0]), ('u2v2', [0, 0, 1, 0, 0]), ('uv3', [0, 0, 0, 1, 0]), ('v4', [0, 0, 0, 0, 1])]:
    q = np.array(q, float)
    print(name, 'sup', round(sup(q), 5), 'ex', round(edge(q, 0), 5), 'ey', round(edge(q, 1), 5), 'meas', round(meas(q), 5))
print(B.terms)
