#!/usr/bin/env python3
"""Canned reports on the encode log (LOGGING.md). A config is BUILD|SETTINGS, BUILD = tier (best / bal / fast), build
name or build-id prefix; SETTINGS = canonical settings, '' = the build's defaults, or a phase-grid label
(map, photo, map^deblock, photo^cdef, f01010110, ...: see logrun.phase_configs).

    python3 logquery.py summary
    python3 logquery.py bd    --a 'best|' --b 'fast|'                 # size at equal PSNR, per layer, layers weighted equally
    python3 logquery.py time  --a 'best|' --b 'fast|'                 # paired speed ratios (median per layer): modelled cost
                                                                      # (cost_mi, deterministic), then CPU and wall time
    python3 logquery.py read  --a 'best|map' --b 'best|map^deblock'   # readability deltas at equal quality
    python3 logquery.py labels --tool deblock --tier bal --out labels.csv   # per-tile training labels (both baselines)
    python3 logquery.py labels --a 'bal|map' --b 'bal|map^cdef' --out x.json

Size at equal PSNR uses frontier.size_at (log-size interpolated along the quality ladder, PSNR capped at 60 dB, as in
pareto_report.py / frontier.py): B's size at A's PSNR, averaged over A's ladder points inside B's PSNR range (a discrete
Bjontegaard rate). Per layer: on the mean curves of the layer's tiles; overall: layers weighted equally.
"""
import argparse, csv, json, math, os, sys
import numpy as np
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import common as C, logdb as L, logrun as R
from frontier import size_at

CAP = 60.0
READ = ['psnr', 'ssim', 'de_p99', 'line_de', 'edge_ret', 'ringing', 'stray', 'text_ssim', 'glyph_flip']


def resolve(db, spec):
  """'tier|settings' -> (build_id, settings canon, label)."""
  b, _, s = spec.partition('|')
  rows = db.execute('SELECT build_id, name, tier FROM builds').fetchall()
  hit = [r for r in rows if r[2] == b] or [r for r in rows if r[1] == b] or [r for r in rows if r[0].startswith(b)]
  if not hit: sys.exit(f'no build matches {b!r}')
  bid, tier = hit[-1][0], hit[-1][2]
  if len(hit) > 1:   # several builds of a tier: the one with the most encodes
    bid = max(hit, key=lambda r: db.execute('SELECT COUNT(*) FROM encodes WHERE build_id=?', (r[0],)).fetchone()[0])[0]
  if s and '=' not in s:
    grid = {lab: st for ph in ('b', 'c') for lab, st in R.phase_configs(ph, tier or 'best', tier or 'best')}
    if s not in grid: sys.exit(f'unknown grid label {s!r}')
    s = L.canon_settings(grid[s])[0]
  else: s = L.canon_settings(s)[0]
  return bid, s, spec


def where_tiles(a):
  w, p = [], []
  if a.providers: w.append('t.provider IN (%s)' % ','.join('?' * len(a.providers.split(',')))); p += a.providers.split(',')
  if a.holdout == 'exclude': w.append('t.holdout=0')
  if a.holdout == 'only': w.append('t.holdout=1')
  if a.origin: w.append('t.origin=?'); p.append(a.origin)
  return (' AND ' + ' AND '.join(w)) if w else '', p


def fetch(db, cfg, a, cols='e.q, e.bytes, e.psnr, e.ms'):
  bid, s, _ = cfg; w, p = where_tiles(a)
  out = {}
  for r in db.execute(f'SELECT t.tile_id, t.provider, {cols} FROM encodes e JOIN tiles t USING(tile_id) WHERE e.build_id=? AND e.settings=? AND e.aq=? AND e.decode_ok=1{w}',
                      [bid, s, a.aq] + p):
    out.setdefault(r[0], {'provider': r[1], 'q': {}})['q'][r[2]] = r[3:]
  return out


def paired(A, B):
  return [t for t in A if t in B and set(A[t]['q']) == set(B[t]['q']) and len(A[t]['q']) >= 2]


