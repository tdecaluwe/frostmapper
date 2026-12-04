"""Linear model of the builder's (core/surface_builder.js) patches
and of every quantity a leaf decision samples, for fields in a finite-dimensional
polynomial space (default: homogeneous quartics; cubics are reproduced exactly,
so they contribute nothing to any error).

Reference configuration: leaf L = [0,1]^2 (size 1), lower-left quadrant of its
parent P = [0,2]^2 (size 2).  Every error the builder samples is
  (field - patch)(x)
with the patch linear in the field, so it is a linear functional of the
coefficient vector q.  This module returns those functionals as rows.

Mirrors the JS exactly:
  BezierTriangle.controls / through / evaluate / barycentric
  SurfaceBuilder.fan (side order 0 bottom, 1 right, 2 top reversed, 3 left reversed)
  SurfaceBuilder.patch (centre through INTERIOR = (1/2, 1/4, 1/4))
  SurfaceBuilder.surface -> own.points (per piece: interior point, then 3 vertices)
  SurfaceBuilder.valueOf (first patch containing the point, eps 1e-9)
  residual(), spokes(), lookahead(), errors()/surplus()
"""
import numpy as np
from fractions import Fraction

INTERIOR = (0.5, 0.25, 0.25)
EDGE_PEAK = 32 / 27

# 4th-order stencils of the prototype (offsets in spacings, weights per spacing)
STENCILS = {
    'c0': ([-2, -1, 1, 2], [1 / 12, -8 / 12, 8 / 12, -1 / 12]),
    'c1': ([-1, -.5, .5, 1], [1 / 6, -4 / 3, 4 / 3, -1 / 6]),
    'c2': ([-1, -.25, .25, 1], [1 / 30, -32 / 15, 32 / 15, -1 / 30]),
}


class Basis:
    """Monomials (x-cx)^a (y-cy)^b with lo <= a+b <= hi."""

    def __init__(self, lo=4, hi=4, centre=(0.5, 0.5)):
        self.terms = [(d - b, b) for d in range(lo, hi + 1) for b in range(d + 1)]
        self.c = centre
        self.n = len(self.terms)

    def value(self, x, y):
        X, Y = x - self.c[0], y - self.c[1]
        return np.array([X ** a * Y ** b for a, b in self.terms])

    def grad(self, x, y):
        X, Y = x - self.c[0], y - self.c[1]
        gx = np.array([a * X ** (a - 1) * Y ** b if a else 0.0 for a, b in self.terms])
        gy = np.array([b * X ** a * Y ** (b - 1) if b else 0.0 for a, b in self.terms])
        return gx, gy


def barycentric(P, x, y):
    (x0, y0), (x1, y1), (x2, y2) = P
    det = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0)
    l1 = ((x - x0) * (y2 - y0) - (x2 - x0) * (y - y0)) / det
    l2 = ((x1 - x0) * (y - y0) - (x - x0) * (y1 - y0)) / det
    return 1 - l1 - l2, l1, l2


def controls(P, D):
    """D[i] = (f, fx, fy), each an array over the basis -> c: (10, n)."""
    def along(i, j):
        return (D[i][1] * (P[j][0] - P[i][0]) + D[i][2] * (P[j][1] - P[i][1])) / 3
    f0, f1, f2 = D[0][0], D[1][0], D[2][0]
    b210, b201 = f0 + along(0, 1), f0 + along(0, 2)
    b120, b021 = f1 + along(1, 0), f1 + along(1, 2)
    b102, b012 = f2 + along(2, 0), f2 + along(2, 1)
    E = (b210 + b201 + b120 + b021 + b102 + b012) / 6
    c9 = E + (E - (f0 + f1 + f2) / 3) / 2
    return np.array([f0, f1, f2, b210, b201, b120, b021, b102, b012, c9])


def evaluate(c, l0, l1, l2):
    return (c[0] * l0 ** 3 + c[1] * l1 ** 3 + c[2] * l2 ** 3
            + 3 * (c[3] * l0 * l0 * l1 + c[4] * l0 * l0 * l2 + c[5] * l1 * l1 * l0
                   + c[6] * l1 * l1 * l2 + c[7] * l2 * l2 * l0 + c[8] * l2 * l2 * l1)
            + 6 * c[9] * l0 * l1 * l2)


def through(c, l, value):
    c = c.copy()
    c[9] = 0
    c[9] = (value - evaluate(c, *l)) / (6 * l[0] * l[1] * l[2])
    return c


class Cell:
    """A square cell (x, y, size) with its sides' vertex positions (fractions in
    (0,1) along each side, side order as gridEdgePoints before reversal)."""

    def __init__(self, x, y, size, splits=None):
        self.x, self.y, self.size = x, y, size
        self.splits = splits or {0: [], 1: [], 2: [], 3: []}

    def side_points(self, side):
        x, y, s = self.x, self.y, self.size
        ts = [0.0] + sorted(self.splits.get(side, [])) + [1.0]
        if side == 0:
            pts = [(x + t * s, y) for t in ts]
        elif side == 1:
            pts = [(x + s, y + t * s) for t in ts]
        elif side == 2:
            pts = [(x + t * s, y + s) for t in ts]
        else:
            pts = [(x, y + t * s) for t in ts]
        return pts[::-1] if side >= 2 else pts

    def fan(self):
        c = (self.x + self.size / 2, self.y + self.size / 2)
        out = []
        for side in range(4):
            e = self.side_points(side)
            for j in range(len(e) - 1):
                out.append([c, e[j], e[j + 1]])
        return out

    def vertices(self):
        seen = []
        for T in self.fan():
            for p in T:
                if p not in seen:
                    seen.append(p)
        return seen


