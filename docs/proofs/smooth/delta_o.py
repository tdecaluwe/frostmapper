# Remainder weights: (1) Taylor-L1 at the best centre c (rigorous for any c), (2) pure quintic (exact sup over
# homogeneous quintics with |d^5 f| <= K: a lower bound for the C(K5) sup).
import sys, itertools, numpy as np
from math import factorial as fa
import os; sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'aniso'))
from model import *
class Sampler:
    def __init__(self): self.idx = {}; self.frozen = False; self.n = 0
    def value(self, x, y):
        k = (round(x, 12), round(y, 12))
        if not self.frozen:
            self.idx.setdefault(k, len(self.idx)); return np.zeros(1)
        v = np.zeros(self.n); v[self.idx[k]] = 1; return v
STENCILS['o1'] = ([0, .5, 1, 1.5, 2], [-25 / 6, 8, -6, 8 / 3, -1 / 2])
st = sys.argv[1] if len(sys.argv) > 1 else 'c0'
leaf, parent = config((0, 0, 0, 0), (0, 0))
s = Sampler(); leaf_functionals(leaf, parent, s, st); s.frozen = True; s.n = len(s.idx)
own, par, F = leaf_functionals(leaf, parent, s, st)
pts = np.zeros((s.n, 2))
for k, i in s.idx.items(): pts[i] = k
def taylor(c):
    rad = (np.abs(pts[:, 0] - c[0]) + np.abs(pts[:, 1] - c[1])) ** 5 / 120
    return {g: max(float(np.abs(r) @ rad) for p, r in F[g]) for g in F if F[g]}
best = {}
for cx in np.linspace(0, 2, 21):
    for cy in np.linspace(0, 2, 21):
        for g, v in taylor((cx, cy)).items():
            if v < best.get(g, (9e9,))[0]: best[g] = (v, cx, cy)
print('Taylor-L1 at the leaf centre:', {g: round(v, 4) for g, v in taylor((.5, .5)).items()})
print('Taylor-L1 at the best centre per group:', {g: (round(v[0], 4), v[1], v[2]) for g, v in best.items()})
# quintic: value of x^a y^b / (a! b!) at the points
Q = np.array([[pts[i, 0] ** a * pts[i, 1] ** (5 - a) / (fa(a) * fa(5 - a)) for a in range(6)] for i in range(s.n)])
q5 = {g: max(float(np.abs(r @ Q).sum()) for p, r in F[g]) for g in F if F[g]}
print('pure quintic sup:', {g: round(v, 5) for g, v in q5.items()})
dT5 = 0
for (P, c, _) in own.patches:
    for i in range(41):
        for j in range(41 - i):
            l = np.array([i, j, 40 - i - j]) / 40
            x = l @ np.array(P)
            row = -evaluate(c, *l)
            tv = np.array([x[0] ** a * x[1] ** (5 - a) / (fa(a) * fa(5 - a)) for a in range(6)])
            dT5 = max(dT5, float(np.abs(tv + row @ Q).sum()))
print('pure quintic true-error sup dT5:', round(dT5, 6))