def bd_curves(ra, rb):
  """ra / rb: {q: {'pct' or 'bytes', 'psnr'}} -> % size change of B at A's PSNR (nan if no overlap)."""
  ca = {q: dict(pct=v['bytes'], psnr=min(v['psnr'], CAP)) for q, v in ra.items()}
  cb = {q: dict(pct=v['bytes'], psnr=min(v['psnr'], CAP)) for q, v in rb.items()}
  lo, hi = min(r['psnr'] for r in cb.values()), max(r['psnr'] for r in cb.values())
  pts = [r for r in ca.values() if lo <= r['psnr'] <= hi]
  if not pts or hi - lo < 1e-6: return float('nan')
  return 100 * (math.exp(np.mean([math.log(size_at(cb, r['psnr']) / r['pct']) for r in pts])) - 1)


def tile_curve(d):
  return {q: dict(bytes=max(v[0], 1), psnr=v[1]) for q, v in d['q'].items()}


def report_bd(db, a):
  A, B = fetch(db, resolve(db, a.a), a), fetch(db, resolve(db, a.b), a)
  ts = paired(A, B); per = {}
  for t in ts: per.setdefault(A[t]['provider'], []).append(t)
  print(f'size of {a.b} at the PSNR of {a.a} (negative = smaller), {len(ts)} paired tiles')
  print(f'{"layer":12s} {"class":7s} {"tiles":>5s} {"BD %":>7s} {"tile median %":>14s}')
  res = {}
  for prov in sorted(per, key=lambda p: (C.kind(p), p)):
    lst = per[prov]; qs = sorted(A[lst[0]]['q'])
    mean = lambda D: {q: dict(bytes=float(np.mean([D[t]['q'][q][0] for t in lst])), psnr=float(np.mean([min(D[t]['q'][q][1], CAP) for t in lst]))) for q in qs}
    v = bd_curves(mean(A), mean(B)); tv = [bd_curves(tile_curve(A[t]), tile_curve(B[t])) for t in lst]
    res[prov] = v
    print(f'{prov:12s} {C.kind(prov):7s} {len(lst):5d} {v:+7.2f} {np.nanmedian(tv) if not all(map(math.isnan, tv)) else float("nan"):+14.2f}')
  for k in ('carto', 'aerial'):
    v = [x for p, x in res.items() if C.kind(p) == k and not math.isnan(x)]
    if v: print(f'{"mean " + k:20s} {len(v):5d} layers {np.mean(v):+7.2f}  (layers weighted equally)')


MEASURES = {'cost': ('e.cost_mi', 'Mi'), 'wasm': ('e.cost_wasm_ms', 'ms'), 'cpu': ('e.cpu_ms', 'ms'), 'wall': ('e.ms', 'ms')}


def report_time(db, a):
  """Paired per-tile speed ratios B / A. Primary: the modelled cost (cost_mi: work counters x cost_model.json, deterministic,
  independent of machine load); secondary: wasm-modelled ms, best-of-rounds CPU ms and wall ms (load-dependent).
  Rows without counters (older logs) have no cost; --measure picks the column the layer summary uses."""
  ms = list(MEASURES)
  cols = 'e.q, ' + ', '.join(MEASURES[m][0] for m in ms)
  A, B = fetch(db, resolve(db, a.a), a, cols), fetch(db, resolve(db, a.b), a, cols)
  ts = [t for t in A if t in B]; per = {}
  for t in ts: per.setdefault(A[t]['provider'], []).append(t)
  prim = a.measure
  print(f'speed {a.b} / {a.a}: median of paired per-(tile, q) ratios; primary = {prim} ({MEASURES[prim][0]}); n = pairs with that measure')
  print(f'{"layer":12s} {"tiles":>5s} ' + ' '.join(f'{m + " x":>8s}' for m in ms) + f'  {prim} {"A -> B":>16s} {"n":>5s}')
  agg = {}
  for prov in sorted(per, key=lambda p: (C.kind(p), p)):
    rat = {m: [] for m in ms}; va, vb = [], []
    for t in per[prov]:
      for q in set(A[t]['q']) & set(B[t]['q']):
        for i, m in enumerate(ms):
          x, y = A[t]['q'][q][i], B[t]['q'][q][i]
          if x and y:
            rat[m].append(y / x)
            if m == prim: va.append(x); vb.append(y)
    med = {m: float(np.median(v)) if v else float('nan') for m, v in rat.items()}
    for m in ms:
      if rat[m]: agg.setdefault((C.kind(prov), m), []).append(med[m])
    if any(rat.values()):
      unit = MEASURES[prim][1]
      ab = f'{np.median(va):7.1f} -> {np.median(vb):7.1f} {unit}' if va else f'{"-":>18s}'
      print(f'{prov:12s} {len(per[prov]):5d} ' + ' '.join(f'{med[m]:8.3f}' for m in ms) + f'  {ab} {len(rat[prim]):5d}')
  for k in ('carto', 'aerial', 'data'):
    v = {m: agg.get((k, m)) for m in ms}
    if any(v.values()): print(f'mean {k:8s} ' + ' '.join(f'{m} {np.mean(x):.3f}x ({len(x)} layers)' for m, x in v.items() if x) + '  (layers weighted equally)')
  if not any(agg.get((k, prim)) for k in ('carto', 'aerial', 'data')): print(f'no {prim} values (rows logged before the work counters?): try --measure wall')


