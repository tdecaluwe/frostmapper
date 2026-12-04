"""phi(t) = (1 - t^2)^5 on [-1, 1] (W^{5,inf}), psi(x, y) = phi(x) phi(y)."""
import numpy as np
from numpy.polynomial import polynomial as P
p = P.polypow([1., 0, -1], 5); T = np.linspace(-1, 1, 200001)
m = [np.max(np.abs(P.polyval(T, P.polyder(p, k)))) for k in range(6)]
print('sup|phi^(k)|:', [round(v, 2) for v in m])
M5 = max(m[a] * m[5 - a] for a in range(6)); M4 = max(m[a] * m[4 - a] for a in range(5))
print('M_psi5 =', M5, ' M_psi4 =', M4)
# 1-D version (bump in y only, times a wide cutoff in x is not needed for the leaf-local statement)
print('1-D: sup|phi^(5)| =', m[5], ' sup|phi^(4)| =', m[4])
