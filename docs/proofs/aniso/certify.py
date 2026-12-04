"""Exact worst-case constants by linear programming.

For a constraint set {|a_i . q| <= b_i} (a polytope K, symmetric about 0) and the
leaf's patch error e_q(x) = (q - I q)(x), linear in q:

    C = sup_{q in K} sup_{x in L} |e_q(x)| = sup_x LP(x),  LP(x) = max_{q in K} e_q(x).

Two independent computations:
 1. vertices of K (qhull halfspace intersection, verified by scipy HiGHS LPs):
    each LP(x) = max over the vertices; sup over x is then a max of finitely many
    polynomials, bounded rigorously by Bernstein-coefficient branch and bound on
    each fan triangle (|p| <= max |Bernstein coefficient| on any subtriangle;
    values at subtriangle corners are attained) to a relative gap of 1e-9.
 2. LP(x) by HiGHS directly on a barycentric grid (a lower bound that must agree).
Unboundedness (an error no constraint sees) is detected by LP first.
"""
import heapq
import itertools
import numpy as np
from scipy.optimize import linprog
from scipy.spatial import HalfspaceIntersection
from model import barycentric, evaluate


def lp_max(c, A, b):
    """max c.q s.t. |A q| <= b. Returns (value, q) or (inf, None)."""
    n = A.shape[1]
    r = linprog(-c, A_ub=np.vstack([A, -A]), b_ub=np.concatenate([b, b]), bounds=[(None, None)] * n, method='highs')
    if r.status == 3:
        return np.inf, None
    assert r.status == 0, r.message
    return -r.fun, r.x


def polytope(A, b):
    """Vertices of {|A q| <= b}; None if unbounded."""
    n = A.shape[1]
    for i in range(n):
        e = np.zeros(n); e[i] = 1
        if lp_max(e, A, b)[0] == np.inf:
            return None
    H = np.vstack([np.hstack([A, -b[:, None]]), np.hstack([-A, -b[:, None]])])
    hs = HalfspaceIntersection(H, np.zeros(n))
    V = hs.intersections
    # dedupe
    V = np.unique(np.round(V, 12), axis=0)
    # verify: every vertex feasible
    assert (np.abs(A @ V.T) <= b[:, None] * (1 + 1e-8) + 1e-12).all()
    # verify the vertex set by random LPs
    rng = np.random.default_rng(0)
    for _ in range(20):
        c = rng.normal(size=n)
        v, _ = lp_max(c, A, b)
        assert abs(v - (V @ c).max()) <= 1e-7 * max(1, abs(v)), (v, (V @ c).max())
    return V


def domain(d):
    return [(i, j, d - i - j) for i in range(d + 1) for j in range(d + 1 - i)]


def bernstein_matrix(d):
    from math import factorial
    D = domain(d)
    M = np.zeros((len(D), len(D)))
    for r, (i, j, k) in enumerate(D):
        l = np.array([i, j, k]) / d
        for s, (a, b_, c) in enumerate(D):
            M[r, s] = factorial(d) / (factorial(a) * factorial(b_) * factorial(c)) * l[0] ** a * l[1] ** b_ * l[2] ** c
    return np.linalg.inv(M), D


class ErrorField:
    """e_q on the leaf's fan triangles, as rows over the basis."""

    def __init__(self, fit):
        self.fit, self.basis = fit, fit.basis
        hi = max(a + b for a, b in self.basis.terms)
        self.d = max(hi, 3)
        self.Minv, self.D = bernstein_matrix(self.d)

    def rows_in(self, k, pts):
        P, c, _ = self.fit.patches[k]
        out = []
        for x, y in pts:
            l = barycentric(P, x, y)
            out.append(self.basis.value(x, y) - evaluate(c, *l))
        return np.array(out)

    def sub_rows(self, k, V3):
        """Rows at the Bernstein domain points of subtriangle V3 and its coefficients."""
        V3 = np.array(V3)
        pts = [tuple((np.array(ijk) / self.d) @ V3) for ijk in self.D]
        vals = self.rows_in(k, pts)
        return vals, self.Minv @ vals


def sup_error(fit, V, rel=1e-9, max_iter=200000):
    """sup over the leaf and over q in conv(V) (symmetric) of |e_q(x)|.
    Returns (lower, upper, x_at, q_at)."""
    if V is None:
        return np.inf, np.inf, None, None
    E = ErrorField(fit)
    heap = []
    best = (0.0, None, None)

    def push(k, V3):
        nonlocal best
        vals, coef = E.sub_rows(k, V3)
        pv = np.abs(vals @ V.T)  # (points, vertices)
        i, j = np.unravel_index(pv.argmax(), pv.shape)
        if pv[i, j] > best[0]:
            pts = [tuple((np.array(ijk) / E.d) @ np.array(V3)) for ijk in E.D]
            best = (pv[i, j], pts[i], V[j] * np.sign(vals[i] @ V[j]))
        ub = np.abs(coef @ V.T).max()
        heapq.heappush(heap, (-ub, next(cnt), k, V3))

    cnt = itertools.count()
    for k, (P, _, _) in enumerate(fit.patches):
        push(k, [np.array(p, float) for p in P])
    it = 0
    while heap:
        ub = -heap[0][0]
        if ub <= best[0] * (1 + rel) + 1e-15:
            break
        _, _, k, V3 = heapq.heappop(heap)
        a, b, c = V3
        ab, bc, ca = (a + b) / 2, (b + c) / 2, (c + a) / 2
        for T in ([a, ab, ca], [ab, b, bc], [ca, bc, c], [ab, bc, ca]):
            push(k, T)
        it += 1
        assert it < max_iter
    ub = max(best[0], -heap[0][0]) if heap else best[0]
    return best[0], ub, best[1], best[2]


def grid_lp(fit, A, b, n=24):
    """Direct LP(x) on a barycentric grid of each fan triangle (lower bound)."""
    E = ErrorField(fit)
    best = (0, None)
    for k, (P, _, _) in enumerate(fit.patches):
        pts = []
        for i in range(n + 1):
            for j in range(n + 1 - i):
                l = np.array([i, j, n - i - j]) / n
                pts.append(tuple(l @ np.array(P)))
        R = E.rows_in(k, pts)
        for p, r in zip(pts, R):
            v, _ = lp_max(r, A, b)
            if v > best[0]:
                best = (v, p)
    return best
