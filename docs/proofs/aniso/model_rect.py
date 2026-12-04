"""Rectangular cells for the LP model (lp/model.py). By affine invariance of the
homogeneous quartics (modulo cubics) under the diagonal map (x, y) -> (x/w, y/h),
and affine covariance of the Hermite patches (edge-directional gradients, barycentric
interior points, exact-on-quartic stencils), every functional of a w x h leaf equals
the functional of the normalized configuration with the leaf at [0,1]^2. A leaf's
configuration is then: its parent's rectangle in leaf units ([0,2]^2 for an XY split,
[0,2]x[0,1] for an X split; a Y split is the diagonal mirror of an X split), and the
finer vertices on its sides (fractions)."""
import os, sys, numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from model import Basis, Fit, barycentric, evaluate, controls, through, INTERIOR, EDGE_PEAK, rows


class Rect:
    def __init__(self, x, y, w, h, splits=None):
        self.x, self.y, self.w, self.h = x, y, w, h
        self.size = min(w, h)
        self.splits = splits or {0: [], 1: [], 2: [], 3: []}

    def side_points(self, side):
        x, y, w, h = self.x, self.y, self.w, self.h
        ts = [0.0] + sorted(self.splits.get(side, [])) + [1.0]
        if side == 0: pts = [(x + t * w, y) for t in ts]
        elif side == 1: pts = [(x + w, y + t * h) for t in ts]
        elif side == 2: pts = [(x + t * w, y + h) for t in ts]
        else: pts = [(x, y + t * h) for t in ts]
        return pts[::-1] if side >= 2 else pts

    def fan(self):
        c = (self.x + self.w / 2, self.y + self.h / 2)
        out = []
        for side in range(4):
            e = self.side_points(side)
            for j in range(len(e) - 1):
                out.append([c, e[j], e[j + 1]])
        return out


def inside(r, p, eps=1e-12):
    return r.x - eps <= p[0] <= r.x + r.w + eps and r.y - eps <= p[1] <= r.y + r.h + eps


def functionals(leaf, parent, basis, plain_residual=True):
    """Rows of every check of a leaf [0,1]^2 whose parent is the rectangle `parent`
    (its fan as given: the plain one for the gauge). Inner sides: those of the leaf
    not on the parent's boundary. plain_residual: the residual also samples the
    parent's (plain) interior points in the leaf wherever they fall."""
    own, par = Fit(leaf, basis), Fit(parent, basis)
    out = {}
    pts, seen, S = [], set(), []
    for P, c, q in own.patches:
        pts.append(q); pts.extend(P)
    for p in pts:
        if p in seen: continue
        seen.add(p)
        r = par.error(*p)
        if r is not None and np.abs(r).max() > 1e-13: S.append((p, r))
    out['S'] = S
    res, inner = [], set(par.interior_points())
    for q in inner:
        if inside(leaf, q):
            r = own.error(*q)
            if r is not None: res.append((q, EDGE_PEAK * r))
    sides = []
    if leaf.y + leaf.h < parent.y + parent.h - 1e-12: sides.append(2)
    if leaf.y > parent.y + 1e-12: sides.append(0)
    if leaf.x + leaf.w < parent.x + parent.w - 1e-12: sides.append(1)
    if leaf.x > parent.x + 1e-12: sides.append(3)
    for side in sides:
        e = leaf.side_points(side)
        for j in range(len(e) - 1):
            m = ((e[j][0] + e[j + 1][0]) / 2, (e[j][1] + e[j + 1][1]) / 2)
            if m not in inner:
                r = own.error(*m)
                if r is not None: res.append((m, EDGE_PEAK * r))
    out['R'] = [(p, r) for p, r in res if np.abs(r).max() > 1e-13]
    out['SP'] = [(p, own.error(*p)) for p in [(.25, .25), (.75, .25), (.25, .75), (.75, .75)]]
    h, qq = .5, .125
    V, I = [], []
    for i, j in [(0, 0), (1, 0), (0, 1), (1, 1)]:
        cx, cy = h / 2 + i * h, h / 2 + j * h
        V.append((cx, cy))
        I += [(cx + qq, cy), (cx - qq, cy), (cx, cy + qq), (cx, cy - qq)]
    V += [(h, 0), (0, h), (1, h), (h, 1)]
    out['MV'] = [(p, own.error(*p)) for p in V]
    out['MI'] = [(p, own.error(*p)) for p in I]
    out['inner'] = sides
    return own, par, out


SPL = [[], [.5], [.25, .5, .75]]


def config(kind, ls):
    """kind 'xy': parent [0,2]^2 (the existing family, parent sides plain); 'x': parent
    [0,2]x[0,1] (leaf its left half; the right half is the x-mirror)."""
    leaf = Rect(0, 0, 1, 1, {i: SPL[ls[i]] for i in range(4)})
    parent = Rect(0, 0, 2, 2) if kind == 'xy' else Rect(0, 0, 2, 1)
    return leaf, parent
