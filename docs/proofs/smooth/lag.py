# 1-D quartic Lagrange on nodes 0..4 (unit spacing), t in [o, o+1] (o = 0, 1 by symmetry 2, 3):
# value error sup |f - p| <= E K, derivative |f' - p'| <= Ed K (Peano kernels, f^(5) <= K: exact sups),
# Lebesgue Lam = max sum |l_i|, derivative Lebesgue Lamd = max sum |l_i'|.
import numpy as np
from math import factorial as fa
nodes = np.arange(5.)
def basis(t):
    l = np.ones(5); d = np.zeros(5)
    for i in range(5):
        others = [j for j in range(5) if j != i]
        l[i] = np.prod([(t - nodes[j]) / (i - j) for j in others])
        d[i] = sum(np.prod([(t - nodes[j]) / (i - j) for j in others if j != k]) / (i - k) for k in others)
    return l, d
S = np.linspace(-.5, 4.5, 20001); ds = S[1] - S[0]
plus = lambda x, s, p: np.where(x > s, (x - s) ** p, 0.) / fa(p)
for o in (0, 1, 2):
    E = Ed = Lam = Lamd = 0
    for t in np.linspace(o, o + 1, 81):
        l, d = basis(t)
        kv = sum(l[i] * plus(nodes[i], S, 4) for i in range(5)) - plus(t, S, 4)
        kd = sum(d[i] * plus(nodes[i], S, 4) for i in range(5)) - np.where(t > S, (t - S) ** 3, 0.) / 6
        E = max(E, np.abs(kv).sum() * ds); Ed = max(Ed, np.abs(kd).sum() * ds)
        Lam = max(Lam, np.abs(l).sum()); Lamd = max(Lamd, np.abs(d).sum())
    print(f'offset {o}: E {E:.5f} Ed {Ed:.5f} Lam {Lam:.4f} Lamd {Lamd:.4f}  2-D value (1+Lam)E {(1+Lam)*E:.5f}  grad Ed+Lamd*E {Ed+Lamd*E:.5f}')
