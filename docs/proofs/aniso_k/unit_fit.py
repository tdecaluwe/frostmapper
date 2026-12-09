# The fit bound on a rectangle under the smoothness per partial
# (core/surface_builder.js fitBound() with kappa and #fitTail(),
# Smoothness.unit(); docs/bezier-surface.md §3.13).
#
# The claim. A leaf W × H (coordinates) about its centre c, its data exact
# on quartics (4th-order stencils), the K_ab bounding |∂x^a ∂y^b f| on the
# box within 3/2 sides of c per axis: every node the fit reads (FIT_POINTS,
# at most 3/2 sides out; the vertices' stencil nodes, a vertex 1/2 out and
# its stencil 2·SPACING = 1 side at most), the segments from c to them
# (Taylor) and Sard's lines (x then y, or y then x, from c). Map it to the
# unit square, u = (x − c_x)/W, v = (y − c_y)/H, g(u, v) = f(x, y):
#   ∂u^a ∂v^b g = W^a·H^b·∂x^a ∂y^b f,   |·| ≤ r_ab = K_ab·W^a·H^b ≤ r = max r_ab,
# so in (u, v) the leaf is a unit square under the single K r, with
# weights κ̃_ab = r_ab/r. The patches are affine-invariant (cubic Bézier
# triangles of values and gradients, the centre through a barycentric
# point). With f = T4 + R (T4 the Taylor quartic at c):
#   - the patch error of T4 is its quartic part's, Σ_q c_q·(fan's error on
#     u^(4−q) v^q), each within FIT_SUP[q] (docs/proofs/smooth/mono.py, any
#     side split to quarters; the stencils are exact on quartics, so it is
#     the same on the rectangle as on the square);
#   - the fit's coefficients ĉ_q = W_q·f are within β_q·r of c_q, β_q =
#     Σ_i |W_qi|·Σ_a C(5, a)·|u_i|^a·|v_i|^(5−a)·κ̃_(a,5−a)/120 (Taylor's
#     theorem in (u, v), taylorBound());
#   - the patch error of R: the tabled δ_T·r would hold if every vertex
#     had the same stencil at the same spacing (sard_fixed.py's model), but
#     the builder's vertices do not (one-sided near the domain's end,
#     finer where a neighbour is finer): the table's derivation, a Sard
#     bound of the whole functional, gives up to about 3.6 times δ_T·r on
#     those ((b); no field attaining it is known: the 1-D extremal ones stay
#     below δ_T). So it is bounded at run time, as the clipped certificate's parts are
#     (#partSard(): Taylor's term at the piece's corners plus the cardinal
#     patches' Bernstein coefficients times each datum's weighted Sard
#     bound; per_partial.py checks those bounds).
#
# This script checks, on leaves of aspect W/H from 1/16 to 16, every side
# split to quarters at most (the 81 fans), random stencils per vertex and
# axis (c0, c1, c2, o1, o2, at SPACING times the side or up to 8 times
# finer), and per-partial profiles (x only, geometric, isotropic, y only,
# x with a 1e-3 y part):
#   (a) FIT_SUP: each quartic u^(4−q) v^q's sup patch error on the
#       rectangle (exact data) ≤ FIT_SUP[q];
#   (b) the tail's parts: every datum's weighted Sard bound (sard_w) ≥ the
#       quadrature of its kernels (per partial, so each profile is a dot
#       product); and, reported, not used: the whole true-error functional
#       on 15 points of every piece (as sard_fixed.py) against δ_T·r, by the
#       table's own method (its Sard bound) and on the extremal 1-D fields
#       g(x), g(y) (attained); all 81 fans at aspects 1/4, 1, 4, every 4th
#       at 1/16, 1/2, 2, 16;
#   (c) end to end: random quintics with exact K_ab (and lower terms), the
#       fit's data at FIT_POINTS (all, and random subsets of 15 or more):
#       the true sup error over the leaf ≤ fitBound()'s e with the tail;
#   (d) core/smoothness.js unit() and taylorBound() against this port.
#   python3 unit_fit.py > unit_fit.out
import sys, os, re, ast, itertools, json, subprocess, numpy as np
from math import factorial as fa, comb
D = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, D)
for d in ('../aniso', '../k_clip', '../smooth'): sys.path.insert(0, os.path.join(D, d))
import stretched as S
from per_partial import taylor_w, sard_w
from clipped import B4, M4
from model import barycentric, evaluate, INTERIOR
from clipped import cards
from sard import STENCILS as ALL, l1_line
from multiprocessing import Pool