def report_read(db, a):
  cols = 'e.q, ' + ', '.join('e.' + k for k in READ)
  A, B = fetch(db, resolve(db, a.a), a, cols), fetch(db, resolve(db, a.b), a, cols)
  ts = [t for t in A if t in B]; per = {}
  for t in ts: per.setdefault(A[t]['provider'], []).append(t)
  print(f'readability deltas {a.b} - {a.a} at equal quality setting (mean over tiles and q; PSNR capped at {CAP:.0f})')
  print(f'{"layer":12s} {"tiles":>5s} ' + ' '.join(f'{k:>10s}' for k in READ))
  for prov in sorted(per, key=lambda p: (C.kind(p), p)):
    d = {k: [] for k in READ}
    for t in per[prov]:
      for q in set(A[t]['q']) & set(B[t]['q']):
        for i, k in enumerate(READ):
          x, y = A[t]['q'][q][i], B[t]['q'][q][i]
          if x is not None and y is not None:
            if k == 'psnr': x, y = min(x, CAP), min(y, CAP)
            d[k].append(y - x)
    print(f'{prov:12s} {len(per[prov]):5d} ' + ' '.join(f'{np.mean(v) if v else float("nan"):+10.4f}' for v in d.values()))


def label_rows(db, a, cfg_a, cfg_b, extra):
  cols = 'e.q, e.bytes, e.psnr, e.ms, ' + ', '.join('e.' + k for k in READ[1:])
  A, B = fetch(db, cfg_a, a, cols), fetch(db, cfg_b, a, cols)
  CA, CB = fetch(db, cfg_a, a, 'e.q, e.cost_mi'), fetch(db, cfg_b, a, 'e.q, e.cost_mi')
  feats = ['tile_id', 'provider', 'layer_class', 'z', 'terrain', 'holdout', 'origin'] + L.FEATURES
  out = []
  for t in paired(A, B):
    row = dict(zip(feats, db.execute(f'SELECT {",".join(feats)} FROM tiles WHERE tile_id=?', (t,)).fetchone()))
    row.update(extra)
    row['bd_pct'] = bd_curves(tile_curve(A[t]), tile_curve(B[t]))
    qs = sorted(A[t]['q'])
    row['bytes_ratio'] = float(np.mean([B[t]['q'][q][0] / max(A[t]['q'][q][0], 1) for q in qs]))
    row['dpsnr'] = float(np.mean([min(B[t]['q'][q][1], CAP) - min(A[t]['q'][q][1], CAP) for q in qs]))
    ms = [(A[t]['q'][q][2], B[t]['q'][q][2]) for q in qs if A[t]['q'][q][2] and B[t]['q'][q][2]]
    row['time_ratio'] = float(np.median([y / x for x, y in ms])) if ms else None   # wall ms
    ca, cb = CA.get(t, {}).get('q', {}), CB.get(t, {}).get('q', {})
    cr = [cb[q][0] / ca[q][0] for q in qs if ca.get(q, (None,))[0] and cb.get(q, (None,))[0]]
    row['cost_ratio'] = float(np.median(cr)) if cr else None                          # modelled cost (cost_mi), deterministic
    for i, k in enumerate(READ[1:]):
      v = [B[t]["q"][q][3 + i] - A[t]["q"][q][3 + i] for q in qs if A[t]["q"][q][3 + i] is not None and B[t]["q"][q][3 + i] is not None]
      row['d_' + k] = float(np.mean(v)) if v else None
    # encoder decisions of the baseline at q75 (or the middle q)
    qm = 75 if 75 in qs else qs[len(qs) // 2]
    st = db.execute('SELECT * FROM encodes WHERE tile_id=? AND build_id=? AND settings=? AND q=? AND aq=?', (t, cfg_a[0], cfg_a[1], qm, a.aq))
    names = [d[0] for d in st.description]; r = st.fetchone()
    row.update({'base_' + n: v for n, v in zip(names, r) if n.startswith('s_')})
    out.append(row)
  return out


def report_labels(db, a):
  rows = []
  if a.tool:
    bid = resolve(db, f'{a.tier}|')[0]
    for mode in ('map', 'photo'):
      rows += label_rows(db, a, resolve(db, f'{a.tier}|{mode}'), resolve(db, f'{a.tier}|{mode}^{a.tool}'), dict(tool=a.tool, tier=a.tier, base=mode))
  else:
    rows = label_rows(db, a, resolve(db, a.a), resolve(db, a.b), dict(a=a.a, b=a.b))
  print(f'{len(rows)} labelled tiles', file=sys.stderr)
  if not rows: return
  if a.out and a.out.endswith('.json'): json.dump(rows, open(a.out, 'w'), indent=0)
  else:
    f = open(a.out, 'w', newline='') if a.out else sys.stdout
    w = csv.DictWriter(f, fieldnames=list(dict.fromkeys(k for r in rows for k in r))); w.writeheader(); w.writerows(rows)


def report_summary(db, a):
  print('runs:'); [print('  ', r) for r in db.execute('SELECT run_id, started, finished, host, load_start, load_end, rounds, phase, encodes, note FROM runs ORDER BY run_id DESC LIMIT 8')]
  print('builds:'); [print('  ', r) for r in db.execute('SELECT substr(build_id, 1, 12), name, tier, flags, gzip_bytes, substr(git_commit, 1, 8), git_dirty FROM builds')]
  print('tiles by origin / class:', db.execute('SELECT origin, layer_class, COUNT(*), SUM(holdout) FROM tiles GROUP BY 1, 2').fetchall())
  print('encodes by phase / tier:')
  for r in db.execute('SELECT e.phase, b.tier, COUNT(*), COUNT(DISTINCT e.tile_id), COUNT(DISTINCT e.settings), ROUND(AVG(e.ms), 1), SUM(1 - e.decode_ok), SUM(1 - e.deterministic), ROUND(AVG(e.cost_mi), 1), COUNT(e.cost_mi) FROM encodes e JOIN builds b USING(build_id) GROUP BY 1, 2'):
    print(f'   phase {r[0]} {r[1]}: {r[2]} encodes, {r[3]} tiles, {r[4]} settings, mean {r[5]} ms, mean cost {r[8]} Mi ({r[9]} with counters), {r[6]} decode failures, {r[7]} nondeterministic')
  pl = db.execute('SELECT status, COUNT(*) FROM plan GROUP BY 1').fetchall()
  if pl: print('plan:', pl)
  try: print('hosts:', db.execute('SELECT host, requests, ok, missing, errors, backoffs, stopped FROM hosts ORDER BY requests DESC').fetchall())
  except Exception: pass  # noqa: BLE001


def main():
  ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
  ap.add_argument('report', choices=['summary', 'bd', 'time', 'read', 'labels'])
  ap.add_argument('--db', default=L.DB_PATH); ap.add_argument('--a'); ap.add_argument('--b')
  ap.add_argument('--tool', choices=R.TOOLS); ap.add_argument('--tier', default='bal')
  ap.add_argument('--providers'); ap.add_argument('--holdout', choices=['include', 'exclude', 'only'], default='include')
  ap.add_argument('--origin', choices=['bench', 'stream']); ap.add_argument('--aq', type=int, default=100); ap.add_argument('--out')
  ap.add_argument('--measure', choices=list(MEASURES), default='cost', help='time: primary speed measure (default: modelled cost)')
  a = ap.parse_args()
  db = L.connect(a.db)
  globals()['report_' + a.report](db, a)


if __name__ == '__main__':
  main()
