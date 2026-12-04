# Implied spokes: over all 171 configurations, the certified sup of each path that reads
# spokes, with all 4 spokes vs with the 2 on the parent's diagonal dropped.
import sys, json, itertools, numpy as np
sys.path.insert(0, '.')
from model import *; from certify import *
B = Basis(4, 4)
SETS = {'pred_B_c1.8_sp1.25': [('S', 16 / 1.8), ('R', 1), ('SP', .8)],
        'ruleE_v_drop': [('MV', .25), ('S', 8), ('R', 1), ('SP', 1)],
        'ruleE_i': [('MV', .5), ('MI', .5), ('R', 1), ('SP', 1)]}
worst = {k: 0 for k in SETS}; n = 0
for ls in itertools.product(range(3), repeat=4):
    for ps in itertools.product(range(2), repeat=2):
        mirror = ((ls[3], ls[2], ls[1], ls[0]), (ps[1], ps[0]))
        if mirror < (ls, ps): continue
        leaf, parent = config(ls, ps)
        own, par, F = leaf_functionals(leaf, parent, B)
        # identity check: diagonal spokes == S at the leaf centre / 16 (leaf at the parent's lower left)
        Sc = dict((tuple(p), r) for p, r in F['S']).get((.5, .5))
        SPd = dict((tuple(p), r) for p, r in F['SP'])
        idr = max(np.abs(SPd[(.25, .25)] - Sc / 16).max(), np.abs(SPd[(.75, .75)] - Sc / 16).max()) if Sc is not None else None
        res = {}
        for name, spec in SETS.items():
            out = []
            for drop in (False, True):
                A, b = [], []
                for g, bound in spec:
                    for p, r in F[g]:
                        if g == 'SP' and drop and tuple(p) in ((.25, .25), (.75, .75)): continue
                        if np.abs(r).max() > 1e-13: A.append(r); b.append(bound)
                out.append(sup_error(own, polytope(np.array(A), np.array(b, float)), rel=1e-7)[0])
            res[name] = out
            if abs(out[1] - out[0]) > worst[name]: worst[name] = abs(out[1] - out[0])
        n += 1
        print(json.dumps({'cfg': [ls, ps], 'identity_resid': idr, **{k: [round(v, 6) for v in o] for k, o in res.items()}}), flush=True)
print('configs', n, 'largest |sup(2 spokes) - sup(4 spokes)| per path:', worst)