CORE = os.path.abspath(os.path.join(D, '..', '..', '..', 'core'))
SRC = open(os.path.join(CORE, 'surface_builder.js')).read()
SM = open(os.path.join(CORE, 'smoothness.js')).read()
FIT_POINTS = ast.literal_eval(re.search(r'const FIT_POINTS = (\[.*?\]\])\n', SRC, re.S).group(1))
FIT_TERMS = ast.literal_eval(re.search(r'const FIT_TERMS = (\[.*?\]\])\n', SRC).group(1))
FIT_SUP = ast.literal_eval(re.search(r'const FIT_SUP = (\[.*?\])\n', SRC).group(1))
DELTA_T = float(re.search(r'SARD_DELTA = Object.freeze\(\{.*?T: ([.\d]+)\}', SM).group(1))
SPACING = .5
KINDS = ['c0', 'c1', 'c2', 'o1', 'o2']
MODEL_T = ast.literal_eval(re.search(r'const MODEL_T = (\[.*?\])', SRC).group(1))
MODELS = ast.literal_eval(re.search(r'const MODELS = (\[.*?\]\])\n', SRC).group(1))
SPL = [[], [.5], [.25, .5, .75]]
PROFILES = [[1, 0, 0, 0, 0, 0], [1, .3, .09, .027, .0081, .00243], [1, 1, 1, 1, 1, 1], [0, 0, 0, 0, 0, 1], [1, 0, 0, 0, 0, 1e-3]]


class Data:
    """[f, ∂x, ∂y] functionals per vertex: a stencil per axis (kind, and
    spacing SPACING·side/2^j), drawn once per vertex."""
    def __init__(self, rng, W, H, fine=True):
        self.rng, self.W, self.H, self.fine, self.memo = rng, W, H, fine, {}

    def at(self, p):
        k = (round(p[0], 12), round(p[1], 12))
        if k not in self.memo:
            d = [[(p[0], p[1], 1.)]]
            for axis, size in ((0, self.W), (1, self.H)):
                t, wt = ALL[self.rng.choice(KINDS)]
                s = SPACING * size / 2 ** (self.rng.integers(0, 4) if self.fine else 0)
                d.append([(p[0] + k_ * s, p[1], wk / s) if axis == 0 else (p[0], p[1] + k_ * s, wk / s) for k_, wk in zip(t, wt)])
            self.memo[k] = d
        return self.memo[k]


def leaf(rng, W, H, ls, fine=True):
    data = Data(rng, W, H, fine)
    out = []
    for P in S.fan(-W / 2, -H / 2, W, H, [SPL[k] for k in ls]):
        d = []
        for p in P: d += data.at(p)
        q = tuple(sum(INTERIOR[k] * P[k][a] for k in range(3)) for a in (0, 1))
        d.append([(q[0], q[1], 1.)])
        out.append(dict(P=P, data=d, cards=cards(P, INTERIOR), q=q))
    return out


def grid(P, n):
    for i in range(n + 1):
        for j in range(n + 1 - i):
            l = (i / n, j / n, 1 - i / n - j / n)
            yield l, (sum(l[k] * P[k][0] for k in range(3)), sum(l[k] * P[k][1] for k in range(3)))


def sup_error(own, f, n=8):
    return max(abs(f(*x) - S.patch(pc, l, f)) for pc in own for l, x in grid(pc['P'], n))


