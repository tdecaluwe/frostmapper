# SARD_DELTA.T (core/smoothness.js) as a proven sup over the leaf, in the
# tables' model (sard_fixed.py: a square leaf of side 1, its centre c, every
# vertex's data by one stencil at spacing SPACING = 1/2; the 81 fans, sides
# split to quarters at most; stencils c0, c1, c2, o1, o2). sard_fixed.py took
# T as the largest Sard bound at 15 points per piece (tgrid 4), a sample of
# the sup, not a bound on it.
#
# The bound. For f with every 5th partial within K (K = 1 here), R = f − T4
# (T4 the Taylor quartic at c) and the patch of R's data, the error
# g(p) = R(p) − patch(R)(p) on a piece. At any point q, |g(q)| ≤ sard(l_q)
# (l_q = δ_q − Σ_j card_j(q)·d_j, the whole functional: Sard's bound,
# bernstein_sard.py, an upper bound). Between points, g is Lipschitz:
#   |∂x g| ≤ |∂x R| + Σ_j |∂x card_j|·|d_j(R)|,
#   |∂x R(p)| ≤ (|p − c|₁)⁴/4! (∂x R is the Taylor remainder of order 4 of
#   ∂x f, whose 4th partials are 5th partials of f), convex in p, so at most
#   its value at a corner of the part; |∂x card_j| (a quadratic) at most its
#   Bernstein coefficients' largest on the part; |d_j(R)| ≤ ε_j, the datum's
#   own Sard bound. The same in y. So on a triangle τ of corners q_i,
#   sup_τ |g| ≤ max_i sard(l_(q_i)) + 2/3 · max_i,j (G_x·|Δx_ij| + G_y·|Δy_ij|)
# (reach() below: every point of τ is that close to a corner).
# Two passes per stencil (the configurations up to the leaf's symmetries,
# canonical()): first the largest sard(l_q) at the corners of each piece
# split in 64 (a sample: the sup is at least it), then branch and bound
# against the target, the stencil's MODEL_T (core/surface_builder.js;
# o1's is SARD_DELTA.T): each piece split in 16, a part split in 4 while
# its bound is above the target, LEVELS[kind] levels more at most (8 for
# o1; the central stencils' sups are smaller against the Lipschitz term,
# 11). The result per stencil is the largest part's bound (proved: at most
# the target where every part got there). (o1's rows were made against
# 1.02 times its largest sample, a lower target: bounds as valid, its parts
# split further.)
#
# ORDER=4 (environment): the order-4 acceptance's MODEL_T4 (surface_builder.js,
# docs/bezier-surface.md §3.16). Every 4th partial within K, R = f − T3 and
# |∂x R(p)| ≤ (|p − c|₁)³/3!; Sard's bound at order 4 (bernstein_sard.py with
# ORDER=4); the target per stencil MODEL_T4; rows in sard_t_sup_o4.jsonl.
#   python3 sard_t_sup.py sample|prove KIND I N  (chunks; see the end)
#   python3 sard_t_sup.py > sard_t_sup.out
#   ORDER=4 python3 sard_t_sup.py > sard_t_sup_o4.out
import sys, os, re, itertools, json, numpy as np
from math import factorial as fa
D = os.path.dirname(os.path.abspath(__file__))
for d in ('.', '../aniso', '../aniso_k', '../smooth'): sys.path.insert(0, os.path.join(D, d))
from bernstein_sard import sard_bound
from clipped import cards
from model import barycentric, evaluate, INTERIOR
from sard import STENCILS
import stretched as S

SPL = [[], [.5], [.25, .5, .75]]
SPACING = .5
CORE = os.path.join(D, '..', '..', '..', 'core')
ORD = int(os.environ.get('ORDER', '5'))
MODEL_T = dict(zip(('c0', 'c1', 'c2', 'o1'), json.loads(re.search(r'const MODEL_T%s = (\[.*?\])' % ('4' if ORD == 4 else ''), open(os.path.join(CORE, 'surface_builder.js')).read()).group(1).replace('[.', '[0.').replace(' .', ' 0.'))))
LEVELS = {'c0': 11, 'c1': 11, 'c2': 11, 'o1': 8}


