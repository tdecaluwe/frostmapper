# Certified remainder weights by Sard's kernel theorem (a tighter bound than Taylor-L1).
# For l(f) = sum_k w_k f(x_k) exact on total degree <= 4, expand f in x then y about c:
#   f(x,y) = T4 + int_{cx}^{x} (x-s)^4/4! f_50(s,y) ds
#                + sum_{i=0}^{4} (x-cx)^i/i! int_{cy}^{y} (y-t)^{4-i}/(4-i)! f_{i,5-i}(cx,t) dt
# so l(f) = sum_rows int H_row(s) f_50(s,row) ds + sum_i int G_i(t) f_{i,5-i}(cx,t) dt, and
#   |l(f)| <= K (sum_rows |H_row|_1 + sum_i |G_i|_1)      (|f_ab| <= K for a+b = 5).
# The kernels are signed sums: nodes on one row (or on the line x = cx) cancel. Either
# order (x then y, or y then x) and any centre c give a valid bound; the least is taken.
import sys, itertools, numpy as np
from math import factorial as fa
import os; sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'aniso'))
from model import *
STENCILS['o1'] = ([0, .5, 1, 1.5, 2], [-25 / 6, 8, -6, 8 / 3, -1 / 2])
STENCILS['o2'] = ([0, -.5, -1, -1.5, -2], [25 / 6, -8, 6, -8 / 3, 1 / 2])
class Sampler:
    def __init__(self): self.idx = {}; self.frozen = False; self.n = 0
    def value(self, x, y):
        k = (round(x, 12), round(y, 12))
        if not self.frozen:
            self.idx.setdefault(k, len(self.idx)); return np.zeros(1)
        v = np.zeros(self.n); v[self.idx[k]] = 1; return v
M = 4000
GX, GW = np.polynomial.legendre.leggauss(8)
def l1_line(nodes, c, p, sub=24):
    """int |sum_k w_k sgn(x_k - c) (x_k - s)^p/p! 1[s between c and x_k]| ds."""
    nodes = [(x, w) for x, w in nodes if abs(w) > 1e-15 and abs(x - c) > 1e-15]
    if not nodes: return 0.
    X = np.array([x for x, _ in nodes]); W = np.array([w for _, w in nodes])
    bps = np.unique(np.concatenate([[c], X]))
    S, SW = [], []
    for a, b in zip(bps[:-1], bps[1:]):
        e = np.linspace(a, b, sub + 1)
        m = ((e[:-1] + e[1:]) / 2)[:, None] + ((e[1:] - e[:-1]) / 2)[:, None] * GX[None, :]
        S.append(m.ravel()); SW.append((((e[1:] - e[:-1]) / 2)[:, None] * GW[None, :]).ravel())
    S = np.concatenate(S); SW = np.concatenate(SW)
    inside = (S[None, :] >= np.minimum(c, X)[:, None]) & (S[None, :] <= np.maximum(c, X)[:, None])
    K = np.where(inside, (W * np.sign(X - c))[:, None] * (X[:, None] - S[None, :]) ** p / fa(p), 0).sum(0)
    return float(np.abs(K) @ SW)
def sard(pts, w, c, order):
    if order == 1: pts = pts[:, ::-1]; c = (c[1], c[0])
    rows = {}
    for (x, y), wk in zip(pts, w):
        rows.setdefault(round(y, 12), []).append((x, wk))
    tot = sum(l1_line(r, c[0], 4) for r in rows.values())
    for i in range(5):
        tot += l1_line([(y, wk * (x - c[0]) ** i / fa(i)) for (x, y), wk in zip(pts, w)], c[1], 4 - i)
    return tot
def best(pts, w, centres):
    return min(sard(pts, w, c, o) for c in centres for o in (0, 1))
def run(st, ls=(0, 0, 0, 0), ps=(0, 0), centres=((.5, .5),), tgrid=6):
    leaf, parent = config(ls, ps)
    s = Sampler(); leaf_functionals(leaf, parent, s, st); s.frozen = True; s.n = len(s.idx)
    own, par, F = leaf_functionals(leaf, parent, s, st)
    pts = np.zeros((s.n, 2))
    for k, i in s.idx.items(): pts[i] = k
    out = {}
    for g in F:
        if F[g]: out[g] = max(best(pts, r, centres) for p, r in F[g])
    dT = 0
    for (P, cc, _) in own.patches:
        for i in range(tgrid + 1):
            for j in range(tgrid + 1 - i):
                l = np.array([i, j, tgrid - i - j]) / tgrid
                x = l @ np.array(P)
                row = -evaluate(cc, *l)
                pp = np.vstack([pts, x]); ww = np.append(row, 1.)
                dT = max(dT, best(pp, ww, centres))
    out['T'] = dT
    return out
if __name__ == '__main__':
    st = sys.argv[1] if len(sys.argv) > 1 else 'c0'
    C = [(.5, .5), (.25, .25), (1, 1)]
    print(st, {g: round(v, 5) for g, v in run(st, centres=C).items()})