def unit_r(K, W, H):
    r_ab = [K[5 - a] * W ** a * H ** (5 - a) for a in range(6)]   # index 5 − a: K[0] = K50
    r = max(r_ab)
    return r, [r_ab[5 - n] / r for n in range(6)]                  # κ̃ in K's order


def model_leaf(own, W, H, mx, my):
    # The leaf's pieces with the model's data: at every vertex the stencils
    # KINDS[mx] along x and KINDS[my] along y, at SPACING times the sides.
    out = []
    for pc in own:
        d = []
        for p in pc['P']:
            d.append([(p[0], p[1], 1.)])
            for axis, kind, size in ((0, mx, W), (1, my, H)):
                t, wt = ALL[KINDS[kind]]
                sp = SPACING * size
                d.append([(p[0] + k_ * sp, p[1], wk / sp) if axis == 0 else (p[0], p[1] + k_ * sp, wk / sp) for k_, wk in zip(t, wt)])
        d.append(pc['data'][9])
        out.append(dict(pc, data=d))
    return out


def tail(own, K, W, H):
    # #fitTail(): the less of
    # - per piece, Taylor's term at its corners plus the cardinal patches'
    #   Bernstein coefficients on it times each datum's weighted Sard bound
    #   (#partSard()); the largest;
    # - per model (MODELS), MODEL_T·K·L⁵ (K the largest K_ab, L the longer
    #   side) plus, per piece, the cardinal patches' Bernstein coefficients
    #   times the weighted Sard bound of each datum less the model's; the
    #   largest;
    # (coordinates about c: K itself, no L).
    top, Kmax, L = 0., max(K), max(W, H)
    mods = [model_leaf(own, W, H, mx, my) for mx, my, _ in MODELS]
    corr = [0.] * len(MODELS)
    for i, pc in enumerate(own):
        peps = np.array([sard_w(*zip(*d), K) for d in pc['data']])
        vals = np.array([[evaluate(pc['cards'][j], i_ / 4, jj / 4, k / 4) for j in range(10)] for i_, jj, k in B4])
        B = np.abs(M4 @ vals)
        P = pc['P']
        top = max(top, taylor_w(max(abs(p[0]) for p in P), max(abs(p[1]) for p in P), K) + max(B @ peps))
        for m, mod in enumerate(mods):
            deps = np.array([sard_w(*zip(*(d + [(x, y, -w) for x, y, w in e])), K) if len(d) > 1 else 0. for d, e in zip(pc['data'], mod[i]['data'])])
            corr[m] = max(corr[m], max(B @ deps))
    return min([top] + [MODEL_T[t] * Kmax * L ** 5 + c for (_, _, t), c in zip(MODELS, corr)])


def fit_bound(f, W, H, r, kap, keep, tl):
    U = [FIT_POINTS[i] for i in keep]
    F = np.array([f(u * W, v * H) for u, v in U])
    A = np.array([[u ** a * v ** b for a, b in FIT_TERMS] for u, v in U])
    Wm = np.linalg.inv(A.T @ A) @ A.T
    e = 0.
    for q in range(5):
        row = Wm[10 + q]
        beta = sum(abs(row[k]) * taylor_w(abs(U[k][0]), abs(U[k][1]), kap) for k in range(len(U)))
        e += FIT_SUP[q] * (abs(row @ F) + beta * r)
    return e + tl


def quad_parts(nodes):
    # Per order, the quadrature of each partial's kernels (rows; G_i): x
    # then y about c = 0 (rows ∂x⁵, G_i ∂x^i∂y^(5−i)), then y then x.
    out = []
    for P in ([(x, y) for x, y, _ in nodes], [(y, x) for x, y, _ in nodes]):
        w = [wk for _, _, wk in nodes]
        rows = {}
        for (x, y), wk in zip(P, w): rows.setdefault(round(y, 12), []).append((x, wk))
        out.append([sum(l1_line(r, 0., 4) for r in rows.values())] + [l1_line([(y, wk * x ** i / fa(i)) for (x, y), wk in zip(P, w)], 0., 4 - i) for i in range(5)])
    return out


