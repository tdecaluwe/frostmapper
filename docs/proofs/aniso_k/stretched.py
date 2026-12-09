# The run-time Sard bound (core/smoothness.js sardBound()) on stretched
# leaves: one-axis children under the smoothness given (surface_builder.js
# clippedBound() with kc, docs/bezier-surface.md §3.12, §3.13, §5.9).
#
# The bound. A leaf w × h about its centre c, every 5th partial of f within
# K on a box B holding c and every node the leaf's functionals read. Take
# any length L > 0 and leaf units z = (p − c)/L. A functional l(f) = Σ w_k
# f(p_k) exact on quartics has, by Sard's kernel theorem (x then y; or y
# then x),
#   l(R) = Σ_rows ∫ H_row(s) ∂x⁵R ds + Σ_i ∫ G_i(t) ∂x^i ∂y^(5−i) R(c_x, t) dt,
# R = f − T4, T4 the Taylor quartic at c. In z the 5th partials are L⁵
# times those in p, and every one of them is within K on B (the kernels'
# lines run from c to the nodes, inside B), so
#   |l(R)| ≤ K·L⁵·(Σ‖H_row‖₁ + Σ‖G_i‖₁)  (kernels in z)  ≤ K·L⁵·sard(z, w),
# sard() bounding each kernel's L¹ norm by its Bernstein coefficients
# (bernstein_sard.py). Nothing here assumes a square: the nodes are where
# they are, each axis at its own scale, so a stretched leaf's bound is its
# own. L only fixes units (the code takes the longer side, L⁵ then
# multiplies kernels whose nodes lie within the leaf's frame); a term along
# the long side carries h⁵, along the short one w⁵, each with its own
# kernel, and the mixed ones w^i·h^(5−i).
#
# What the builder must not do is take the tabled square constants
# (SARD_DELTA, the leaf's own per-axis units) with the short side: an
# isotropic K bounds ∂y⁵ as it bounds ∂x⁵, and along y the leaf is h long.
# Part (c) shows that would be unsound; with the long side it is sound but
# loose (normalizing (x, y) → (x/w, y/h) scales ∂x^i∂y^(5−i) by w^i·h^(5−i)
# ≤ max(w, h)⁵), and the run-time bound is never above it.
#
# This script, on one-axis children of aspect 1 to 1024 (leaf w × h, w the
# split axis, h = 1, the parent 2w × h; the y split is the mirror), with
# their sides' finer vertices (none, the midpoint, the quarters), and
# per-vertex 4th-order stencils at SPACING·w along x and SPACING·h along y
# (c0, o1, o2, at that spacing or finer: a narrower neighbour), checks:
#   (a) sard() ≥ the dense quadrature of the same kernels (sard.py), both
#       orders, for every functional the certificate reads (the surplus,
#       residual and spoke rows, every piece's data): an upper bound, as on
#       squares;
#   (b) end to end, as clipped.py does for chords: on random quintics (K the
#       largest 5th partial, exactly) and quintics plus sextic terms (K
#       bounded over the nodes' box), the certificate with rows b_i +
#       ε_i·K·L⁵ and parts' ε_T·K·L⁵ bounds the true error on each piece's
#       16 subtriangles;
#   (c) the short side would not do: |l(y⁵/120)| against K·w⁵ times the
#       square-unit bound.
#   python3 stretched.py > stretched.out
import sys, os, itertools, numpy as np
from math import factorial as fa
HERE = os.path.dirname(os.path.abspath(__file__))
for d in ('../aniso', '../k_clip', '../smooth'): sys.path.insert(0, os.path.join(HERE, d))
from model import barycentric, controls, evaluate, through, INTERIOR, EDGE_PEAK
from bernstein_sard import sard_bound
from sard import sard
from clipped import cards, apply, mono, B4, M4, split

STENCILS = {'c0': ([-2, -1, 1, 2], [1 / 12, -8 / 12, 8 / 12, -1 / 12]),
            'o1': ([0, .5, 1, 1.5, 2], [-25 / 6, 8, -6, 8 / 3, -1 / 2]),
            'o2': ([0, -.5, -1, -1.5, -2], [25 / 6, -8, 6, -8 / 3, 1 / 2])}
SPACING = .5
SPL = [[], [.5], [.25, .5, .75]]


def side_points(x, y, w, h, side, ts):
    ts = [0.] + list(ts) + [1.]
    if side == 0: pts = [(x + t * w, y) for t in ts]
    elif side == 1: pts = [(x + w, y + t * h) for t in ts]
    elif side == 2: pts = [(x + t * w, y + h) for t in ts]
    else: pts = [(x, y + t * h) for t in ts]
    return pts[::-1] if side >= 2 else pts


def fan(x, y, w, h, splits):
    c = (x + w / 2, y + h / 2)
    out = []
    for side in range(4):
        e = side_points(x, y, w, h, side, splits[side])
        out += [[c, e[j], e[j + 1]] for j in range(len(e) - 1)]
    return out


