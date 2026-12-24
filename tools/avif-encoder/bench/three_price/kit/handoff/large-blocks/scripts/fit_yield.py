"""fit_yield.py LOGS [LOGS ..]: the yield table of whole64_pays() from logs of log-whole-blocks.patch (stderr, lines "LW ..").
One argument (a glob) per kind of picture; the kinds count alike. Classes: half octaves of the luma range in quantiser
steps, from 1.4 steps up. Prints saved over modelled bytes per class, the table in quarter octaves, and the work of a trial
per 8x8 block."""
import glob, sys
import numpy as np
NAMES = 'qidx lvl coarse range acq act whole rmodel jn js own'.split()   # jn, js: cost whole, cost split, in bytes; own: work of the whole try
total = np.zeros((8, 2)); works = []
for pattern in sys.argv[1:]:
  rows = [l.split()[1:12] for f in glob.glob(pattern) for l in open(f) if l.startswith('LW ') and len(l.split()) == 26]
  d = dict(zip(NAMES, np.array(rows, float).T))
  d['rmodel'] /= 65536   # logged in 1/65536 byte
  m = (d['lvl'] == 4) & (d['jn'] < 1e6) & (d['js'] > 0) & (d['coarse'] == 0)
  c = np.clip(np.floor(2 * np.log2(np.maximum(d['range'] / d['acq'], .01))).astype(int) - 3, 0, 7)
  own = np.array([[np.maximum(d['js'] - d['jn'], 0)[m & (c == i)].sum(), d['rmodel'][m & (c == i)].sum()] for i in range(8)])
  print(pattern, m.sum(), 'blocks, saved over modelled:', np.round(own[:, 0] / np.maximum(own[:, 1], 1e-9), 4))
  total += own / own[:, 1].sum(); works.append(d['own'][m].mean() / 64)
y = np.minimum.accumulate((total[:, 0] + 4e-5) / (total[:, 1] + .02))
print('table', [int(v) for v in np.clip(np.round(-4 * np.log2(y)), 0, 60)], 'work per 8x8', [round(w) for w in works])
