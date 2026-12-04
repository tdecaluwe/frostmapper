"""phi(t) = exp(1 - 1/(1 - t^2)) on (-1, 1), phi(0) = 1. phi^(k) = phi P_k / D^(2k), D = 1 - t^2,
P_{k+1} = -2t P_k + D^2 P_k' + 4k t D P_k. Sup of |phi^(k)| and of the 5th / 4th partials of
the product bump psi(x, y) = phi(x) phi(y)."""
import numpy as np
from numpy.polynomial import polynomial as P
D = np.array([1., 0, -1]); t = np.array([0., 1])
Ps = [np.array([1.])]
for k in range(5):
    p = Ps[-1]
    Ps.append(P.polyadd(P.polyadd(P.polymul(-2 * t, p), P.polymul(P.polymul(D, D), P.polyder(p))), P.polymul(4 * k * t, P.polymul(D, p))))
T = np.linspace(-1 + 1e-6, 1 - 1e-6, 400001); phi = np.exp(1 - 1 / (1 - T * T))
m = [np.max(np.abs(phi * P.polyval(T, Ps[k]) / (1 - T * T) ** (2 * k))) for k in range(6)]
print('sup|phi^(k)|, k=0..5:', [round(v, 3) for v in m])
print('M_psi5 =', round(max(m[a] * m[5 - a] for a in range(6)), 2), ' M_psi4 =', round(max(m[a] * m[4 - a] for a in range(5)), 2))