class Fit:
    """Patches of a cell for every basis function at once: controls (10, n)."""

    def __init__(self, cell, basis, gradient='exact', spacing=None):
        self.cell, self.basis = cell, basis
        self.patches = []
        for P in cell.fan():
            D = [self.data(p, gradient, spacing) for p in P]
            c = controls(P, D)
            l = INTERIOR
            q = (l[0] * P[0][0] + l[1] * P[1][0] + l[2] * P[2][0], l[0] * P[0][1] + l[1] * P[1][1] + l[2] * P[2][1])
            c = through(c, l, basis.value(*q))
            self.patches.append((P, c, q))

    def data(self, p, gradient, spacing):
        b = self.basis
        f = b.value(*p)
        if gradient == 'exact':
            gx, gy = b.grad(*p)
        else:  # a central stencil at the given spacing
            t, w = STENCILS[gradient]
            s = spacing if spacing is not None else self.cell.size / 2
            gx = sum(wi * b.value(p[0] + ti * s, p[1]) for ti, wi in zip(t, w)) / s
            gy = sum(wi * b.value(p[0], p[1] + ti * s) for ti, wi in zip(t, w)) / s
        return (f, gx, gy)

    def value(self, x, y):
        """Row: patch value at (x, y) as a functional of q; None outside."""
        for P, c, _ in self.patches:
            l = barycentric(P, x, y)
            if min(l) >= -1e-9:
                return evaluate(c, *l)
        return None

    def error(self, x, y):
        v = self.value(x, y)
        return None if v is None else self.basis.value(x, y) - v

    def interior_points(self):
        return [q for _, _, q in self.patches]


def leaf_functionals(leaf, parent, basis, gradient='exact'):
    """All rows a leaf decision samples (dict name -> list of (point, row)).
    leaf: Cell of size 1 at (0,0); parent: Cell of size 2 at (0,0)."""
    own = Fit(leaf, basis, gradient)
    par = Fit(parent, basis, gradient)
    out = {}
    # surplus: parent's patches' error at the leaf's own data points
    pts = []
    for P, c, q in own.patches:
        pts.append(q)
        pts.extend(P)
    rows = []
    seen = set()
    for p in pts:
        if p in seen:
            continue
        seen.add(p)
        r = par.error(*p)
        if r is not None and np.abs(r).max() > 1e-13:
            rows.append((p, r))
    out['S'] = rows
    # local: the parent's own points inside the leaf (for the rate; info only)
    # residual: own error x EDGE_PEAK at parent interior points in the leaf,
    # and at midpoints of the leaf's inner sides' segments not at one
    res = []
    inner = set(par.interior_points())
    for q in inner:
        if 0 <= q[0] <= 1 and 0 <= q[1] <= 1:
            r = own.error(*q)
            if r is not None:
                res.append((q, EDGE_PEAK * r))
    for side in (2, 1):  # leaf at the parent's lower-left: top and right
        e = leaf.side_points(side)
        for j in range(len(e) - 1):
            m = ((e[j][0] + e[j + 1][0]) / 2, (e[j][1] + e[j + 1][1]) / 2)
            if m not in inner:
                r = own.error(*m)
                if r is not None:
                    res.append((m, EDGE_PEAK * r))
    out['R'] = [(p, r) for p, r in res if np.abs(r).max() > 1e-13]
    # spokes: own error at quarter centres (no EDGE_PEAK)
    out['SP'] = [(p, own.error(*p)) for p in [(.25, .25), (.75, .25), (.25, .75), (.75, .75)]]
    # look-ahead: child vertices (8), then child interior points (16)
    h, qq = .5, .125
    V, I = [], []
    for i, j in [(0, 0), (1, 0), (0, 1), (1, 1)]:
        cx, cy = h / 2 + i * h, h / 2 + j * h
        V.append((cx, cy))
        I += [(cx + qq, cy), (cx - qq, cy), (cx, cy + qq), (cx, cy - qq)]
    V += [(h, 0), (0, h), (1, h), (h, 1)]
    out['MV'] = [(p, own.error(*p)) for p in V]
    out['MI'] = [(p, own.error(*p)) for p in I]
    return own, par, out


def rows(fn_list):
    return np.array([r for _, r in fn_list])


def side_midpoints(leaf, own):
    """Rows (x EDGE_PEAK) at every segment midpoint of all four sides."""
    out = []
    for side in range(4):
        e = leaf.side_points(side)
        for j in range(len(e) - 1):
            m = ((e[j][0] + e[j + 1][0]) / 2, (e[j][1] + e[j + 1][1]) / 2)
            r = own.error(*m)
            if r is not None and np.abs(r).max() > 1e-13:
                out.append((m, EDGE_PEAK * r))
    return out


def config(ls, ps):
    SPL = [[], [.5], [.25, .5, .75]]
    leaf = Cell(0, 0, 1, {i: SPL[ls[i]] for i in range(4)})
    parent = Cell(0, 0, 2, {0: [.5] if ps[0] else [], 3: [.5] if ps[1] else [], 1: [], 2: []})
    return leaf, parent
