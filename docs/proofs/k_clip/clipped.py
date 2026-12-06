# The clipped leaf's certificate under the smoothness given
# (surface_builder.js clippedBound() with kc, docs/bezier-surface.md §5.9),
# checked end to end on clipped configurations.
#
# The bound. Leaf units (centre c = 0, longer side L = 1), r = K L^5, every
# 5th partial of f within K on the box of every node read. f = T4 + R, T4 the
# Taylor quartic about c, q its quartic part (5 coefficients; T4 - q a cubic).
# Every piece's patch is P(f) = sum_j card_j d_j(f), its 10 data d_j: the
# corners' [f, f_x, f_y] and the interior value, each a point value or a
# stencil exact on quartics; cubics are reproduced. So for a row (a value
# the builder measured at x_i against a piece, |l_i(f)| <= b_i):
#   l_i(f) = f(x_i) - P(f)(x_i) = A_i q + l_i(R),
#   |l_i(R)| <= eps_i r,  eps_i = sard_bound(x_i and every d_j's nodes, weights
#                                             1 and -card_j(x_i) w),
# hence |A_i q| <= b_i + eps_i r =: b'_i: the clipped certificate's rows with
# b'_i for b_i (any lambda with c = lambda A gives |c q| <= sum |lambda_i| b'_i).
# The error on a part T of a piece (the piece itself or a slab beyond its
# chord): e = f - P(f) = e_q + R - sum_j card_j d_j(R), e_q = c(x) q, so
#   |e| <= sup_T |c q| + sup_T |R| + sup_T sum_j |card_j| |d_j(R)|
#       <= K'(T) + eps_T r,
#   eps_T = max over T's corners |x|_1^5/120 (|R(x)| <= K |x|_1^5/5!: Taylor,
#           convex in x) + max_m sum_j eps_j |b_jm(T)|
# (b_jm(T) card_j's degree-4 Bernstein coefficients on T, which bound it
# there; eps_j = sard_bound(d_j's nodes)), K'(T) the certificate's bound on
# c q (the largest over T's 16 subtriangles' Bernstein coefficients of
# sum_r |coef W_r|, W = A (A^T A)^-1 with rows over b'). The noise gain N is
# the same sum over b'_r: unchanged in form.
#
# The check: random quintics (T4 + quintic: K exactly the largest 5th
# partial, R the quintic part) and fields with higher terms (K bounded over
# the leaf's box) on a square leaf clipped by chords of several slopes and
# offsets; per subtriangle, the true error (dense barycentric grid) against
# the bound, on the pieces and on slabs beyond their chords (each piece's
# polynomial continued). The rows are what the builder reads on such a leaf: points on
# its children's lattice and on the pieces' edges (residual, spokes,
# bisection samples), each at its own measured value.
#   python3 clipped.py
import sys, os, itertools, numpy as np
from math import factorial as fa
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'aniso'))
from model import barycentric, controls, evaluate, through, INTERIOR
from bernstein_sard import sard_bound

ONE = {'c0': ([-2, -1, 1, 2], [1 / 12, -8 / 12, 8 / 12, -1 / 12]),
       'o1': ([0, .5, 1, 1.5, 2], [-25 / 6, 8, -6, 8 / 3, -1 / 2]),
       'o2': ([0, -.5, -1, -1.5, -2], [25 / 6, -8, 6, -8 / 3, 1 / 2])}

def inside(p, line):
    a, b, beta = line
    return a * p[0] + b * p[1] <= beta + 1e-12

def clip(T, line):
    out = []
    for i in range(len(T)):
        p, q = T[i], T[(i + 1) % len(T)]
        ip, iq = inside(p, line), inside(q, line)
        if ip: out.append(p)
        if ip != iq:
            a, b, beta = line
            t = (beta - a * p[0] - b * p[1]) / (a * (q[0] - p[0]) + b * (q[1] - p[1]))
            out.append((p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])))
    return out

def stencil_at(p, axis, s, line):
    # Central where all its nodes are in the domain, else one-sided into it
    # (as FieldSampler.partial() ranks them).
    for name in ('c0', 'o1', 'o2'):
        t, w = ONE[name]
        nodes = [(p[0] + k * s, p[1]) if axis == 0 else (p[0], p[1] + k * s) for k in t]
        if all(inside(n, line) for n in nodes):
            return [(n[0], n[1], wk / s) for n, wk in zip(nodes, w)]
    return None

