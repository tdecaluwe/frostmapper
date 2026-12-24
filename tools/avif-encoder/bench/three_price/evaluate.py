"""Compare two encoders (baseline = shipped controller, tp = three-price) on scored test runs.
usage: evaluate.py BASE_SCORED.jsonl TP_SCORED.jsonl TILES.json [--json OUT] [--tile-slope]

Cost of one encode = equivalent bytes at a common PSNR per tile and quality:
    R_eq = R * exp(-k (PSNR - PSNR_ref)),  PSNR_ref = the baseline's PSNR at its middle speed,
    k = d ln R / d PSNR, layer median of the baseline's local slope between neighbouring qualities.
Matched-time comparison: per layer and quality, each encoder gives a curve (mean CPU ms, sum R_eq) over its
speeds; both curves are interpolated (linear in log time, along their lower fronts) at every baseline speed's mean
time, or at TP's fastest time where the baseline is faster than that. Nothing is extrapolated.
Per-tile: at that same time and interpolation, the share of tiles that are no larger (within 0.5 %) in R_eq.
Effort constancy: coefficient of variation of CPU ms across all tiles at each speed (lower = more predictable)."""
import sys, json, math, collections, statistics
import os
MEASURE = os.environ.get('MEASURE', 'psnr')   # of measure.py; the same between 4:4:4 encodes, wpsnr between subsampling modes
base = [json.loads(l) for l in open(sys.argv[1])]
tp = [json.loads(l) for l in open(sys.argv[2])]
info = json.load(open(sys.argv[3]))
out_json = sys.argv[sys.argv.index('--json') + 1] if '--json' in sys.argv else None
qualities = sorted({r['q'] for r in base})
bs = sorted({r['s'] for r in base}); ts = sorted({r['s'] for r in tp})
mid = bs[len(bs) // 2]
B = {(r['id'], r['q'], r['s']): r for r in base}
T = {(r['id'], r['q'], r['s']): r for r in tp}
ids = sorted({r['id'] for r in base} & {r['id'] for r in tp})
layers = sorted({info[i]['layer'] for i in ids})
# slope per layer and quality from the baseline middle speed
k = {}
for L in layers:
  for qi, q in enumerate(qualities):
    lo, hi = qualities[max(qi - 1, 0)], qualities[min(qi + 1, len(qualities) - 1)]
    ks = []
    for i in ids:
      if info[i]['layer'] != L: continue
      a, b = B.get((i, lo, mid)), B.get((i, hi, mid))
      if a and b and abs(b[MEASURE] - a[MEASURE]) > 0.05:
        v = (math.log(b['bytes']) - math.log(a['bytes'])) / (b[MEASURE] - a[MEASURE])
        if v > 0: ks.append(v)
    k[(L, q)] = statistics.median(ks) if ks else 0.1
own = {}   # --tile-slope: each tile's own rate slope, in place of its layer's median
if '--tile-slope' in sys.argv:
  for L in layers:
    for qi, q in enumerate(qualities):
      lo, hi = qualities[max(qi - 1, 0)], qualities[min(qi + 1, len(qualities) - 1)]
      for i in ids:
        a, b = B.get((i, lo, mid)), B.get((i, hi, mid))
        v = (math.log(b['bytes']) - math.log(a['bytes'])) / (b[MEASURE] - a[MEASURE]) if a and b and abs(b[MEASURE] - a[MEASURE]) > 0.05 else 0
        if info[i]['layer'] == L: own[(i, q)] = min(max(v, k[(L, q)] / 3), k[(L, q)] * 3) if v > 0 else k[(L, q)]
def req(r, ref, kk): return r['bytes'] * math.exp(-kk * (r[MEASURE] - ref))
summary, rows = [], []
wins_total = n_total = 0
for L in layers:
  tiles = [i for i in ids if info[i]['layer'] == L]
  for q in qualities:
    kk = k[(L, q)]
    ref = {i: B[(i, q, mid)][MEASURE] for i in tiles}
    def curve(D, speeds):
      pts = []
      for s in speeds:
        rs = [D[(i, q, s)] for i in tiles]
        pts.append((s, statistics.mean(r['ms'] for r in rs), sum(req(r, ref[r['id']], own.get((r['id'], q), kk)) for r in rs),
                    {r['id']: req(r, ref[r['id']], own.get((r['id'], q), kk)) for r in rs}))
      return pts
    bc, tc = curve(B, bs), curve(T, ts)
    # Lower front in (log time, bytes) for BOTH encoders: the operating points a caller would pick.
    def lower(c):
      front = []
      for p in sorted(c, key=lambda p: p[1]):
        if not front or p[2] < front[-1][2]: front.append(p)
      return front
    bf, tf = lower(bc), lower(tc)
    def at(front, t):
      # Interpolated linearly in log time, total and per tile alike; held at the ends, never extrapolated.
      if t <= front[0][1]: return front[0][2], front[0][3]
      if t >= front[-1][1]: return front[-1][2], front[-1][3]
      for a, b in zip(front, front[1:]):
        if a[1] <= t <= b[1]:
          f = (math.log(t) - math.log(a[1])) / (math.log(b[1]) - math.log(a[1]))
          return a[2] + f * (b[2] - a[2]), {i: a[3][i] + f * (b[3][i] - a[3][i]) for i in tiles}
    for s, t0, _, _ in bc:
      # Baseline faster than TP's fastest point: compare at TP's fastest time instead, where the baseline is
      # interpolated between measured speeds. Holding TP at its fastest against the faster baseline would
      # credit TP with extra time; extrapolating TP invents bytes.
      t = max(t0, tf[0][1])
      beyond = '<' if t0 < tf[0][1] else '*' if t0 >= tf[-1][1] else ''
      if t > max(p[1] for p in bc): beyond = '!'  # no baseline this slow: TP has extra time
      (total, per), (v, tper) = at(bf, t), at(tf, t)
      wins = sum(tper[i] <= per[i] * 1.005 for i in tiles)
      wins_total += wins; n_total += len(tiles)
      rows.append(dict(layer=L, q=q, s=s, base_ms=t0, cmp_ms=t, base_bytes=total, tp_bytes=v,
                       delta=100 * (v / total - 1), tile_wins=wins, tiles=len(tiles), beyond=beyond))
# report
print(f"{'layer':11s} {'q':>3s} | " + ' '.join(f"s{s:<5g}" for s in bs) + "   (equivalent bytes, TP vs baseline at the baseline's time; tile wins)")
agg = collections.defaultdict(list)
for L in layers:
  for q in qualities:
    rr = [r for r in rows if r['layer'] == L and r['q'] == q]
    print(f"{L:11s} {q:3d} | " + ' '.join(f"{r['delta']:+5.1f}{r['beyond'] or ' '}" for r in rr) +
          f"   wins {sum(r['tile_wins'] for r in rr)}/{sum(r['tiles'] for r in rr)}")
    for r in rr: agg[r['s']].append(r['delta'])
print('mean over layers and qualities per baseline speed: ' + '  '.join(f"s{s:g}: {statistics.mean(v):+.2f}%" for s, v in sorted(agg.items())))
print(f'all cells: mean {statistics.mean(r["delta"] for r in rows):+.2f}%, cells where TP is >1% larger: '
      f'{sum(r["delta"] > 1 for r in rows)}/{len(rows)}; per-tile no-worse share {100 * wins_total / n_total:.1f}%')
print('* = baseline slower than the slowest TP setting: TP value at its slowest (fewer ms) point')
print('< = baseline faster than the fastest TP setting: both compared at the fastest TP time')
print('! = TP fastest is slower than every baseline setting: no matched time exists')
# effort constancy
def cv(D, speeds):
  outr = []
  for s in speeds:
    ms = [D[(i, q, s)]['ms'] for i in ids for q in qualities]
    lay = [statistics.mean(D[(i, q, s)]['ms'] for i in ids if info[i]['layer'] == L for q in qualities) for L in layers]
    outr.append((s, statistics.mean(ms), statistics.pstdev(ms) / statistics.mean(ms), max(lay) / min(lay),
                 statistics.quantiles(ms, n=20)[18]))
  return outr
print('\neffort: speed, mean ms, CV across tiles x qualities, max/min layer mean, p95 ms')
for name, D, sp in (('baseline', B, bs), ('three-price', T, ts)):
  for s, m, c, r, p95 in cv(D, sp):
    print(f"  {name:11s} s={s:<6g} {m:6.1f} ms  CV {c:4.2f}  layer spread {r:4.1f}x  p95 {p95:6.1f}")
# The same speed label is not the same effort: compare the CV at matched mean effort, TP interpolated
# linearly in log mean between its neighbouring speeds.
tcv = sorted((m, c) for _, m, c, _, _ in cv(T, ts))
print('\neffort constancy at matched mean effort: baseline CV / three-price CV at the same mean')
for s, m, c, _, _ in cv(B, bs):
  lo = [p for p in tcv if p[0] <= m]; hi = [p for p in tcv if p[0] >= m]
  if not lo or not hi: print(f"  s={s:<6g} {m:6.1f} ms  {c:4.2f} / outside TP's range"); continue
  (m0, c0), (m1, c1) = lo[-1], hi[0]
  t = 0 if m1 == m0 else (math.log(m) - math.log(m0)) / (math.log(m1) - math.log(m0))
  print(f"  s={s:<6g} {m:6.1f} ms  {c:4.2f} / {c0 + t * (c1 - c0):4.2f}")
if out_json: json.dump(dict(rows=rows), open(out_json, 'w'))
