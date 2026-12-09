# The smoothness per partial (core/smoothness.js: [K50, K41, K32, K23,
# K14, K05], K_ab ≥ |∂x^a ∂y^b f| on a box; docs/bezier-surface.md §3.13).
#
# The bound. As stretched.py: a functional l(f) = Σ w_k f(p_k) exact on
# quartics, nodes in leaf units z = (p − c)/L, has by Sard's kernel theorem
# (x then y)
#   l(R) = Σ_rows ∫ H_row ∂x⁵R + Σ_i ∫ G_i ∂x^i ∂y^(5−i) R(c_x, ·),
# R = f − T4. Each integral reads one partial, within its own K_ab on B
# (the kernels' lines run inside B), and every 5th partial scales by L⁵ in
# z alike (a + b = 5), so
#   |l(R)| ≤ L⁵·(K50·Σ‖H_row‖₁ + Σ_i K_(i,5−i)·‖G_i‖₁)
#          = K·L⁵·(κ50·Σ‖H_row‖₁ + Σ_i κ_(i,5−i)·‖G_i‖₁),
# κ_ab = K_ab/K, K = max K_ab; y then x is the mirror (rows ∂y⁵: κ05, G_i
# ∂x^(5−i)∂y^i: κ_(5−i,i)), and the less of the two holds. sardBound(…,
# kappa) is that with each ‖·‖₁ bounded by Bernstein coefficients, as
# unweighted (bernstein_sard.py); a zero weight drops its kernel.
#
# The Taylor term on a part T (#partSard): by Taylor's theorem along the
# segment from c, R(p) = Σ_a C(5, a)·dx^a·dy^(5−a)·∂x^a∂y^(5−a) f(ξ)/5!,
# so |R(p)| ≤ K·L⁵·Σ_a C(5, a)·|dx|^a·|dy|^(5−a)·κ_(a,5−a)/120
# (taylorBound()). |dx|^a·|dy|^b is not convex, so its sup over T is taken
# through the largest |dx| and the largest |dy| over T, each convex, hence
# at a corner. With all κ = 1 both reduce to the single-K bounds.
#
# This script checks, on the one-axis configurations of stretched.py
# (aspects 1 to 256, side vertices none to quarters), for profiles x only,
# geometric (.3^b), isotropic, y only, and x with a 1e-3 y part:
#   (a) the weighted bound ≥ dense quadrature of the same weighted kernels,
#       both orders, every functional (an upper bound);
#   (b) end to end, the clipped certificate with weighted ε and Taylor term
#       on random quintics whose 5th partials are the constants a!b!·c_ab
#       (so K_ab exact) plus lower terms: the true sup error on every part
#       ≤ the certified bound;
#   (c) core/smoothness.js sardBound(…, kappa) and taylorBound() against
#       this port on 200 random node sets (node).
#   python3 per_partial.py > per_partial.out
import sys, os, numpy as np
from math import factorial as fa, comb
D = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, D)
for d in ('../aniso', '../k_clip', '../smooth'): sys.path.insert(0, os.path.join(D, d))
import stretched as S
from bernstein_sard import kernel
from model import barycentric, evaluate
from sard import l1_line
from clipped import apply, B4, M4, split


def order_w(a, b, w, row_w, g_w):
    tot, rows = 0., {}
    for ak, bk, wk in zip(a, b, w):
        if wk != 0 and ak != 0: rows.setdefault(bk, []).append((ak, wk))
    if row_w > 0: tot += row_w * sum(kernel(r, 4) for r in rows.values())
    for i in range(5):
        if g_w(i) > 0:
            tot += g_w(i) * kernel([(bk, wk * ak ** i / fa(i)) for ak, bk, wk in zip(a, b, w) if bk != 0 and wk * ak ** i != 0], 4 - i)
    return tot


def sard_w(x, y, w, kap):
    # kap = [K50, K41, K32, K23, K14, K05]: x then y (rows ∂x⁵, G_i ∂x^i∂y^(5−i)), y then x.
    return min(order_w(x, y, w, kap[0], lambda i: kap[5 - i]), order_w(y, x, w, kap[5], lambda i: kap[i]))


def quad_w(nodes, kap):
    P = [(x, y) for x, y, _ in nodes]; w = [wk for _, _, wk in nodes]
    def one(P, row_w, g_w):
        rows = {}
        for (x, y), wk in zip(P, w): rows.setdefault(round(y, 12), []).append((x, wk))
        t = row_w * sum(l1_line(r, 0., 4) for r in rows.values())
        return t + sum(g_w(i) * l1_line([(y, wk * x ** i / fa(i)) for (x, y), wk in zip(P, w)], 0., 4 - i) for i in range(5))
    return min(one(P, kap[0], lambda i: kap[5 - i]), one([(y, x) for x, y in P], kap[5], lambda i: kap[i]))


def field(rng, weights):
    # A quintic with ∂x^a∂y^(5−a) = a!(5−a)!·c_(a,5−a) (constant): K_ab exact;
    # plus lower terms (any).
    c = {(a, d - a): rng.normal() for d in range(5) for a in range(d + 1)}
    for a in range(6): c[(a, 5 - a)] = rng.normal() * weights[5 - a]
    K = [abs(c[(5 - n, n)]) * fa(5 - n) * fa(n) for n in range(6)]
    return (lambda x, y: sum(v * x ** i * y ** j for (i, j), v in c.items())), K


def taylor_w(dx, dy, kap):
    return sum(comb(5, a) * dx ** a * dy ** (5 - a) * kap[5 - a] for a in range(6)) / 120