def corner_data(p, line, grid):
    s = .25 if grid else 1 / 16
    d = [[(p[0], p[1], 1.)]]
    for axis in (0, 1):
        st = stencil_at(p, axis, s, line)
        if st is None: return None
        d.append(st)
    return d

def cards(P, l):
    out = []
    for j in range(10):
        D = [[0., 0., 0.] for _ in range(3)]
        if j < 9: D[j // 3][j % 3] = 1.
        out.append(through(controls(P, [np.array(r) for r in D]), l, 1. if j == 9 else 0.))
    return out

def apply(nodes, f):
    return sum(w * f(x, y) for x, y, w in nodes)

def mono(k):
    return lambda x, y: x ** (4 - k) * y ** k

B4 = [(i, j, 4 - i - j) for i in range(5) for j in range(5 - i)]
M4 = np.linalg.inv(np.array([[fa(4) / (fa(a) * fa(b) * fa(c)) * (i / 4) ** a * (j / 4) ** b * (k / 4) ** c
                               for a, b, c in B4] for i, j, k in B4]))

def at_points(T, g):
    return np.array([g((i * T[0][0] + j * T[1][0] + k * T[2][0]) / 4, (i * T[0][1] + j * T[1][1] + k * T[2][1]) / 4) for i, j, k in B4])

def split(T, levels=2):
    tris = [T]
    for _ in range(levels):
        nxt = []
        for a, b, c in tris:
            ab, bc, ca = ((a[0] + b[0]) / 2, (a[1] + b[1]) / 2), ((b[0] + c[0]) / 2, (b[1] + c[1]) / 2), ((c[0] + a[0]) / 2, (c[1] + a[1]) / 2)
            nxt += [(a, ab, ca), (ab, b, bc), (ca, bc, c), (ab, bc, ca)]
        tris = nxt
    return tris

def leaf(line):
    c, C = (0., 0.), [(-.5, -.5), (.5, -.5), (.5, .5), (-.5, .5)]
    pieces = []
    for i in range(4):
        poly = clip([c, C[i], C[(i + 1) % 4]], line)
        for j in range(1, len(poly) - 1):
            P = [poly[0], poly[j], poly[j + 1]]
            if abs((P[1][0] - P[0][0]) * (P[2][1] - P[0][1]) - (P[2][0] - P[0][0]) * (P[1][1] - P[0][1])) < 1e-9: continue
            data = []
            for p in P:
                grid = any(abs(p[0] - g[0]) < 1e-12 and abs(p[1] - g[1]) < 1e-12 for g in C + [c])
                d = corner_data(p, line, grid)
                if d is None: return None
                data += d
            q = tuple(sum(INTERIOR[k] * P[k][a] for k in range(3)) for a in (0, 1))
            data.append([(q[0], q[1], 1.)])
            cs = cards(P, INTERIOR)
            eps = [sard_bound([n[0] for n in d], [n[1] for n in d], [n[2] for n in d]) for d in data]
            pieces.append(dict(P=P, data=data, cards=cs, eps=eps))
    return pieces

def find(pieces, x, y):
    for pc in pieces:
        l = barycentric(pc['P'], x, y)
        if min(l) >= -1e-9: return pc, l
    return None, None

def patch(pc, l, f):
    return sum(evaluate(pc['cards'][j], *l) * apply(pc['data'][j], f) for j in range(10))

def row_nodes(pc, l, x, y):
    nodes = [(x, y, 1.)]
    for j in range(10):
        b = evaluate(pc['cards'][j], *l)
        nodes += [(nx, ny, -b * w) for nx, ny, w in pc['data'][j]]
    return nodes

def slabs(pc, line):
    # A slab beyond the piece's chord edge (its edge on the line): the
    # triangle of the edge and a point 1/20 beyond its midpoint (the piece's
    # polynomial over it, as a curve leaf's query evaluates it).
    a, b, beta = line
    n = np.array([a, b]) / np.hypot(a, b)
    out = []
    P = pc['P']
    for i, j in ((0, 1), (1, 2), (2, 0)):
        if all(abs(a * P[k][0] + b * P[k][1] - beta) < 1e-12 for k in (i, j)):
            m = (np.array(P[i]) + np.array(P[j])) / 2 + n / 20
            out.append([P[i], P[j], tuple(m)])
    return out

def check(line, fields, rng):
    pieces = leaf(line)
    if not pieces: return None
    pts = [(i / 8 - .5, j / 8 - .5) for i in range(1, 8) for j in range(1, 8) if inside((i / 8 - .5, j / 8 - .5), line)]
    for pc in pieces:
        P = pc['P']
        for a, b in ((0, 1), (1, 2), (2, 0)):
            for t in (1 / 3, 2 / 3):
                pts.append((P[a][0] + t * (P[b][0] - P[a][0]), P[a][1] + t * (P[b][1] - P[a][1])))
    rows = []
    for x, y in pts:
        pc, l = find(pieces, x, y)
        if pc is None: continue
        nodes = row_nodes(pc, l, x, y)
        A = np.array([apply(nodes, mono(k)) for k in range(5)])
        if np.linalg.norm(A) < 1e-12: continue
        rows.append((nodes, A, sard_bound([n[0] for n in nodes], [n[1] for n in nodes], [n[2] for n in nodes])))
    worst = 0.
    for f, K in fields:
        b = np.array([abs(apply(nodes, f)) + e * K for nodes, _, e in rows])
        A = np.array([r[1] for r in rows]) / b[:, None]
        W = A @ np.linalg.inv(A.T @ A)
        for pc in pieces:
            for T in split(pc['P']) + [t for S in slabs(pc, line) for t in split(S)]:
                # The quartic part's error's Bernstein coefficients on T, per monomial.
                E = np.zeros((15, 5)); vals = np.zeros((15, 10))
                for m, (i, j, k) in enumerate(B4):
                    x, y = (i * T[0][0] + j * T[1][0] + k * T[2][0]) / 4, (i * T[0][1] + j * T[1][1] + k * T[2][1]) / 4
                    l = barycentric(pc['P'], x, y)
                    for k5 in range(5):
                        E[m, k5] = mono(k5)(x, y) - patch(pc, l, mono(k5))
                    vals[m] = [evaluate(pc['cards'][jj], *l) for jj in range(10)]
                coef, cardB = M4 @ E, M4 @ vals
                Kq = max(np.abs(W @ coef[m]).sum() for m in range(15))
                epsT = max((abs(p[0]) + abs(p[1])) ** 5 / 120 for p in T) + max(np.abs(cardB[m]) @ np.array(pc['eps']) for m in range(15))
                bound = Kq + epsT * K
                true = 0.
                for i in range(13):
                    for j in range(13 - i):
                        l3 = (i / 12, j / 12, 1 - i / 12 - j / 12)
                        x = sum(l3[k] * T[k][0] for k in range(3)); y = sum(l3[k] * T[k][1] for k in range(3))
                        true = max(true, abs(f(x, y) - patch(pc, barycentric(pc['P'], x, y), f)))
                assert true <= bound * (1 + 1e-9) + 1e-14, (line, true, bound)
                worst = max(worst, true / bound)
    return worst

def quintic(rng, scale4):
    c = {(a, b): rng.normal() for d in range(6) for a in range(d + 1) for b in [d - a]}
    for (a, b) in c:
        if a + b == 4: c[(a, b)] *= scale4
    K = max(abs(c[(a, 5 - a)]) * fa(a) * fa(5 - a) for a in range(6))
    return (lambda x, y: sum(v * x ** a * y ** b for (a, b), v in c.items())), K

def sextic(rng):
    # A quintic plus x^6/720 terms: 5th partials vary; K over |x|, |y| <= 1
    # (the nodes' box) bounded by the quintic's plus the sextic's largest.
    f5, K5 = quintic(rng, 1.)
    a, b = rng.normal(size=2)
    return (lambda x, y: f5(x, y) + a * x ** 6 / 720 + b * x ** 3 * y ** 3 / 36), K5 + abs(a) + abs(b) * 1.

if __name__ == '__main__':
    rng = np.random.default_rng(3)
    worst, n = 0., 0
    for slope, offset in itertools.product((.2, 1., 3.), (-.42, -.3, -.15, .05)):
        # The domain a x + b y <= beta: below-left of the chord (the centre inside).
        line = (-1., -slope, -offset)
        if not inside((0., 0.), line): line = tuple(-v for v in line)
        fields = [quintic(rng, s) for s in (1., 1e-3, 30.)] + [sextic(rng)]
        w = check(line, fields, rng)
        if w is None: continue
        n += 1
        worst = max(worst, w)
        print('chord slope', slope, 'offset', offset, 'true/bound at most', round(w, 3))
    print(n, 'clipped leaves; the true error within the bound everywhere, at most', round(worst, 3), 'of it')
