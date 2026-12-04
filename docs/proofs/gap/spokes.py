import sys, numpy as np, time
sys.path.insert(0, '.')
from model import *; from certify import *
B = Basis(4, 4)
own, par, F = leaf_functionals(Cell(0, 0, 1), Cell(0, 0, 2), B)
SP = dict((p, r) for p, r in F['SP'])
def sup(groups):
    A, b = [], []
    for rows, bound in groups:
        for r in rows:
            if np.abs(r).max() > 1e-13: A.append(r); b.append(bound)
    return sup_error(own, polytope(np.array(A), np.array(b, float)), rel=1e-6)[0]
S_ = [r for _, r in F['S']]; R_ = [r for _, r in F['R']]
def solve(sp, spm=1.25, lo=1, hi=64):
    for _ in range(25):
        mid = (lo * hi) ** .5
        if sup([(S_, 16 / mid), (R_, 1), (sp, 1 / spm)]) > 1: lo = mid
        else: hi = mid
    return hi
t = time.time()
for name, pts in [('all4', [(.25, .25), (.75, .25), (.25, .75), (.75, .75)]), ('diag SW NE', [(.25, .25), (.75, .75)]), ('diag SE NW', [(.75, .25), (.25, .75)]), ('S pair', [(.25, .25), (.75, .25)]), ('one SW', [(.25, .25)]), ('none', [])]:
    for spm in [1.25, 1.5, 2]:
        print(name, 'spoke margin', spm, 'PRED_MARGIN needed', round(solve([SP[p] for p in pts], spm), 3), flush=True)
print('time', time.time() - t)
