import sys, numpy as np
sys.path.insert(0, sys.argv[1])
from model import controls, through, evaluate, INTERIOR
P = [(.5, .5), (0., 0.), (1., 0.)]
def pv(D, fi, l):
    c = through(controls(P, D), INTERIOR, fi); return evaluate(c, *l)
wI = wG = 0
for i in range(41):
    for j in range(41 - i):
        l = np.array([i, j, 40 - i - j]) / 40
        wI = max(wI, abs(pv([(0, 0, 0)] * 3, 1., l)))
        s = 0
        for k in range(3):
            for comp in (1, 2):
                D = [[0, 0, 0] for _ in range(3)]; D[k][comp] = 1
                s += abs(pv([tuple(d) for d in D], 0., l))
        wG = max(wG, s)
om = lambda t, k0: abs(np.prod([t - (k0 + i) for i in range(5)])) / 120
eI = max(om(.25, k0) for k0 in (-2, -1, -3, 0, -4) if k0 <= .25 <= k0 + 4)
eR = max(om(.5, k0) for k0 in (-2, -1, -3, 0) if k0 <= .5 <= k0 + 4)
print('sup interior weight', wI, ' sup sum of gradient weights (per leaf unit)', wG)
print('interior error <=', eI, ' side-midpoint error <=', eR, '(x K5 L^5)')
print('patch error added: central gradients', wI * eI + wG / 30, ' one-sided', wI * eI + wG / 5)
