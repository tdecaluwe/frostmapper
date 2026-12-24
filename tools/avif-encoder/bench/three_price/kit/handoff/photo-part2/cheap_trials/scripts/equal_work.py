"""Size at equal PSNR and equal work (or time) of a new encoder against an old one, per layer.
usage: equal_work.py [--ms] OLD NEW     OLD, NEW: files of JSON lines with id, q, s, bytes, psnr, work (ms), each over several settings

A: all of a layer's bytes at the layer's old total work. B: every tile at its own old work. Work moving between tiles shows in A
only, a loss of the tiles themselves in both. Tiles weigh 4^zoom / tiles of that zoom (ids layer__zZ_X_Y), others 1.
Give NEW settings between the old ones (.975 .95 .925): a straight line from 1 to .9 overstates sizes by up to 2 %. At the fastest
old setting a NEW that does more work there has no point to compare with; such cells are marked *."""
import sys, json, re, collections
import numpy as np
args = [a for a in sys.argv[1:] if a[:2] != '--']; W = 'ms' if '--ms' in sys.argv else 'work'
if len(args) != 2: sys.exit(__doc__)
def read(path):
  d = collections.defaultdict(dict)
  for l in open(path):
    if l[0] == '{': r = json.loads(l); d[r['s']][r['id'], r['q']] = r
  return d
old, new = map(read, args); top = max(old); O = old[top]
qs = sorted({q for _, q in O}); layer = lambda i: i.split('__')[0]
def zoom(i): m = re.search(r'__z?(\d+)_\d+_\d+$', i); return int(m[1]) if m else 0
ids = sorted({i for i, _ in O if all((i, q) in d for d in [*old.values(), *new.values()] for q in qs)}); count = collections.Counter((layer(i), zoom(i)) for i in ids)
weight = {i: 4.0 ** zoom(i) / count[layer(i), zoom(i)] for i in ids}
def point(r, i, q):   # bytes moved to the PSNR of the old encoder's fastest setting along the tile's own curve
  n = qs[qs.index(q) + 1] if q != qs[-1] else qs[max(0, len(qs) - 2)]; a, b = O[i, q], O[i, n]; d = b['psnr'] - a['psnr']
  k = np.clip(np.log(b['bytes'] / a['bytes']) / d, .03, .5) if abs(d) > .3 else .1
  return r[W] + 1e-3, r['bytes'] * np.exp(-k * (r['psnr'] - a['psnr']))
P = {name: {s: {(i, q): point(d[i, q], i, q) for i in ids for q in qs} for s, d in runs.items()} for name, runs in (('old', old), ('new', new))}
def at(points, x): points = sorted(points); return np.exp(np.interp(np.log(x), [np.log(a) for a, _ in points], [np.log(b) for _, b in points]))
layers = sorted({layer(i) for i in ids})
for q in qs:
  print('q%g: size %% at equal %s, A | B, at old settings %s' % (q, W, ' '.join('%g' % s for s in sorted(old, reverse=True)))); every = []
  for l in layers:
    K = [(i, q) for i in ids if layer(i) == l]; total = lambda d, j: sum(weight[k[0]] * d[k][j] for k in K); row = []; flags = []
    for s in sorted(old, reverse=True):
      o = P['old'][s]; x, y = total(o, 0), total(o, 1); curve = [(total(d, 0), total(d, 1)) for d in P['new'].values()]
      row.append((100 * (at(curve, x) / y - 1), 100 * (sum(weight[k[0]] * at([d[k] for d in P['new'].values()], o[k][0]) for k in K) / y - 1))); flags.append('*' if x < min(c[0] for c in curve) or x > max(c[0] for c in curve) else ' ')
    every.append(row); print('  %-12s %s | %s' % (l, ' '.join('%+6.2f%s' % (a, f) for (a, _), f in zip(row, flags)), ' '.join('%+6.2f' % b for _, b in row)))
  m = np.mean(every, 0); print('  %-12s %s | %s' % ('mean', ' '.join('%+6.2f ' % a for a in m[:, 0]), ' '.join('%+6.2f' % a for a in m[:, 1])))
