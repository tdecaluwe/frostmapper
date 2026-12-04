#!/usr/bin/env python3
"""libaom speed-preset frontier vs the tiny encoder tiers.

libaom's wasm build only ships speed 7, so the other libaom speed presets are measured natively (interleaved with
each other) and their times scaled to wasm with the per-provider wasm/native ratio at speed 7; tiny and libaom s7 wasm
times come from pareto.py, where they are measured interleaved in one process. Sizes are compared at equal
PSNR (log-size interpolated along each encoder's quality ladder) to libaom speed 7 at q75.
Tiny numbers come from results/pareto.json (wasm, run bench/pareto.py first).

    python3 frontier.py [--speeds 5,6,7,8,9] -> results/frontier.json, appended to tiny/RESULTS.md by pareto_report.py
"""
import argparse, json, os, sys
import numpy as np
import common as C

BASE = dict(speed=7, matrix=6, subsample=0, tune_screen=1, intrabc=0, tune=0, cdef=1)  # shipped preset
QS = [55, 65, 75, 85]


def psnr(a, b):
  mse = np.mean((a[..., :3].astype(float) - b[..., :3].astype(float)) ** 2)
  return min(60.0, 10 * np.log10(255 ** 2 / max(mse, 1e-9)))


def ladders(tiles, speeds, rounds=5):
  """quality ladders for all speeds; timing interleaved across speeds (round-robin per tile and round, best of rounds)."""
  out = {s: {} for s in speeds}
  for q in QS:
    by = {s: [] for s in speeds}; ps = {s: [] for s in speeds}; ms = {s: [] for s in speeds}
    for t in tiles:
      rgba = C.load_rgba(t); best = {s: 1e9 for s in speeds}; data = {}
      for r in range(rounds):
        for k in range(len(speeds)):
          s = speeds[(k + r) % len(speeds)]
          data[s], m = C.native_encode(rgba, dict(BASE, speed=s, quality=q)); best[s] = min(best[s], m)
      for s in speeds:
        by[s].append(len(data[s]) / t['bytes'] * 100); ps[s].append(psnr(rgba, C.avifdec(data[s]))); ms[s].append(best[s])
    for s in speeds: out[s][q] = dict(pct=float(np.mean(by[s])), psnr=float(np.mean(ps[s])), ms=float(np.median(ms[s])))
  return out


def size_at(rows, target):
  """log-interpolated size % at the target PSNR along a quality ladder {q: {pct, psnr}}."""
  pts = sorted((r['psnr'], np.log(r['pct'])) for r in rows.values())
  x = [p for p, _ in pts]; y = [s for _, s in pts]
  return float(np.exp(np.interp(target, x, y, left=None, right=None)))


def main():
  ap = argparse.ArgumentParser()
  ap.add_argument('--speeds', default='5,6,7,8,9')
  ap.add_argument('--providers', default='kartverket,swisstopo,ign,otm')
  ap.add_argument('--per-terrain', type=int, default=0, help='0 = all tiles (match pareto.py)')
  ap.add_argument('--rounds', type=int, default=3)
  a = ap.parse_args()
  par = json.load(open(os.path.join(C.RESULTS, 'pareto.json')))
  out = {}
  for prov in a.providers.split(','):
    tiles = C.subset(C.manifest(prov), per_terrain=a.per_terrain or None)
    P = par[prov]
    ref = P['libaom']['75']                     # libaom wasm, speed 7, q75: the reference point
    nat = ladders(tiles, list(map(int, a.speeds.split(','))), a.rounds)
    scale = ref['ms_med'] / nat[7][75]['ms']    # wasm / native time ratio for libaom
    res = {}
    for s, rows in nat.items():
      res[f'libaom s{s}'] = dict(size=size_at(rows, ref['psnr']) / ref['pct'] * 100 - 100, ms=rows[75]['ms'] * scale, native_ms=rows[75]['ms'])
    for enc in [e for e in ('tiny', 'tiny-bal', 'tiny-fast') if e in P]:
      rows = {int(q): r for q, r in P[enc].items()}
      res[enc] = dict(size=size_at(rows, ref['psnr']) / ref['pct'] * 100 - 100, ms=rows[75]['ms_med'])
    # non-dominated set in (size, ms)
    for k, v in res.items():
      v['dominated_by'] = [o for o, w in res.items() if o != k and w['size'] <= v['size'] and w['ms'] <= v['ms'] and (w['size'] < v['size'] or w['ms'] < v['ms'])]
    out[prov] = dict(scale=scale, points=res)
    print(prov, f'wasm/native {scale:.2f}', file=sys.stderr)
    for k, v in res.items():
      print(f'  {k:12s} size {v["size"]:+6.1f}%  ms {v["ms"]:6.1f}  {"dominated by " + ",".join(v["dominated_by"]) if v["dominated_by"] else "PARETO"}', file=sys.stderr)
  json.dump(out, open(os.path.join(C.RESULTS, 'frontier.json'), 'w'), indent=1)
  write_md(out)


def write_md(out):
  md = os.path.join(C.HERE, '..', 'tiny', 'RESULTS.md')
  s = open(md).read()
  h = '## libaom speed presets vs tiny tiers'
  if h in s: s = s[:s.index(h)].rstrip() + '\n'
  L = ['', h, '',
       'Size at equal PSNR relative to libaom speed 7 q75 (the shipped preset), and wasm median ms. libaom speeds other than 7 are',
       'measured natively and scaled by the per-provider wasm/native ratio at speed 7. **bold** = on the Pareto frontier (no other point',
       'is both smaller and faster).', '',
       '| provider | ' + ' | '.join(next(iter(out.values()))['points'].keys()) + ' |',
       '|---|' + '---|' * len(next(iter(out.values()))['points'])]
  for prov, d in ((k, v) for k, v in out.items() if not k.startswith('_')):
    cells = []
    for k, v in d['points'].items():
      c = f"{v['size']:+.1f}% / {v['ms']:.0f}"
      cells.append(f'**{c}**' if not v['dominated_by'] else c)
    L.append(f'| {prov} | ' + ' | '.join(cells) + ' |')
  open(md, 'w').write(s + '\n'.join(L) + '\n')


if __name__ == '__main__':
  if sys.argv[1:] == ['--md']: write_md(json.load(open(os.path.join(C.RESULTS, 'frontier.json'))))
  else: main()
