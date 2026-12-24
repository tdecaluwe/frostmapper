#!/usr/bin/env python3
"""Size at equal PSNR and equal modelled time, per layer. usage: compare_ms.py REFERENCE.jsonl CANDIDATE.jsonl...
Input: lines of the benchmark queue (bench/three_price/bq.py run ... --ir): id q s ms bytes psnr. A row whose time lies
outside the reference's settings is extrapolated and marked *: measure a slower reference setting instead."""
import json, sys, math, collections, numpy as np
def load(f): return {(r['id'], r['q'], round(r['s'], 3)): r for r in map(json.loads, filter(str.strip, open(f)))}
R = load(sys.argv[1]); Q = sorted({k[1] for k in R}); S = sorted({k[2] for k in R}, reverse=True); ids = sorted({k[0] for k in R})
for f in sys.argv[2:]:
  C = load(f)
  for s in sorted({k[2] for k in C}, reverse=True):
    E = collections.defaultdict(list)
    for i in ids:
      if any((i, q, s) not in C for q in Q): continue
      curve = lambda d, s: (sorted((d[i, q, s]['psnr'], math.log(d[i, q, s]['bytes'])) for q in Q), math.log(sum(d[i, q, s]['ms'] for q in Q)))
      ref = [curve(R, t) for t in S if all((i, q, t) in R for q in Q)]; c = curve(C, s)
      lo = max(x[0][0][0] for x in ref + [c]); hi = min(x[0][-1][0] for x in ref + [c])
      if hi - lo < .5: continue
      g = np.linspace(lo, hi, 24); size = lambda x: float(np.mean(np.interp(g, *zip(*x[0]))))
      p = sorted((x[1], size(x)) for x in ref); t = c[1]; out = t > p[-1][0] + .02 or t < p[0][0] - .02
      a, b = (p[-2:] if t > p[-1][0] else p[:2] if t < p[0][0] else next((u, v) for u, v in zip(p, p[1:]) if u[0] <= t <= v[0])) if len(p) > 1 else (p[0], p[0])
      base = a[1] + (b[1] - a[1]) * (t - a[0]) / (b[0] - a[0]) if b[0] - a[0] > .02 else a[1]
      E[i.split('__')[0]].append((100 * (math.exp(size(c) - base) - 1), out, i))
    print(f, 's%g' % s, '  '.join('%s %+.2f%s (max %+.2f)' % (l, np.mean([e[0] for e in v]), '*' if any(e[1] for e in v) else '', max(e[0] for e in v)) for l, v in sorted(E.items())))
