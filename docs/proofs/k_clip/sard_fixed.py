# SARD_DELTA (core/smoothness.js) at the leaf's centre: sard_all.py with the
# expansion centre fixed at the leaf's (.5, .5), the less of both orders.
# The certificate writes f = T4 + R with T4 the Taylor quartic about the
# leaf's centre, the same for every functional of the leaf: a bound at
# another centre (sard_all.py took the least over 3) is of the remainder of
# another quartic, so the D·K·L⁵ argument (smoothness.js) cannot mix them.
# The worst per group, over the 171 configurations of each stencil family
# (c: c0, c1, c2; o: o1, o2), tgrid 4 as sard_all.py:
#   S .05473 (c0), R .00238 (c0), SP .00372 (o1), MV .00372 (o1),
#   MI .00228 (o1), T .00378 (o1)
# so SARD_DELTA = S .0548, R .0024, SP .0038, M .0038, T .0038 (rounded up;
# M the larger of MV and MI).
#   python3 sard_fixed.py c0 c1 c2 o1 o2 > sard_fixed.out
#
# What this table missed (fixed with core/surface_builder.js #tabled() and
# sard_t_sup.py; docs/bezier-surface.md 3.13, 8):
# - Its model is every vertex estimated by one stencil, the same at every
#   vertex, at SPACING times its own cell's side. The builder also makes
#   vertices estimated for a finer cell (a finer neighbour), one-sided
#   stencils near the domain's end mixed with others, and halved stencils;
#   on those the Sard bound of the whole functional exceeds the table (T up
#   to 1.848 times on squares, docs/proofs/aniso_k/unit_fit.py (b)). The
#   builder now uses the table only on squares whose data is this model.
# - T is a sup over each piece, but tgrid 4 takes 15 points per piece: a
#   sample. Between them the bound reaches .00415 (o1, fan (0, 0, 0, 0)).
#   sard_t_sup.py proves it per stencil; SARD_DELTA.T is now .0043.
# S, R, SP and M are maxima over finite sets of rows: not sampled.
import sys, os, itertools, json
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'smooth'))
from multiprocessing import Pool
from sard import *
C = [(.5, .5)]
def job(a):
    st, ls, ps = a
    return st, ls, ps, run(st, ls, ps, centres=C, tgrid=4)
if __name__ == '__main__':
    cfgs = []
    for st in sys.argv[1:]:
        for ls in itertools.product(range(3), repeat=4):
            for ps in itertools.product(range(2), repeat=2):
                if ((ls[3], ls[2], ls[1], ls[0]), (ps[1], ps[0])) < (ls, ps): continue
                cfgs.append((st, ls, ps))
    worst = {}
    with Pool(4) as p:
        for st, ls, ps, o in p.imap_unordered(job, cfgs):
            print(json.dumps([st, ls, ps, o]), flush=True)
            for g, v in o.items():
                k = (st[0], g)
                if v > worst.get(k, (0,))[0]: worst[k] = (v, st, ls, ps)
    for k, v in sorted(worst.items()): print('WORST', k, v)
