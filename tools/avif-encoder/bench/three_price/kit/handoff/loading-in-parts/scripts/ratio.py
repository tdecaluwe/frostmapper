"""ratio.py RUN.jsonl..: slowest over fastest setting per layer, in ms (--ir runs) and in work"""
import json, collections, sys
for path in sys.argv[1:]:
  sums = collections.defaultdict(lambda: [0, 0, 0])
  for r in map(json.loads, (l for l in open(path) if l[0] == '{')):
    layer = r['id'].split('__')[0]
    for g in (layer,) + (('maps',) if layer != 'kodak' else ()):
      v = sums[g, r['s']]; v[0] += r['ms']; v[1] += r['work']; v[2] += 1
  low, high = min(s for _, s in sums), max(s for _, s in sums); print(path, f'setting {low} over {high}')
  for g in sorted({g for g, _ in sums}):
    a, b = sums[g, low], sums[g, high]; print(f'  {g:12} ms x{a[0] / b[0]:.1f}  work x{a[1] / b[1]:.1f}  ({b[2]} encodes)')
