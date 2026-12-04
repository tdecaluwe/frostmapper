"""Fine search near the front: centres in x in [.49, .51], y in [.05, .95]; Chebyshev radius to the nearest sample."""
import sys, numpy as np
from scipy.spatial import cKDTree
P = np.fromfile(sys.argv[1]).reshape(-1, 2); T = cKDTree(P)
best = []
for x0, x1 in [(.4995, .5005), (.499, .501), (.495, .505), (.49, .51)]:
    xs = np.linspace(x0, x1, 201); ys = np.linspace(.05, .95, 9001)
    X, Y = np.meshgrid(xs, ys); Q = np.c_[X.ravel(), Y.ravel()]
    d, _ = T.query(Q, p=np.inf); i = np.argmax(d)
    print(f'centres |x-.5| <= {(x1-x0)/2}: largest empty r = {d[i]:.3e} at ({Q[i,0]:.6f}, {Q[i,1]:.5f})')