def weighted(parts, K):
    p0, p1 = parts
    return min(K[0] * p0[0] + sum(K[5 - i] * p0[1 + i] for i in range(5)), K[5] * p1[0] + sum(K[i] * p1[1 + i] for i in range(5)))


def against(nodes, parts, prof):
    # Sard's weighted bound s against the quadrature q of the same kernels:
    # (s + ρ)/q, or None where q ≤ ρ. ρ bounds q's rounding: the kernels are
    # signed sums of terms w_k·(x_k − c)^i/i!·(…)^(4−i), which cancel (each
    # stencil is exact on quartics), so a kernel can be 0 or far below its
    # terms, which reach 8⁴/4! = 170 times the weights at 8 sides out. A
    # difference along x on the line y = −8 reads one y, so on the profile
    # ∂y⁵ alone its kernel is exactly 0 (Sard's bound 0), yet the
    # quadrature gives 1e-13. A difference along y on x = −8 with
    # K05 = 1e-3 has quadrature 2.03460e-9 against Sard's 2.03451e-9. M is
    # the quadrature with |w_k|; q's rounding is taken as at most 64 ulps of
    # it: ρ = 64·2⁻⁵²·M (the cases above are off by 1e-13 at M = 4,733,
    # ρ = 7e-11).
    q = weighted(parts, prof)
    rho = 64 * 2. ** -52 * weighted(quad_parts([(x, y, abs(w)) for x, y, w in nodes]), prof)
    return (sard_w(*zip(*nodes), prof) + rho) / q if q > rho else None


def job_b(args):
    a, ls, seed = args
    rng = np.random.default_rng(seed)
    W, H = (a, 1.) if a >= 1 else (1., 1 / a)
    own = leaf(rng, W, H, ls)
    lo, table, flat, n = np.inf, 0., 0., 0
    # (e) The models: each model's whole true-error functional by quadrature
    # against MODEL_T·r (r = unit_r(): the sup holds on the unit square;
    # the model's data at SPACING times the rectangle's sides is the
    # square's, mapped); and each datum less the model's: its weighted Sard
    # bound against the quadrature of its kernels (at least it). With those
    # the model tail is the triangle inequality on values: |g(q)| ≤
    # |model's(R)| + Σ_j |card_j(q)|·|(m_j − d_j)(R)|.
    mods = [model_leaf(own, W, H, mx, my) for mx, my, _ in MODELS]
    model, split = 0., np.inf
    for i, pc in enumerate(own):
        for mod in mods:
            for d, e in zip(pc['data'], mod[i]['data']):
                if len(d) < 2: continue
                nodes = d + [(u, v, -w) for u, v, w in e]
                parts = quad_parts(nodes)
                for prof in PROFILES:
                    v = against(nodes, parts, prof)
                    if v is not None: split = min(split, v)
        for l, x in grid(pc['P'], 4):
            for (_, _, t), mod in zip(MODELS, mods):
                mine = quad_parts(S.row_nodes(mod[i], l, *x))
                for prof in PROFILES:
                    model = max(model, weighted(mine, prof) / (MODEL_T[t] * unit_r(prof, W, H)[0]))
    # The tail's parts: each datum's weighted Sard bound against the
    # quadrature of its own kernels, up to the quadrature's rounding
    # (against()).
    for pc in own:
        for d in pc['data']:
            if len(d) < 2: continue
            parts = quad_parts(d)
            for prof in PROFILES:
                v = against(d, parts, prof)
                if v is not None: lo = min(lo, v)
            n += 1
    # The table's own method (the Sard bound of the whole functional) and
    # the 1-D extremal fields g(x), g(y), |g⁽⁵⁾| ≤ K05 or K50 (attained),
    # against δ_T·r.
        for l, x in grid(pc['P'], 4):
            nodes = S.row_nodes(pc, l, *x)
            parts = quad_parts(nodes)
            for prof in PROFILES:
                r = unit_r(prof, W, H)[0]
                table = max(table, weighted(parts, prof) / (DELTA_T * r))
                flat = max(flat, max(prof[0] * l1_line([(u, w) for u, _, w in nodes], 0., 4), prof[5] * l1_line([(v, w) for _, v, w in nodes], 0., 4)) / (DELTA_T * r))
    return a, lo, table, flat, n, model, split