class Data:
    """Each vertex's [f, ∂x, ∂y] functionals: nodes (x, y, weight). The
    stencil per vertex and axis drawn once (rng) and kept: the leaf and its
    parent read the same vertex data."""
    def __init__(self, rng, w, h):
        self.rng, self.w, self.h, self.memo = rng, w, h, {}

    def at(self, p):
        k = (round(p[0], 12), round(p[1], 12))
        if k not in self.memo:
            d = [[(p[0], p[1], 1.)]]
            for axis, size in ((0, self.w), (1, self.h)):
                name = self.rng.choice(list(STENCILS))
                s = SPACING * size / 2 ** self.rng.choice([0, 0, 1, 2, 4])
                t, wt = STENCILS[name]
                d.append([(p[0] + k_ * s, p[1], wk / s) if axis == 0 else (p[0], p[1] + k_ * s, wk / s) for k_, wk in zip(t, wt)])
            self.memo[k] = d
        return self.memo[k]


def pieces_of(tris, data):
    out = []
    for P in tris:
        d = []
        for p in P: d += data.at(p)
        q = tuple(sum(INTERIOR[k] * P[k][a] for k in range(3)) for a in (0, 1))
        d.append([(q[0], q[1], 1.)])
        out.append(dict(P=P, data=d, cards=cards(P, INTERIOR), eps=[sard_bound(*zip(*n)) for n in d], q=q))
    return out


def find(pieces, x, y):
    for pc in pieces:
        l = barycentric(pc['P'], x, y)
        if min(l) >= -1e-9: return pc, l
    return None, None


def row_nodes(pc, l, x, y):
    nodes = [(x, y, 1.)]
    for j in range(10):
        b = evaluate(pc['cards'][j], *l)
        nodes += [(nx, ny, -b * wk) for nx, ny, wk in pc['data'][j]]
    return nodes


def patch(pc, l, f):
    return sum(evaluate(pc['cards'][j], *l) * apply(pc['data'][j], f) for j in range(10))


def configuration(a, ls, rng):
    """A one-axis child (x split) of aspect a: leaf [−w/2, w/2] × [−1/2, 1/2],
    w = 1/a (L = h = 1, the centre at 0), its parent the 2w × h rectangle to
    its right; ls: finer vertices per side (the leaf's own)."""
    w, h = 1 / a, 1.
    x0, y0 = -w / 2, -h / 2
    data = Data(rng, w, h)
    own = pieces_of(fan(x0, y0, w, h, [SPL[k] for k in ls]), data)
    par = pieces_of(fan(x0, y0, 2 * w, h, [[t / 2 for t in SPL[ls[0]]], [], [.5 + t / 2 for t in SPL[ls[2]]], []]), data)
    rows = []
    # The surplus: the parent's pieces at the leaf's data points.
    seen = set()
    for pc in own:
        for p in [pc['q']] + pc['P']:
            k = (round(p[0], 12), round(p[1], 12))
            if k in seen: continue
            seen.add(k)
            pp, l = find(par, *p)
            if pp is not None: rows.append(('S', row_nodes(pp, l, *p)))
    # The residual: the parent's interior points in the leaf, the inner
    # side's segment midpoints; the spokes.
    pts = [pc['q'] for pc in par if x0 - 1e-12 <= pc['q'][0] <= x0 + w + 1e-12]
    e = side_points(x0, y0, w, h, 1, SPL[ls[1]])
    pts += [((e[j][0] + e[j + 1][0]) / 2, (e[j][1] + e[j + 1][1]) / 2) for j in range(len(e) - 1)]
    pts += [(x0 + i * w / 4, y0 + j * h / 4) for i in (1, 3) for j in (1, 3)]
    # (and the cheap set's points across the split: the rank they restore)
    pts += [(x0 + i * w / 8, y0 + j * h / 4) for i in (1, 7) for j in (1, 3)]
    for p in pts:
        pc, l = find(own, *p)
        if pc is not None: rows.append(('R', row_nodes(pc, l, *p)))
    return own, rows


def quad(nodes):
    P = np.array([(x, y) for x, y, _ in nodes]); w = np.array([wk for _, _, wk in nodes])
    return min(sard(P, w, (0., 0.), o) for o in (0, 1))


def quintic(rng, scale4):
    c = {(a, d - a): rng.normal() for d in range(6) for a in range(d + 1)}
    for k in c:
        if sum(k) == 4: c[k] *= scale4
    K = max(abs(c[(a, 5 - a)]) * fa(a) * fa(5 - a) for a in range(6))
    return (lambda x, y: sum(v * x ** i * y ** j for (i, j), v in c.items())), K


def sextic(rng, box):
    f5, K5 = quintic(rng, 1.)
    a, b = rng.normal(size=2)
    # ∂x⁵(x⁶/720) = x; ∂x³∂y²(x³y³/36) = y, ∂x²∂y³ = x: within the box's radius.
    return (lambda x, y: f5(x, y) + a * x ** 6 / 720 + b * x ** 3 * y ** 3 / 36), K5 + (abs(a) + abs(b)) * box


