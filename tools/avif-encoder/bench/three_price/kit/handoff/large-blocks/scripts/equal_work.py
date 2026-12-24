"""equal_work.py DIR REF CANDIDATES SPEEDS PICTURES [PICTURES ..]: size of candidates against a reference at equal work.
Reads DIR/VARIANT_SPEED.PICTURE from frames.py; lists are comma-separated, each PICTURES argument is a group with its own mean.
A cell: size change at equal PSNR against the reference's curve of size over work (* = beyond its ends), then in brackets
the change at the same setting and the work ratio."""
import json, math, os, sys
import numpy as np
from scipy.interpolate import PchipInterpolator
folder, ref = sys.argv[1:3]; candidates, speeds = (a.split(',') for a in sys.argv[3:5]); groups = [a.split(',') for a in sys.argv[5:]]
name = lambda variant, speed, picture: f'{folder}/{variant}_{speed}.{picture}'
load = lambda f: [json.loads(l) for l in open(f)]
work = lambda rows: sum(x['work'] for x in rows)
def size(a, b):   # mean size change of b against a at equal PSNR, %
  curves = [sorted({round(x['p'], 4): math.log(x['b']) for x in rows}.items()) for rows in (a, b)]
  if min(map(len, curves)) < 2: return math.nan
  low, high = max(c[0][0] for c in curves), min(c[-1][0] for c in curves)
  if high - low < .3: return math.nan
  at = np.linspace(low, high, 200); fa, fb = (PchipInterpolator(*zip(*c))(at) for c in curves)
  return 100 * (math.exp((fb - fa).mean()) - 1)
for candidate in candidates:
  print(f'== {candidate} against {ref}')
  for group in groups:
    means = {}
    for picture in group:
      curve = [load(name(ref, s, picture)) for s in speeds if os.path.exists(name(ref, s, picture))]
      if not curve: continue
      points = sorted((math.log(work(r)), size(curve[0], r)) for r in curve); cells = []
      for s in speeds:
        if not os.path.exists(name(candidate, s, picture)) or not os.path.exists(name(ref, s, picture)): cells.append(' ' * 24); continue
        rows, same = load(name(candidate, s, picture)), load(name(ref, s, picture)); w = math.log(work(rows))
        cell = (100 * ((1 + size(curve[0], rows) / 100) / (1 + np.interp(w, *zip(*points)) / 100) - 1), size(same, rows), work(rows) / work(same))
        means.setdefault(s, []).append(cell)
        cells.append('%+6.2f%s (%+6.2f x%.2f)' % (cell[0], ' ' if points[0][0] <= w <= points[-1][0] else '*', *cell[1:]))
      print('%-12s' % picture, *cells, sep='  ')
    print('%-12s' % 'mean', *('s%s %+.2f (%+.2f x%.2f)' % (s, *np.nanmean(means[s], axis=0)) for s in speeds if s in means), sep='  ')
