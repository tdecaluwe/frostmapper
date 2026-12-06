# delta_j (Taylor-L1 remainder weights, remainder.py's) over all 171 configurations x stencils c0, c1, c2.
# |l_j(R)| <= delta_j K5 h^5 for every functional a leaf reads; delta_T for the true error.
import sys, json, itertools, numpy as np
import os; sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'aniso'))
from model import *
class Sampler:
    def __init__(self): self.idx = {}; self.frozen = False; self.n = 0
    def value(self, x, y):
        k = (round(x, 12), round(y, 12))
        if not self.frozen:
            self.idx.setdefault(k, len(self.idx)); return np.zeros(1)
        v = np.zeros(self.n); v[self.idx[k]] = 1; return v
C = (.5, .5)
worst = {}; wT = 0
STENCILS['o1'] = ([0, .5, 1, 1.5, 2], [-25 / 6, 8, -6, 8 / 3, -1 / 2]); STENCILS['o2'] = ([0, -.5, -1, -1.5, -2], [25 / 6, -8, 6, -8 / 3, 1 / 2])
for st in ['o1', 'o2']:
  for ls in itertools.product(range(3), repeat=4):
    for ps in itertools.product(range(2), repeat=2):
        mirror = ((ls[3], ls[2], ls[1], ls[0]), (ps[1], ps[0]))
        if mirror < (ls, ps): continue
        leaf, parent = config(ls, ps)
        s = Sampler(); leaf_functionals(leaf, parent, s, st); s.frozen = True; s.n = len(s.idx)
        own, par, F = leaf_functionals(leaf, parent, s, st)
        pts = np.zeros((s.n, 2))
        for k, i in s.idx.items(): pts[i] = k
        rad = (np.abs(pts[:, 0] - C[0]) + np.abs(pts[:, 1] - C[1])) ** 5 / 120
        reach = (np.abs(pts - C).sum(1)).max()
        d = {g: max(float(np.abs(r) @ rad) for p, r in F[g]) for g in F if F[g]}
        dT = 0
        for (P, c, _) in own.patches:
            for i in range(21):
                for j in range(21 - i):
                    l = np.array([i, j, 20 - i - j]) / 20
                    x = l @ np.array(P)
                    row = -evaluate(c, *l)
                    dT = max(dT, (abs(x[0] - C[0]) + abs(x[1] - C[1])) ** 5 / 120 + np.abs(row) @ rad)
        for g, v in d.items():
            if v > worst.get(g, (0,))[0]: worst[g] = (v, st, ls, ps)
        if dT > wT: wT = dT; wTc = (st, ls, ps)
        wr = max(wr, reach) if 'wr' in dir() else reach
print('worst delta per group:', json.dumps({g: [round(v[0], 4), v[1], v[2], v[3]] for g, v in worst.items()}))
print('worst delta_T', round(wT, 4), wTc, ' reach', wr)
