#!/usr/bin/env python3
"""dense.py REF.json NEW.json EXCHANGE   size per picture at equal PSNR and equal counted work, from many qualities.
Inputs: bq.py run output at one setting, 18 qualities (10, 15, .. 95). EXCHANGE: % of size one % of work is worth there
(.12 at setting 1, .04 at .8, .02 at .5, .005 at 0). Six qualities misjudge pictures whose size climbs steeply in places."""
import json, sys, math, numpy as np
def load(f):
  d = {}
  for r in map(json.loads, open(f)): d.setdefault(r['id'], []).append((r['psnr'], math.log(r['bytes']), r['work']))
  return d
def curve(v):   # rate made to rise with quality
  v = sorted(v); z = np.array([p[1] for p in v])
  return np.array([p[0] for p in v]), (np.maximum.accumulate(z) + np.minimum.accumulate(z[::-1])[::-1]) / 2
a, b, exchange = load(sys.argv[1]), load(sys.argv[2]), float(sys.argv[3]); rows = []
for i in a:
  if i not in b: continue
  x, y = curve(a[i]), curve(b[i]); g = np.linspace(max(x[0][0], y[0][0]), min(x[0][-1], y[0][-1], 58), 200)
  size = 100 * (np.interp(g, *y) - np.interp(g, *x)).mean()
  work = 100 * math.log((sum(p[2] for p in b[i]) + 1e3) / (sum(p[2] for p in a[i]) + 1e3))
  rows.append((size + exchange * work, size, work, i))
for t, s, w, i in sorted(rows, reverse=True): print('%-34s size %+.1f  work %+.0f  together %+.1f' % (i, s, w, t))