def end_to_end(own, rows, fields, w, h):
    # (The quartic basis in the leaf's own units per axis, as clippedBound()
    # takes it: the certificate is the same for any basis, and this one keeps
    # a long leaf as well conditioned as a square.)
    mono = lambda k: (lambda x, y: (x / w) ** (4 - k) * (y / h) ** k)
    worst = 0.
    eps = [sard_bound(*zip(*n)) for _, n in rows]
    As = [np.array([apply(n, mono(k)) for k in range(5)]) for _, n in rows]
    keep = [i for i, A in enumerate(As) if np.linalg.norm(A) > 1e-12]
    for f, K in fields:
        b = np.array([abs(apply(rows[i][1], f)) + eps[i] * K for i in keep])
        A = np.array([As[i] for i in keep]) / b[:, None]
        if np.linalg.matrix_rank(A, tol=1e-10) < 5: return None
        W = A @ np.linalg.inv(A.T @ A)
        for pc in own:
            for T in split(pc['P']):
                E = np.zeros((15, 5)); vals = np.zeros((15, 10))
                for m, (i, j, k) in enumerate(B4):
                    x, y = (i * T[0][0] + j * T[1][0] + k * T[2][0]) / 4, (i * T[0][1] + j * T[1][1] + k * T[2][1]) / 4
                    l = barycentric(pc['P'], x, y)
                    for k5 in range(5): E[m, k5] = mono(k5)(x, y) - patch(pc, l, mono(k5))
                    vals[m] = [evaluate(pc['cards'][jj], *l) for jj in range(10)]
                coef, cardB = M4 @ E, M4 @ vals
                Kq = max(np.abs(W @ coef[m]).sum() for m in range(15))
                epsT = max((abs(p[0]) + abs(p[1])) ** 5 / 120 for p in T) + max(np.abs(cardB[m]) @ np.array(pc['eps']) for m in range(15))
                bound = Kq + epsT * K
                true = 0.
                for i in range(9):
                    for j in range(9 - i):
                        l3 = (i / 8, j / 8, 1 - i / 8 - j / 8)
                        x = sum(l3[k] * T[k][0] for k in range(3)); y = sum(l3[k] * T[k][1] for k in range(3))
                        true = max(true, abs(f(x, y) - patch(pc, barycentric(pc['P'], x, y), f)))
                assert true <= bound * (1 + 1e-9) + 1e-14, (true, bound)
                worst = max(worst, true / bound)
    return worst


if __name__ == '__main__':
    rng = np.random.default_rng(11)
    ratio_lo, ratio_hi, worst_e2e, short_worst, n_rows, n_cfg = np.inf, 0., 0., 0., 0, 0
    for a in (1, 2, 4, 8, 32, 128, 1024):
        wa, ea = 0., 0.
        for ls in [(0, 0, 0, 0), (1, 0, 1, 0), (0, 1, 0, 1), (2, 1, 2, 2), (2, 2, 2, 2), (1, 2, 0, 1)]:
            own, rows = configuration(a, ls, rng)
            n_cfg += 1
            # (a) every functional read: rows and the pieces' data.
            funcs = [n for _, n in rows] + [d for pc in own for d in pc['data'] if len(d) > 1]
            for n in funcs:
                q, b = quad(n), sard_bound(*zip(*n))
                assert b >= q * (1 - 1e-6) - 1e-13, (a, ls, b, q)
                if q > 1e-12:
                    ratio_lo, ratio_hi = min(ratio_lo, b / q), max(ratio_hi, b / q)
                n_rows += 1
            # (c) the square-unit bound times K·w⁵ (the short side), against
            # the remainder y⁵/120 (K = 1) on the same functionals.
            w = 1 / a
            for _, n in rows:
                sq = sard_bound(*zip(*[(x / w, y, wk) for x, y, wk in n]))
                true = abs(apply(n, lambda x, y: y ** 5 / 120))
                if sq * w ** 5 > 0: wa = max(wa, true / (sq * w ** 5))
            # (b) end to end.
            box = max(max(abs(x), abs(y)) for _, n in rows for x, y, _ in n)
            fields = [quintic(rng, s) for s in (1., 1e-3, 30.)] + [sextic(rng, box)]
            e = end_to_end(own, rows, fields, 1 / a, 1.)
            assert e is not None, (a, ls)
            ea = max(ea, e)
        worst_e2e, short_worst = max(worst_e2e, ea), max(short_worst, wa)
        print(f'aspect {a:5d}: end to end, true/bound at most {ea:.3f}; short-side scaling, true/bound up to {wa:.3g}')
    print(f'(a) {n_rows} functionals on {n_cfg} configurations: run-time bound / quadrature in [{ratio_lo:.4f}, {ratio_hi:.4f}]')
    print(f'(b) the certificate holds on every configuration, the true error at most {worst_e2e:.3f} of the bound')
    print(f'(c) the square-unit bound with the short side fails: up to {short_worst:.3g} times exceeded')
