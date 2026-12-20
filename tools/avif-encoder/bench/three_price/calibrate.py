"""Fit the three-price hull paths and write tiny/src/three_price_tables.inc.
usage: calibrate.py SCORED_CALIBRATION.jsonl [OUT.inc]

Input: bench_driver calibration lines (TP_CONFIGS) scored by score.py: id, q, c (joint configuration), bytes,
work (measured tile work in budget units), cls (content class the encoder chose), psnr.

Cost of a configuration on one tile = equivalent bytes at the PSNR of the reference configuration:
    R_eq = R * exp(-k (PSNR - PSNR_ref)),  k = d ln R / d PSNR
with k the class median of the local slope of configuration 0 between neighbouring quality-grid points.
This is the per-encode form of BD-rate. Per (class, quality) the configurations are aggregated over the
training tiles (sum of work, sum of equivalent bytes: the same quantities a download of those tiles costs)
and the lower convex hull of (work, bytes) from the cheapest point to the smallest is the path.
Work is the fitted counter sum (fit_work.py), so the calibration must come from a build with the current
three_price_work.inc. Only real search configurations are candidates: the whole-tile cheap preset (kind 1,
index 128) is not a path vertex, so no speed setting falls back to it; the path's floor is the cheapest
search configuration and the controller adapts between vertices. Dithering
between two adjacent vertices interpolates both sums linearly, so every point of the hull is reachable.
"""
import sys, json, math, os, collections, statistics

QUALITIES = [35, 45, 55, 65, 75, 85, 95]
CLASSES = ['Map', 'LowColour', 'Photo', 'Mono']
MAX_VERTICES = 16
REF = 0   # configuration 0: every ladder at its cheapest level, no extras

CHEAP_PRESET = 128
rows = [r for r in map(json.loads, open(sys.argv[1])) if not r.get('mask') and r['c'] != CHEAP_PRESET]
src = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'tiny', 'src')
out = sys.argv[2] if len(sys.argv) > 2 else os.path.join(src, 'three_price_tables.inc')
# Rows from a -DTINY_WK_PROFILE build carry the raw counters: price them with the current weights, so the
# hull and budgets are in exactly the units the encoder will count, whatever weights the calibration ran with.
import re
weights = [float(v) for v in re.findall(r'WKW\(\w+, ([-+0-9.e]+)\)', open(os.path.join(src, 'three_price_work.inc')).read())]
for r in rows:
  if 'wk' in r:
    assert len(weights) == len(r['wk']), 'three_price_work.inc does not match the profiled counters'
    r['work'] = sum(w * x for w, x in zip(weights, r['wk']))
by = collections.defaultdict(dict)          # (id, q) -> c -> row
cls_of = {}
for r in rows:
  by[(r['id'], r['q'])][r['c']] = r
  cls_of[(r['id'], r['q'])] = r['cls']
configs = sorted({r['c'] for r in rows})

# Local slope k per tile and quality from configuration 0 at the neighbouring grid qualities.
def slope(tid, qi):
  lo, hi = QUALITIES[max(qi - 1, 0)], QUALITIES[min(qi + 1, len(QUALITIES) - 1)]
  a, b = by.get((tid, lo), {}).get(REF), by.get((tid, hi), {}).get(REF)
  if not a or not b or abs(b['psnr'] - a['psnr']) < 0.05: return None
  return (math.log(b['bytes']) - math.log(a['bytes'])) / (b['psnr'] - a['psnr'])
k_cls = collections.defaultdict(list)
for (tid, q), cs in by.items():
  k = slope(tid, QUALITIES.index(q))
  if k is not None and k > 0: k_cls[(cls_of[(tid, q)], q)].append(k)
k_all = collections.defaultdict(list)
for (c, q), ks in k_cls.items(): k_all[q] += ks

def hull(points):
  """points: {config: (work, bytes)} -> lower convex hull from the least work to the least bytes."""
  pts = sorted(points.items(), key=lambda kv: (kv[1][0], kv[1][1]))
  # Pareto front: strictly decreasing bytes with increasing work
  front = []
  for c, (w, b) in pts:
    if not front or b < front[-1][1][1]: front.append((c, (w, b)))
  h = []
  for p in front:
    while len(h) >= 2:
      (_, (w1, b1)), (_, (w2, b2)) = h[-2], h[-1]
      w3, b3 = p[1]
      # drop the middle point if it lies on or above the chord
      if (b2 - b1) * (w3 - w1) >= (b3 - b1) * (w2 - w1): h.pop()
      else: break
    h.append(p)
  return h

