# Constants of the constructive quartic-lattice scheme.
import sys, numpy as np, itertools
sys.path.insert(0, sys.argv[1])
from model import controls, through, evaluate, INTERIOR
# 1D quartic Lagrange on nodes -2..2 (spacing 1), x in [-1/2, 1/2].
nodes = np.arange(-2, 3.)
def w(x):
    out = []
    for k in nodes:
        o = [m for m in nodes if m != k]
        out.append(np.prod([(x - m) / (k - m) for m in o]))
    return np.array(out)
def dw(x, e=1e-6): return (w(x + e) - w(x - e)) / (2 * e)
a = b = 0
xs = np.linspace(-.5, .5, 41)
for x, y in itertools.product(xs, xs):
    wx, wy, dx = w(x), w(y), dw(x)
    r = np.array([[(abs(i - x) + abs(j - y)) ** 5 / 120 for j in nodes] for i in nodes])
    a = max(a, np.abs(np.outer(wx, wy)) .ravel() @ r.ravel())
    b = max(b, np.abs(np.outer(dx, wy)).ravel() @ r.ravel())
print('value a =', a, ' gradient b =', b, '(times K5 H^5, K5 H^4)')
# 1D sanity: sup |omega|/120
om = max(abs(np.prod(x - nodes)) for x in xs) / 120
print('1D value only (x^5 term):', om)
# Patch weights on a plain fan triangle of the unit leaf: centre (.5,.5), corners (0,0),(1,0).
P = [(.5, .5), (0., 0.), (1., 0.)]
def patch_value(D, fint, l):
    c = controls(P, D)
    q = tuple(INTERIOR[0] * np.array(P[0]) + INTERIOR[1] * np.array(P[1]) + INTERIOR[2] * np.array(P[2]))
    c = through(c, INTERIOR, fint)
    return evaluate(c, *l)
Lv = Lg = 0
for i in range(21):
    for j in range(21 - i):
        l = np.array([i, j, 20 - i - j]) / 20
        sv = sg = 0
        for k in range(3):
            for comp in range(3):
                D = [np.zeros(3) for _ in range(3)]
                D[k][comp] = 1
                v = patch_value([tuple(d) for d in D], 0., l)
                if comp == 0: sv += abs(v)
                else: sg += abs(v)
        sv += abs(patch_value([(0, 0, 0)] * 3, 1., l))
        Lv = max(Lv, sv); Lg = max(Lg, sg)
print('patch Lebesgue: values (incl interior)', Lv, ' gradients per unit h', Lg)
print('C_s = Lv*a + Lg*b =', Lv * a + Lg * b)
# Tighter: tensor decomposition f - IxIy f = (f - Ix f) + Ix (f - Iy f).
xs = np.linspace(-.5, .5, 401)
E = max(abs(np.prod(x - nodes)) / 120 for x in xs)           # 1D value remainder / K5 H^5
Lam = max(np.abs(w(x)).sum() for x in xs)
Ed = max(np.abs(dw(x)) @ (np.abs(nodes - x) ** 5) / 120 for x in xs)   # 1D derivative remainder (Taylor)
Lamd = max(np.abs(dw(x)).sum() for x in xs)
a2 = E * (1 + Lam); b2 = Ed + Lamd * E
print('1D: E', E, 'Lambda', Lam, 'Ed', Ed, 'Lambda_d', Lamd)
print('tensor: a', a2, 'b', b2, ' C_s =', Lv * a2 + Lg * b2)
