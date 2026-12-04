"""Best L-infinity cubic approximation (LP on a 41x41 grid) of a quartic on a w x L rectangle of
area 1, as the aspect L/w varies; plus the segment bound d^4 * m4 / 3072 (m4 = least
directional 4th derivative, d = diameter)."""
import numpy as np
from scipy.optimize import linprog
def best(f, w, L, n=41):
    X, Y = np.meshgrid(np.linspace(-w/2, w/2, n), np.linspace(-L/2, L/2, n)); X, Y = X.ravel(), Y.ravel()
    A = np.array([X**a * Y**b for d in range(4) for b in range(d + 1) for a in [d - b]]).T
    F = f(X, Y); k = A.shape[1]
    # min t s.t. |A c - F| <= t
    c = np.zeros(k + 1); c[-1] = 1
    Aub = np.block([[A, -np.ones((len(F), 1))], [-A, -np.ones((len(F), 1))]]); bub = np.concatenate([F, -F])
    r = linprog(c, A_ub=Aub, b_ub=bub, bounds=[(None, None)] * k + [(0, None)], method='highs')
    return r.x[-1]
fields = {'iso (x^2+y^2)^2': lambda x, y: (x*x + y*y)**2, '1-D x^4': lambda x, y: x**4, 'x^2 y^2': lambda x, y: x*x*y*y}
for name, f in fields.items():
    row = []
    for a in [1, 2, 4, 8, 16]:
        w, L = a ** -.5, a ** .5
        row.append(f'{a}: {best(f, w, L):.4g}')
    print(f'{name:18s} aspect: best error  ', ' | '.join(row))
# segment bound check for iso: m4 = 24 (every direction), diameter of a unit-area square = sqrt 2
print('segment bound for iso on the unit square: 24 * 2^2 / 3072 =', 24 * 4 / 3072)
# 1-D check of the constant: best cubic for t^4 on [-1, 1] is 1/8
t = np.linspace(-1, 1, 2001); A = np.array([t**k for k in range(4)]).T
r = linprog(np.r_[np.zeros(4), 1], A_ub=np.block([[A, -np.ones((2001, 1))], [-A, -np.ones((2001, 1))]]), b_ub=np.r_[t**4, -t**4], bounds=[(None, None)] * 4 + [(0, None)], method='highs')
print('best cubic error of t^4 on [-1,1]:', r.x[-1], '(theory 1/8)')