def leaf(kind, ls):
    t, w = STENCILS[kind]
    memo = {}

    def data(p):
        k = (round(p[0], 12), round(p[1], 12))
        if k not in memo:
            memo[k] = [[(p[0], p[1], 1.)],
                       [(p[0] + a * SPACING, p[1], b / SPACING) for a, b in zip(t, w)],
                       [(p[0], p[1] + a * SPACING, b / SPACING) for a, b in zip(t, w)]]
        return memo[k]
    out = []
    for P in S.fan(-.5, -.5, 1., 1., [SPL[k] for k in ls]):
        d = []
        for p in P: d += data(p)
        q = tuple(sum(INTERIOR[k] * P[k][a] for k in range(3)) for a in (0, 1))
        d.append([(q[0], q[1], 1.)])
        out.append(dict(P=P, data=d, cards=cards(P, INTERIOR), eps=[sard_bound(*zip(*n)) for n in d]))
    return out


def point_bound(pc, q):
    nodes = S.row_nodes(pc, barycentric(pc['P'], *q), *q)
    return sard_bound(*zip(*nodes))


def d_card(pc, j, q, axis, h=1e-3):
    # ∂card_j along an axis at q: the 4-point difference, exact on cubics.
    def at(t):
        x = (q[0] + t, q[1]) if axis == 0 else (q[0], q[1] + t)
        return evaluate(pc['cards'][j], *barycentric(pc['P'], *x))
    return (-at(2 * h) + 8 * at(h) - 8 * at(-h) + at(-2 * h)) / (12 * h)


def lipschitz(pc, tau, dmemo):
    # (G_x, G_y): |∂x g|, |∂y g| at most these on τ (dmemo: d_card's
    # values kept by point).
    def dc(j, p, axis):
        key = (j, axis, round(p[0], 12), round(p[1], 12))
        if key not in dmemo: dmemo[key] = d_card(pc, j, p, axis)
        return dmemo[key]
    a, b, c = tau
    mids = [((a[0] + b[0]) / 2, (a[1] + b[1]) / 2), ((b[0] + c[0]) / 2, (b[1] + c[1]) / 2), ((c[0] + a[0]) / 2, (c[1] + a[1]) / 2)]
    G = []
    for axis in (0, 1):
        g = max(abs(p[0]) + abs(p[1]) for p in tau) ** (ORD - 1) / fa(ORD - 1)
        for j in range(10):
            if pc['eps'][j] == 0: continue
            v = [dc(j, p, axis) for p in tau]
            m = [dc(j, p, axis) for p in mids]
            # Degree-2 Bernstein coefficients on τ: the vertices' values,
            # and per edge 2·f(mid) − (f(end) + f(end))/2.
            coef = v + [2 * m[0] - (v[0] + v[1]) / 2, 2 * m[1] - (v[1] + v[2]) / 2, 2 * m[2] - (v[2] + v[0]) / 2]
            g += max(abs(x) for x in coef) * pc['eps'][j]
        G.append(g)
    return G


def reach(G, tau):
    # The largest G-weighted distance |p − q|_G = G_x·|Δx| + G_y·|Δy| from a
    # point p of τ to its nearest corner: p = Σ λ_i q_i, so
    #   min_i |p − q_i|_G ≤ Σ_i λ_i |p − q_i|_G ≤ Σ_i,j λ_i λ_j |q_j − q_i|_G
    #   ≤ 2·(λ_1λ_2 + λ_1λ_3 + λ_2λ_3)·D ≤ 2D/3,
    # D the longest side in |·|_G.
    D = max(G[0] * abs(u[0] - v[0]) + G[1] * abs(u[1] - v[1]) for u in tau for v in tau)
    return 2 * D / 3


def split(tau):
    a, b, c = tau
    ab, bc, ca = [tuple((u[i] + v[i]) / 2 for i in (0, 1)) for u, v in ((a, b), (b, c), (c, a))]
    return [(a, ab, ca), (ab, b, bc), (ca, bc, c), (ab, bc, ca)]


def job(args):
    # target None: the largest sard(l_q) over the pieces split in 64 (a
    # sample). Else the proved sup: each piece split in 16, a part split
    # in 4 while its bound is above target, LEVELS[kind] more at most; the
    # largest part's bound (at most target where every part got there).
    kind, ls, target = args
    own = leaf(kind, ls)
    memo, dmemo = {}, [{} for _ in own]
    def val(pc, k, q):
        key = (k, round(q[0], 12), round(q[1], 12))
        if key not in memo: memo[key] = point_bound(pc, q)
        return memo[key]
    work, sample = [], 0.
    for k, pc in enumerate(own):
        parts = [tuple(map(tuple, pc['P']))]
        for _ in range(3 if target is None else 2): parts = [t for p in parts for t in split(p)]
        for t in parts:
            vs = [val(pc, k, q) for q in t]
            sample = max(sample, *vs)
            work.append((k, t, 0, max(vs)))
    if target is None: return kind, ls, sample, None
    proved = 0.
    while work:
        k, t, lev, top = work.pop()
        pc = own[k]
        bound = top + reach(lipschitz(pc, t, dmemo[k]), t)
        if bound <= target or lev >= LEVELS[kind]:
            proved = max(proved, bound)
            continue
        for s in split(t):
            vs = [val(pc, k, q) for q in s]
            sample = max(sample, *vs)
            work.append((k, s, lev + 1, max(vs)))
    return kind, ls, sample, proved


