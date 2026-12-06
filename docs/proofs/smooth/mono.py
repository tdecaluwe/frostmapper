# s_k: sup over the fan of |error| of u^(4-k) v^k (centred at the leaf centre, unit leaf), max over the
import sys; import os; sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'aniso'))
# 81 side configurations (sides split at 1/2 or quarters), exact (quartic-exact) vertex data.
import itertools, numpy as np
from math import comb
from model import *
B = Basis(4, 4)  # terms (4-b, b): x^(4-b) y^b centred at (.5,.5)
print('terms', B.terms)
S = np.zeros(5)
for ls in itertools.product(range(3), repeat=4):
    SPL = [[], [.5], [.25, .5, .75]]
    leaf = Cell(0, 0, 1, {i: SPL[ls[i]] for i in range(4)})
    own = Fit(leaf, B)
    for P, c, _ in own.patches:
        for i in range(31):
            for j in range(31 - i):
                l = np.array([i, j, 30 - i - j]) / 30
                x = l @ np.array(P)
                e = np.abs(B.value(*x) - evaluate(c, *l))
                S = np.maximum(S, e)
print('s_k (coefficient of x^(4-k) y^k):', [round(v, 6) for v in S])