def end_to_end(own, rows, f, K, w, h):
    mono = lambda k: (lambda x, y: (x / w) ** (4 - k) * (y / h) ** k)
    Kmax = max(K); kap = [k / Kmax for k in K]
    eps = [sard_w(*zip(*n), kap) for _, n in rows]
    As = [np.array([apply(n, mono(k)) for k in range(5)]) for _, n in rows]
    keep = [i for i, A in enumerate(As) if np.linalg.norm(A) > 1e-12]
    b = np.array([abs(apply(rows[i][1], f)) + eps[i] * Kmax for i in keep])
    A = np.array([As[i] for i in keep]) / b[:, None]
    W = A @ np.linalg.inv(A.T @ A)
    worst = 0.
    for pc in own:
        peps = [sard_w(*zip(*d), kap) for d in pc['data']]
        for T in split(pc['P']):
            E = np.zeros((15, 5)); vals = np.zeros((15, 10))
            for m, (i, j, k) in enumerate(B4):
                x, y = (i * T[0][0] + j * T[1][0] + k * T[2][0]) / 4, (i * T[0][1] + j * T[1][1] + k * T[2][1]) / 4
                l = barycentric(pc['P'], x, y)
                for k5 in range(5): E[m, k5] = mono(k5)(x, y) - S.patch(pc, l, mono(k5))
                vals[m] = [evaluate(pc['cards'][jj], *l) for jj in range(10)]
            coef, cardB = M4 @ E, M4 @ vals
            Kq = max(np.abs(W @ coef[m]).sum() for m in range(15))
            dx, dy = max(abs(p[0]) for p in T), max(abs(p[1]) for p in T)
            epsT = taylor_w(dx, dy, kap) + max(np.abs(cardB[m]) @ np.array(peps) for m in range(15))
            bound = Kq + epsT * Kmax
            true = 0.
            for i in range(9):
                for j in range(9 - i):
                    l3 = (i / 8, j / 8, 1 - i / 8 - j / 8)
                    x = sum(l3[k] * T[k][0] for k in range(3)); y = sum(l3[k] * T[k][1] for k in range(3))
                    true = max(true, abs(f(x, y) - S.patch(pc, barycentric(pc['P'], x, y), f)))
            assert true <= bound * (1 + 1e-9) + 1e-14, (true, bound)
            worst = max(worst, true / bound)
    return worst


if __name__ == '__main__':
    rng = np.random.default_rng(17)
    lo, hi, worst, n = np.inf, 0., 0., 0
    # Weights: x only (a front across x), mostly x, isotropic, y only.
    profiles = [[1, 0, 0, 0, 0, 0], [1, .3, .09, .027, .0081, .00243], [1, 1, 1, 1, 1, 1], [0, 0, 0, 0, 0, 1], [1, 0, 0, 0, 0, 1e-3]]
    for a in (1, 4, 32, 256):
        wa = 0.
        for ls in [(0, 0, 0, 0), (1, 0, 1, 0), (2, 1, 2, 2), (1, 2, 0, 1)]:
            own, rows = S.configuration(a, ls, rng)
            for prof in profiles:
                kap = [p / max(prof) for p in prof]
                for _, nodes in rows[::3]:
                    q, b = quad_w(nodes, kap), sard_w(*zip(*nodes), kap)
                    assert b >= q * (1 - 1e-6) - 1e-13, (a, ls, prof, b, q)
                    if q > 1e-12: lo, hi = min(lo, b / q), max(hi, b / q)
                    n += 1
                for _ in range(2):
                    f, K = field(rng, prof)
                    if max(K) == 0: continue
                    wa = max(wa, end_to_end(own, rows, f, K, 1 / a, 1.))
        worst = max(worst, wa)
        print(f'aspect {a:4d}: end to end with per-partial K, true/bound at most {wa:.3f}')
    print(f'(a) {n} weighted functionals: bound / quadrature in [{lo:.4f}, {hi:.4f}]')
    print(f'(b) every certificate held, true error at most {worst:.3f} of the bound')

    # (c) the JS against this port.
    import json, subprocess
    CORE = os.path.abspath(os.path.join(D, '..', '..', '..', 'core', 'smoothness.js'))
    rng = np.random.default_rng(2)
    cases = []
    for t in range(200):
        n = rng.integers(3, 20)
        x = np.round(rng.uniform(-.7, .7, n) * 8) / 8 if t % 2 else rng.uniform(-.7, .7, n)
        y = rng.uniform(-.7, .7, n) * rng.choice([1, .05])
        w = rng.normal(size=n)
        kap = list(rng.choice([0, .01, .3, 1], 6)); kap[rng.integers(6)] = 1
        cases.append(dict(x=list(x), y=list(y), w=list(w), k=kap, py=sard_w(x, y, w, kap), t=taylor_w(abs(x[0]), abs(y[0]), kap)))
    js = """
    import {sardBound, taylorBound} from '""" + CORE + """'
    import fs from 'node:fs'
    const cs = JSON.parse(fs.readFileSync(0, 'utf8'))
    let worst = 0, worstT = 0
    for (const c of cs) {
      const b = sardBound(c.x, c.y, c.w, c.x.length, c.k), t = taylorBound(c.x[0], c.y[0], c.k)
      worst = Math.max(worst, Math.abs(b - c.py) / Math.max(1e-300, Math.abs(c.py)))
      worstT = Math.max(worstT, Math.abs(t - c.t) / Math.max(1e-300, Math.abs(c.t)))
    }
    console.log(`200 node sets: JS against Python, relative difference at most ${worst.toExponential(1)} (Sard), ${worstT.toExponential(1)} (Taylor)`)
    if (!(worst < 1e-12 && worstT < 1e-12)) process.exit(1)
    """
    r = subprocess.run(['node', '--input-type=module', '-e', js], input=json.dumps(cases), capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    print('(c) ' + r.stdout.strip())