def canonical(kind, ls):
    # The leaf's symmetries that keep its stencils (sides 0 bottom, 1 right,
    # 2 top, 3 left): the central c0, c1, c2 all 8 of the square's (the
    # rotations and reflections of the side cycle), the one-sided o1 (both
    # axes forward) the diagonal reflection x ↔ y alone (sides 0 ↔ 3,
    # 1 ↔ 2), and o2 is o1 turned by a half turn (sides i → i + 2): the
    # same sup. The least of the images stands for each class.
    if kind == 'o2': return None
    a, b, c, d = ls
    images = [(d, c, b, a)] if kind == 'o1' else [r for k in range(4) for r in ((ls[k:] + ls[:k]), (ls[k:] + ls[:k])[::-1])]
    return min([ls] + images) == ls


if __name__ == '__main__':
    # In chunks (one process each, any order), then summarised:
    #   python3 sard_t_sup.py sample KIND I N     the I-th of N parts of KIND's classes
    #   python3 sard_t_sup.py prove KIND I N      (after every sample: the target
    #                                            is KIND's MODEL_T)
    #   python3 sard_t_sup.py > sard_t_sup.out
    # (results appended to sard_t_sup.jsonl)
    fans = list(itertools.product(range(3), repeat=4))
    out = os.path.join(D, 'sard_t_sup.jsonl' if ORD == 5 else f'sard_t_sup_o{ORD}.jsonl')
    kinds = ('c0', 'c1', 'c2', 'o1')
    rows = [json.loads(l) for l in open(out)] if os.path.exists(out) else []
    sampled = {}
    for mode, k, ls, v in rows:
        if mode == 'sample': sampled[k] = max(sampled.get(k, 0.), v)
    if sys.argv[1:2] in (['sample'], ['prove']):
        mode, kind, i, n = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
        target = None if mode == 'sample' else MODEL_T[kind]
        for ls in [ls for ls in fans if canonical(kind, ls)][i::n]:
            k, ls, sample, proved = job((kind, ls, target))
            with open(out, 'a') as f: f.write(json.dumps([mode, k, ls, float(sample if mode == 'sample' else proved)]) + '\n')
        sys.exit(0)
    want = {(kind, ls) for kind in kinds for ls in fans if canonical(kind, ls)}
    for mode in ('sample', 'prove'):
        got = {(k, tuple(ls)) for m, k, ls, _ in rows if m == mode}
        assert want <= got, f'{len(want - got)} classes not {mode}d'
    print(f'{len(want)} classes (c0, c1, c2: 21 each; o1: 45; o2 is o1 turned)')
    worst = {}
    for mode, k, ls, v in rows:
        if mode == 'prove' and v > worst.get(k, (0,))[0]: worst[k] = (v, ls)
    for kind in kinds:
        p, ls = worst[kind]
        print(f'{kind}: T at most {p:.5f} (proved; the largest sampled bound {sampled[kind]:.5f}, the target MODEL_T {MODEL_T[kind]}), fan {ls}')
    print(f'{"SARD_DELTA.T" if ORD == 5 else "MODEL_T" + str(ORD)} ≥ {max(v[0] for v in worst.values()):.5f}')
    # The constants hold them.
    for kind in kinds: assert worst[kind][0] <= MODEL_T[kind], (kind, worst[kind][0], MODEL_T[kind])
    if ORD != 5:
        print(f'MODEL_T{ORD} {list(MODEL_T.values())} holds them')
        sys.exit(0)
    delta_t = float(re.search(r'SARD_DELTA = Object.freeze\(\{.*?T: ([.\d]+)\}', open(os.path.join(CORE, 'smoothness.js')).read()).group(1))
    assert max(MODEL_T.values()) <= delta_t
    print(f'MODEL_T {list(MODEL_T.values())} and SARD_DELTA.T {delta_t} hold them')
