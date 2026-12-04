"""Parent-lattice measured acceptance of a one-axis child: helpers."""
import os, sys, json, itertools, numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from model_rect import *
from certify import polytope, sup_error
from model import side_midpoints
B = Basis(4, 4)
def parent_lattice(px, py, pw, ph):
    hw, hh, qx, qy, pts = pw / 2, ph / 2, pw / 8, ph / 8, []
    for i, j in [(0, 0), (1, 0), (0, 1), (1, 1)]:
        cx, cy = px + hw / 2 + i * hw, py + hh / 2 + j * hh
        pts += [(cx, cy), [(px + hw, py), (px, py + hh), (px + pw, py + hh), (px + hw, py + ph)][i + 2 * j], (cx + qx, cy), (cx - qx, cy), (cx, cy + qy), (cx, cy - qy)]
    return pts
KEYS = [ls for ls in itertools.product(range(3), repeat=4) if not (ls[2], ls[1], ls[0], ls[3]) < ls]
_cache = {}
def setup(ls):
    if ls in _cache: return _cache[ls]
    leaf, parent = config('x', ls)
    own, par, F = functionals(leaf, parent, B)
    F['RA'] = F['R'] + side_midpoints(leaf, own)
    F['PL'] = [(p, own.error(*p)) for p in parent_lattice(0, 0, 2, 1) if inside(leaf, p) and own.error(*p) is not None and np.abs(own.error(*p)).max() > 1e-13]
    _cache[ls] = (leaf, own, F)
    return _cache[ls]
def sup(ls, spec, M, extra=()):
    leaf, own, F = setup(ls)
    A, b = [], []
    groups = dict(F); groups['X'] = [(p, own.error(*p)) for p in extra]
    for g, bound in spec:
        for _, r in groups[g]:
            if r is not None and np.abs(r).max() > 1e-13: A.append(r); b.append(1 / M if bound == 'M' else float(bound))
    V = polytope(np.array(A), np.array(b, float))
    if V is None: return float('inf')
    return sup_error(own, V, rel=1e-6)[1]
def margin(ls, spec, extra=(), hi=64.0, steps=16):
    lo = 1.0
    if sup(ls, spec, hi, extra) > 1: return float('inf')
    for _ in range(steps):
        mid = (lo * hi) ** .5
        if sup(ls, spec, mid, extra) > 1: lo = mid
        else: hi = mid
    return hi
