"""(a) Hermite fan on a w x L cell, exact data: sup error of each monomial of degree 4 and 5
(centred), in real coordinates. Checks the scaling err(x^a y^b) = w^a L^b err_unit."""
import sys, numpy as np
sys.path.insert(0, sys.argv[1])
from model_rect import Rect
from model import Fit, Basis
def sups(w, L, deg):
    B = Basis(deg, deg, centre=(w/2, L/2)); F = Fit(Rect(0, 0, w, L), B)
    G = [F.error(w*i/40, L*j/40) for i in range(41) for j in range(41)]
    return B.terms, np.abs(np.array([g for g in G if g is not None])).max(0)
for deg in (4, 5):
    t, u = sups(1, 1, deg)
    print('deg', deg, 'unit-square sups', dict(zip(map(tuple, t), np.round(u, 5))))
    for w, L in [(1, 4), (1, 16), (.25, 1), (.0625, 1)]:
        t, s = sups(w, L, deg)
        pred = np.array([w**a * L**b for a, b in t]) * u
        print(f'  w={w} L={L}: max |measured/predicted - 1| = {np.max(np.abs(s/np.where(pred>0,pred,1)-1)*(pred>1e-14)):.2e};',
              'sup error of x^5/120-type worst (K5=1):', f'{max(s)/120:.3e}', ' L^5/120*max unit:', f'{L**5*max(u)/120:.3e}')
