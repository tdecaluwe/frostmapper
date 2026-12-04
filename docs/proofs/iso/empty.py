"""Largest sample-free axis-aligned square (Chebyshev radius r) centred in bands |x - .5| in [lo, hi)."""
import sys, numpy as np
from scipy.spatial import cKDTree
P = np.fromfile(sys.argv[1]).reshape(-1, 2); T = cKDTree(P)
n = 1600; g = (np.arange(n) + .5) / n
X, Y = np.meshgrid(g, g); Q = np.c_[X.ravel(), Y.ravel()]
d, _ = T.query(Q, p=np.inf)
d = np.minimum(d, np.minimum.reduce([Q[:, 0], 1 - Q[:, 0], Q[:, 1], 1 - Q[:, 1]]))  # stay in the domain
ax = np.abs(Q[:, 0] - .5)
for lo, hi in [(0, .0025), (.0025, .005), (.005, .01), (.01, .02), (.02, .05), (.05, .5)]:
    m = (ax >= lo) & (ax < hi); i = np.argmax(np.where(m, d, -1))
    print(f'|x-.5| in [{lo}, {hi}): largest empty r = {d[i]:.3e} at ({Q[i,0]:.5f}, {Q[i,1]:.5f})')
