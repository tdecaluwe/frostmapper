# The run-time Sard bound (core/smoothness.js sardBound()), ported, and
# checked against sard.py's quadrature.
#
# For l(f) = sum_k w_k f(x_k, y_k), R = f - T4 (T4 the Taylor quartic about
# the origin), expanding x then y (sard.py):
#   l(R) = sum_rows int H_row(s) f_50(s, row) ds + sum_i int G_i(t) f_{i,5-i}(0, t) dt,
#   H_row(s) = sum_{k on row} w_k sgn(x_k) (x_k - s)^4/4! 1[s between 0 and x_k],
#   G_i(t)   = sum_k w_k x_k^i/i! sgn(y_k) (y_k - t)^{4-i}/(4-i)! 1[t between 0 and y_k],
# so |l(R)| <= K (sum ||H_row||_1 + sum ||G_i||_1) where every 5th partial is
# within K. Unlike sard.py (exact on quartics: H, G vanish outside the nodes'
# span), the bound holds for ANY weights: l need not annihilate quartics, R is
# the remainder itself (a point value: its kernel's L1 norm is (|x| + |y|)^5/5!,
# Taylor's). Each kernel is a polynomial of degree d between consecutive
# breakpoints (0 and the nodes); on [a, b] its L1 norm is at most
# (b - a)/(d + 1) sum_i |B_i| (B_i its Bernstein coefficients, int of each
# basis polynomial (b - a)/(d + 1)), with equality where they share a sign;
# where they do not, the interval is halved (3 times at most). An upper bound,
# not a quadrature.
# ORDER=4 (environment): the same at order 4 (R = f − T3, every 4th partial
# within K: core/smoothness.js sardBound4(), the order-4 acceptance).
#   python3 bernstein_sard.py
import sys, os, numpy as np
from math import factorial as fa
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'smooth'))
from sard import sard, STENCILS
ORD = int(os.environ.get('ORDER', '5'))

def piece(pts, lo, hi, d, depth=0):
    # int_lo^hi |sum_k a_k (z_k - s)^d| ds, z_k >= hi (pts: [(z, a)]).
    B = [sum(a * (z - lo) ** (d - i) * (z - hi) ** i for z, a in pts) for i in range(d + 1)]
    if any(b > 0 for b in B) and any(b < 0 for b in B) and depth < 3:
        m = (lo + hi) / 2
        return piece(pts, lo, m, d, depth + 1) + piece(pts, m, hi, d, depth + 1)
    return (hi - lo) / (d + 1) * sum(abs(b) for b in B)

def kernel(nodes, d):
    # int |sum_k a_k sgn(z_k) (z_k - s)^d/d! 1[s between 0 and z_k]| ds, nodes [(z, a)].
    tot = 0.
    for sign in (1, -1):
        # s -> -s on the negative side: the weight times (-1)^(d+1).
        pts = sorted((sign * z, a if sign > 0 else a * (1 if d % 2 else -1)) for z, a in nodes if sign * z > 0)
        lo = 0.
        for j, (z, _) in enumerate(pts):
            if z > lo: tot += piece(pts[j:], lo, z, d)
            lo = z
    return tot / fa(d)

def order(a, b, w):
    tot, rows = 0., {}
    for ak, bk, wk in zip(a, b, w):
        if wk != 0 and ak != 0: rows.setdefault(bk, []).append((ak, wk))
    tot += sum(kernel(r, ORD - 1) for r in rows.values())
    for i in range(ORD):
        tot += kernel([(bk, wk * ak ** i / fa(i)) for ak, bk, wk in zip(a, b, w) if bk != 0 and wk * ak ** i != 0], ORD - 1 - i)
    return tot

def sard_bound(x, y, w):
    return min(order(x, y, w), order(y, x, w))

if __name__ == '__main__':
    rng = np.random.default_rng(5)
    # A point value: Taylor's (|x| + |y|)^5/120, exactly.
    for p in [(.3, .2), (-.5, .5), (.1, -.4)]:
        print('point', p, sard_bound([p[0]], [p[1]], [1.]), (abs(p[0]) + abs(p[1])) ** 5 / 120)
    worst = 0.
    for trial in range(400):
        # Random nodes, weights annihilating quartics (the null space of the
        # 15 x n moment matrix), centre 0: sard.py's quadrature at c = 0,
        # both orders, against the bound.
        n = 18
        P = rng.uniform(-.6, .6, (n, 2))
        # (Odd trials on a 1/8 lattice: nodes sharing rows, whose kernels cancel.)
        if trial % 2: P = np.unique(np.round(P * 8) / 8, axis=0)
        if len(P) < 16: continue
        M = np.array([[x ** i * y ** j for x, y in P] for i in range(5) for j in range(5 - i)])
        _, _, V = np.linalg.svd(M)
        w = V[-1]
        q = min(sard(P, w, (0., 0.), o) for o in (0, 1))
        b = sard_bound(P[:, 0], P[:, 1], w)
        assert b >= q * (1 - 1e-6) - 1e-12, (trial, b, q)
        if q > 1e-9: worst = max(worst, b / q)
    print('exact-on-quartics functionals: bound / quadrature at most', round(worst, 4))
    # Any weights (not exact on quartics): against a dense quadrature of the
    # same kernels (sard.py's l1_line takes any nodes).
    from sard import l1_line
    worst = 0.
    for trial in range(400):
        n = 6
        P = rng.uniform(-.6, .6, (n, 2)); w = rng.normal(size=n)
        def quad(P, w):
            rows = {}
            for (x, y), wk in zip(P, w): rows.setdefault(round(y, 12), []).append((x, wk))
            t = sum(l1_line(r, 0., 4) for r in rows.values())
            return t + sum(l1_line([(y, wk * x ** i / fa(i)) for (x, y), wk in zip(P, w)], 0., 4 - i) for i in range(5))
        q = min(quad(P, w), quad(P[:, ::-1], w))
        b = sard_bound(P[:, 0], P[:, 1], w)
        assert b >= q * (1 - 1e-6) - 1e-12, (trial, b, q)
        if q > 1e-9: worst = max(worst, b / q)
    print('any functionals: bound / quadrature at most', round(worst, 4))
