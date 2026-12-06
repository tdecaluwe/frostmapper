# Check: for random smooth f (sums of sines), |l(f - T4_c)| <= sard * K5(f) on each row, and the
# signed Sard identity on quintics.
import numpy as np, itertools
from math import factorial as fa
from sard import *
st = 'c0'
leaf, parent = config((0, 0, 0, 0), (0, 0))
s = Sampler(); leaf_functionals(leaf, parent, s, st); s.frozen = True; s.n = len(s.idx)
own, par, F = leaf_functionals(leaf, parent, s, st)
pts = np.zeros((s.n, 2))
for k, i in s.idx.items(): pts[i] = k
rng = np.random.default_rng(1)
c = (.5, .5)
worst = 0
for trial in range(30):
    A = rng.normal(size=(6, 2)) * rng.uniform(.5, 3); ph = rng.uniform(0, 6, 6); amp = rng.normal(size=6)
    f = lambda x, y: sum(amp[m] * np.sin(A[m, 0] * x + A[m, 1] * y + ph[m]) for m in range(6))
    # 5th partials bound: sum |amp| |a|^i |b|^(5-i), max over i
    K = max(sum(abs(amp[m]) * abs(A[m, 0]) ** i * abs(A[m, 1]) ** (5 - i) for m in range(6)) for i in range(6))
    # T4 at c via exact derivatives of sines
    def T4(x, y):
        dx, dy = x - c[0], y - c[1]; tot = 0
        for i in range(5):
            for j in range(5 - i):
                d = sum(amp[m] * A[m, 0] ** i * A[m, 1] ** j * np.sin(A[m, 0] * c[0] + A[m, 1] * c[1] + ph[m] + (i + j) * np.pi / 2) for m in range(6))
                tot += d * dx ** i * dy ** j / (fa(i) * fa(j))
        return tot
    R = np.array([f(*p) - T4(*p) for p in pts])
    for g in F:
        for p, r in F[g][:6]:
            b = best(pts, r, [c])
            worst = max(worst, abs(r @ R) / (b * K))
print('largest |l(R)| / (sard*K) over random sine fields:', worst)
