"""Needed measured-acceptance margin per configuration: the least M with
sup{|e| : MV, MI <= 1/M, R <= 1, SP <= 1 (+ extra groups)} <= 1. argv: kind, out, variant."""
import sys, json, itertools, os, numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from model_rect import *
from certify import polytope, sup_error
kind, out, variant = sys.argv[1], sys.argv[2], sys.argv[3]
B = Basis(4, 4)
def sup(F, spec, own):
    A, b = [], []
    for g, bound in spec:
        for _, r in F[g]:
            if np.abs(r).max() > 1e-13: A.append(r); b.append(bound)
    V = polytope(np.array(A), np.array(b, float))
    return sup_error(own, V, rel=1e-7)[1]
def spec(M):
    s = [('MV', 1 / M), ('MI', 1 / M)]
    if 'R' in variant: s.append(('R', 1))
    if 'SP' in variant: s.append(('SP', 1))
    if 'RA' in variant: s.append(('RA', 1))
    return s
for ls in itertools.product(range(3), repeat=4):
    if kind == 'x' and (ls[2], ls[1], ls[0], ls[3]) < ls: continue
    if kind == 'xy' and (ls[3], ls[2], ls[1], ls[0]) < ls: continue
    leaf, parent = config(kind, ls)
    own, par, F = functionals(leaf, parent, B)
    from model import side_midpoints
    F['RA'] = F['R'] + side_midpoints(leaf, own)
    lo, hi = 1.0, 64.0
    if sup(F, spec(hi), own) > 1: M = float('inf')
    else:
        for _ in range(22):
            mid = (lo * hi) ** .5
            if sup(F, spec(mid), own) > 1: lo = mid
            else: hi = mid
        M = hi
    s2 = sup(F, spec(2), own)
    with open(out, 'a') as f: f.write(json.dumps({'key': ls, 'M': M, 'sup2': s2}) + '\n')
    print(ls, round(M, 4), round(s2, 4), flush=True)
