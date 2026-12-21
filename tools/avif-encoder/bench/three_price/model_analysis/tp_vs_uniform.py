"""Real encoder against the best single configuration per tile at matched work.
usage: tp_vs_uniform.py CAL_SCORED.jsonl ENCODER_SCORED.jsonl [work|ms]
CAL: forced whole-tile encodes of the 131 configurations (bytes, psnr, work); ENCODER: the encoder's own
encodes (bytes, psnr, work) of the same tiles and qualities. For each encoder point, the lower convex hull
of the tile's configurations in (work, R_eq) is interpolated at the encoder's work (hindsight best single
configuration, time sharing between two). Negative: the encoder beats every single configuration."""
import json, math, sys, collections
K = {35: 0.085, 45: 0.085, 55: 0.078, 65: 0.073, 75: 0.071, 85: 0.076, 95: 0.080}
X = sys.argv[3] if len(sys.argv) > 3 else 'work'
cal = collections.defaultdict(dict)
for l in open(sys.argv[1]):
  r = json.loads(l)
  if r.get('mask'): continue
  cal[(r['id'], r['q'])][r['c']] = r
def hull(pts):
  pts = sorted(pts); h = []
  for p in pts:
    while len(h) >= 2 and (h[-1][1] - h[-2][1]) * (p[0] - h[-2][0]) >= (p[1] - h[-2][1]) * (h[-1][0] - h[-2][0]): h.pop()
    h.append(p)
  return h
def at(h, w):
  if w <= h[0][0]: return None
  for a, b in zip(h, h[1:]):
    if a[0] <= w <= b[0]: return a[1] + (w - a[0]) / (b[0] - a[0]) * (b[1] - a[1])
  return h[-1][1]
by = collections.defaultdict(list)
for l in open(sys.argv[2]):
  r = json.loads(l); cs = cal.get((r['id'], r['q']))
  if not cs or 128 not in cs: continue
  ref = cs[128]['psnr']; k = K[r['q']]
  req = lambda x: x['bytes'] * math.exp(-k * (x['psnr'] - ref))
  h = hull([(x[X], req(x)) for x in cs.values()])
  u = at(h, r[X])
  if u is None: by[('below floor', r['s'])].append(0); continue
  d = 100 * (req(r) / u - 1)
  by[('s', r['s'])].append(d); by[('layer', r['id'].split('__')[0])].append(d); by[('q', r['q'])].append(d); by[('all',)].append(d)
for key in sorted(by, key=str):
  v = by[key]
  if key[0] == 'below floor': print(f'{key}: {len(v)} points below the cheapest configuration'); continue
  v.sort()
  print(f'{" ".join(map(str, key)):22s} n={len(v):5d} mean {sum(v)/len(v):+6.2f} %  median {v[len(v)//2]:+6.2f}  worse>1% {sum(x > 1 for x in v):4d}  better>1% {sum(x < -1 for x in v):4d}')
