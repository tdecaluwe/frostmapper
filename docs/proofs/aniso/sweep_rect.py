"""Certified sups of every acceptance path over the X-split family (leaf = left half
of a plain 2x1 parent in leaf units), leaf sides {}, {1/2}, {1/4,1/2,3/4}; up to the
mirror y -> 1-y (sides 0 <-> 2). argv: kind (x|xy), out file. Resumable."""
import sys, json, itertools, os, numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from model_rect import *
from certify import polytope, sup_error
kind, out = sys.argv[1], sys.argv[2]
SETS = {
    'pred_B': [('S', 16 / 1.8), ('R', 1), ('SP', .8)],
    'pred_A': [('S', 1 / 1.8), ('R', 1)],
    'veto_V1': [('MV', 1 / 2.75), ('S', 32 / 2.75)],
    'veto_V2': [('MV', .8), ('MI', .8)],
    'veto_V2s': [('MV', 1 / 5.3), ('MI', 1 / 5.3), ('R', 1)],
    'ruleE_v': [('MV', .25), ('S', 8), ('R', 1), ('SP', 1)],
    'ruleE_2': [('MV', .5), ('MI', .5), ('R', 1), ('SP', 1)],
    'ruleE_5.3': [('MV', 1 / 5.3), ('MI', 1 / 5.3), ('R', 1), ('SP', 1)],
}
done = set()
if os.path.exists(out):
    for l in open(out): done.add(json.loads(l)['key'])
B = Basis(4, 4)
for ls in itertools.product(range(3), repeat=4):
    if kind == 'x' and (ls[2], ls[1], ls[0], ls[3]) < ls: continue
    if kind == 'xy' and (ls[3], ls[2], ls[1], ls[0]) < ls: continue
    key = json.dumps(ls)
    if key in done: continue
    leaf, parent = config(kind, ls)
    own, par, F = functionals(leaf, parent, B)
    res = {'inner': F['inner'], 'nR': len(F['R']), 'nS': len(F['S'])}
    for name, spec in SETS.items():
        A, b = [], []
        for g, bound in spec:
            for _, r in F[g]:
                if np.abs(r).max() > 1e-13: A.append(r); b.append(bound)
        V = polytope(np.array(A), np.array(b, float))
        lo, ub, x, q = sup_error(own, V, rel=1e-7)
        res[name] = [lo, ub, None if x is None else list(map(float, x))]
    with open(out, 'a') as f: f.write(json.dumps({'key': key, 'res': res}) + '\n')
    print(key, {k: (round(v[1], 4) if isinstance(v, list) and len(v) == 3 else v) for k, v in res.items()}, flush=True)