def quintic(rng, prof):
    c = {(a, d - a): rng.normal() for d in range(5) for a in range(d + 1)}
    for a in range(6): c[(a, 5 - a)] = rng.normal() * prof[5 - a]
    K = [abs(c[(5 - n, n)]) * fa(5 - n) * fa(n) for n in range(6)]
    return (lambda x, y: sum(v * x ** i * y ** j for (i, j), v in c.items())), K


if __name__ == '__main__':
    rng = np.random.default_rng(23)
    aspects = [2. ** k for k in range(-4, 5)]
    fans = list(itertools.product(range(3), repeat=4))
    # (a) FIT_SUP on every fan of every aspect (exact gradients: a quartic's
    # stencil data is exact).
    supa = [0.] * 5
    for a in aspects:
        W, H = (a, 1.) if a >= 1 else (1., 1 / a)
        for ls in fans:
            own = leaf(rng, W, H, ls)
            for q in range(5):
                f = lambda x, y, q=q: (x / W) ** (4 - q) * (y / H) ** q
                supa[q] = max(supa[q], sup_error(own, f, 6))
    for q in range(5): assert supa[q] <= FIT_SUP[q], (q, supa[q])
    print('(a) %d fans x %d aspects: sup patch error of u^(4-q) v^q at most %s (FIT_SUP %s)'
          % (len(fans), len(aspects), [round(float(s), 5) for s in supa], FIT_SUP))
    # (b) δ_T per partial, quadrature, on the rectangle as it is.
    jobs = [(a, ls, 1000 * i + j) for i, a in enumerate(aspects) for j, ls in enumerate(fans if a in (.25, 1., 4.) else fans[::4])]
    lo, tab, flat, nb, worst_m, worst_s = np.inf, {}, {}, 0, 0., np.inf
    with Pool(1) as pool:
        for a, lv, tv, fv, n, mv, sv in pool.imap_unordered(job_b, jobs):
            lo = min(lo, lv); tab[a] = max(tab.get(a, 0.), tv); flat[a] = max(flat.get(a, 0.), fv); nb += n
            worst_m, worst_s = max(worst_m, mv), min(worst_s, sv)
    assert lo >= 1 - 1e-6, lo
    assert worst_m <= 1 + 1e-9 and worst_s >= 1 - 1e-6, (worst_m, worst_s)
    print(f'(b) {nb} data functionals x {len(PROFILES)} profiles: weighted Sard bound at least {lo:.4f} of the quadrature (the tail is an upper bound);')
    print('    the whole true-error functional against the table delta_T*r, per aspect W/H, by the table\'s own method (Sard): '
          + ', '.join(f'{a:g} {tab[a]:.3f}' for a in aspects))
    print('    and on the extremal 1-D fields (attained): ' + ', '.join(f'{a:g} {flat[a]:.3f}' for a in aspects))
    print(f'(e) the models ({len(MODELS)}), on 15 points of every piece, every profile: their whole functional by quadrature at most {worst_m:.3f} of MODEL_T*r;')
    print(f'    each datum less the model\'s: weighted Sard bound at least {worst_s:.4f} of the quadrature')
    # (c) end to end.
    worst_c, nc = 0., 0
    for a in aspects:
        W, H = (a, 1.) if a >= 1 else (1., 1 / a)
        for ls in [fans[i] for i in rng.choice(len(fans), 6, replace=False)]:
            own = leaf(rng, W, H, ls)
            for prof in PROFILES:
                for _ in range(2):
                    f, K = quintic(rng, prof)
                    r, kap = unit_r(K, W, H)
                    if r == 0: continue
                    true, tl = sup_error(own, f), tail(own, K, W, H)
                    for keep in [list(range(len(FIT_POINTS)))] + [sorted(rng.choice(len(FIT_POINTS), rng.integers(15, len(FIT_POINTS)), replace=False)) for _ in range(2)]:
                        A = np.array([[FIT_POINTS[i][0] ** p * FIT_POINTS[i][1] ** s for p, s in FIT_TERMS] for i in keep])
                        if np.linalg.matrix_rank(A) < 15: continue
                        e = fit_bound(f, W, H, r, kap, keep, tl)
                        assert true <= e * (1 + 1e-9), (a, ls, prof, true, e)
                        worst_c = max(worst_c, true / e)
                        nc += 1
    print(f'(c) {nc} fits: the true error at most {worst_c:.3f} of the fit bound')
    # (d) the JS against this port.
    cases = []
    for t in range(100):
        K = list(rng.choice([0, .01, .3, 1, 7], 6) * 10. ** rng.integers(-3, 4)); K[rng.integers(6)] += 1
        w, h = 2. ** rng.integers(-6, 3), 2. ** rng.integers(-6, 3)
        r, kap = unit_r(K, w, h)
        u, v = rng.uniform(-1.5, 1.5, 2)
        cases.append(dict(K=K, w=w, h=h, r=r, kap=kap, u=u, v=v, t=taylor_w(abs(u), abs(v), kap)))
    js = """
    import {Smoothness, taylorBound} from '""" + os.path.join(CORE, 'smoothness.js') + """'
    import fs from 'node:fs'
    const cs = JSON.parse(fs.readFileSync(0, 'utf8'))
    let wr = 0, wk = 0, wt = 0
    for (const c of cs) {
      // (extent 0…64 on a 64 grid: grid units are coordinates)
      const s = new Smoothness(c.K, [0, 0, 64, 64], 64, false), u = s.unit(32 - c.w / 2, 32 - c.h / 2, c.w, c.h)
      // (r rounded up from the exact, through partials()' weights. The
      // bound reads r·κ̃_ab, the K_ab·W^a·H^b it stands for, and r·Taylor:
      // those are what must not fall below the exact. κ̃ alone can, by the
      // rounding of r: κ̃ = K_ab·W^a·H^b/r, rounded up to 30 bits, is below
      // the exact by up to 2^-29 relative where r was rounded up more than
      // that partial.)
      if (!u.kappa || u.r < c.r * (1 - 1e-15)) wr = Infinity
      wr = Math.max(wr, (u.r - c.r) / c.r)
      for (let i = 0; i < 6; i++) { const e = c.r * c.kap[i], d = u.r * u.kappa[i] - e; if (d < -1e-15 * e) wk = Infinity; wk = Math.max(wk, e > 0 ? d / e : 0) }
      const t = taylorBound(c.u, c.v, u.kappa)
      wt = Math.max(wt, (c.r * c.t - u.r * t) / (c.r * c.t))
    }
    console.log(`100 leaves: unit() r and r times each weight never below the exact ones (above by at most ${wr.toExponential(1)} and ${wk.toExponential(1)} relative); r times the Taylor term never below the exact one by more than ${Math.max(0, wt).toExponential(1)} relative`)
    if (!(wr < 1e-6 && wk < 1e-6 && wt < 1e-12)) process.exit(1)
    """
    rj = subprocess.run(['node', '--input-type=module', '-e', js], input=json.dumps(cases), capture_output=True, text=True)
    assert rj.returncode == 0, rj.stdout + rj.stderr
    print('(d) ' + rj.stdout.strip())