def thin(h):
  """Keep at most MAX_VERTICES, dropping the vertex whose removal costs least area."""
  h = list(h)
  while len(h) > MAX_VERTICES:
    best, bi = None, None
    for i in range(1, len(h) - 1):
      (_, (w1, b1)), (_, (w2, b2)), (_, (w3, b3)) = h[i - 1], h[i], h[i + 1]
      area = abs((w2 - w1) * (b3 - b1) - (w3 - w1) * (b2 - b1))
      if best is None or area < best: best, bi = area, i
    h.pop(bi)
  return h

paths, report = {}, []
top_work, floor_work = [], []
for ci, cname in enumerate(CLASSES):
  for q in QUALITIES:
    tiles = [tid for (tid, qq), cs in by.items() if qq == q and cls_of[(tid, qq)] == ci and len(cs) == len(configs)]
    pooled = len(tiles) < 3
    if pooled:   # too few training tiles of this class: use every class at this quality
      tiles = [tid for (tid, qq), cs in by.items() if qq == q and len(cs) == len(configs)]
    ks = k_cls.get((ci, q)) if not pooled and len(k_cls.get((ci, q), [])) >= 3 else k_all[q]
    k = statistics.median(ks)
    agg = {c: [0.0, 0.0] for c in configs}
    for tid in tiles:
      cs = by[(tid, q)]
      ref = cs[REF]['psnr']
      for c in configs:
        r = cs[c]
        agg[c][0] += r['work']
        agg[c][1] += r['bytes'] * math.exp(-k * (r['psnr'] - ref))
    h = thin(hull({c: tuple(v) for c, v in agg.items()}))
    v0 = h[0][0]
    base = statistics.mean(by[(tid, q)][v0]['work'] for tid in tiles)
    w0 = h[0][1][0]
    b0 = h[0][1][1]
    paths[(ci, q)] = dict(vertex=[c for c, _ in h], work=[w / w0 for _, (w, _) in h], bytes=[b / b0 for _, (_, b) in h], base=base)
    ref_bytes = agg[REF][1]
    report.append(f"{cname:9s} q{q} tiles={len(tiles):3d}{' pooled' if pooled else ''} k={k:.3f} vertices={len(h):2d} "
                  f"work x{h[-1][1][0] / w0:4.2f} bytes {100 * (h[0][1][1] / ref_bytes - 1):+5.1f}% .. {100 * (h[-1][1][1] / ref_bytes - 1):+5.1f}% path={[c for c, _ in h]}")
    if not pooled:
      for tid in tiles:
        floor_work.append(by[(tid, q)][v0]['work'])
        top_work.append(by[(tid, q)][h[-1][0]]['work'])

floor_work.sort(); top_work.sort()
budget_min = floor_work[len(floor_work) // 2]          # s = 1: the median tile runs at its class floor
budget_max = top_work[int(0.9 * (len(top_work) - 1))]  # s = 0: 90 % of tiles can afford their full path
lines = ['// Generated by bench/three_price/calibrate.py from ' + os.path.basename(sys.argv[1]) + ': do not edit.',
         '// Per content class and quality grid point: hull vertices (joint configuration indices), their mean',
         '// work relative to the first vertex, and the first vertex\'s mean tile work in budget units.',
         f'inline constexpr Calibration calibration{{{budget_min:.1f}, {budget_max:.1f}, {{']
rows_out = []
for ci in range(len(CLASSES)):
  cells = []
  for q in QUALITIES:
    p = paths[(ci, q)]
    cells.append('{%d, {%s}, {%s}, {%s}, %.1ff}' % (len(p['vertex']), ', '.join(map(str, p['vertex'])),
                 ', '.join('%.4ff' % w for w in p['work']), ', '.join('%.5ff' % b for b in p['bytes']), p['base']))
  rows_out.append('  {  // ' + CLASSES[ci] + '\n    ' + ',\n    '.join(cells) + '}')
lines.append(',\n'.join(rows_out))
lines.append('}};')
open(out, 'w').write('\n'.join(lines) + '\n')
print('\n'.join(report))
print(f'budget_min {budget_min:.0f}  budget_max {budget_max:.0f}  ratio {budget_max / budget_min:.2f}')
