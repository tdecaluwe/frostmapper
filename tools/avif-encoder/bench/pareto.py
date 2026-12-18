#!/usr/bin/env python3
"""Pareto benchmark: libaom (lean wasm, shipped preset) vs the tiny encoder (wasm), both run in Node/V8,
decoded with libavif's avifdec, scored on the cartography metrics.

    python3 pareto.py --providers kartverket,swisstopo,ign,otm --per-terrain 2 --qs 55,65,75,85
    Results -> results/pareto.json, results/pareto.png
"""
import argparse, json, os, subprocess, sys, tempfile
from concurrent.futures import ThreadPoolExecutor
import numpy as np
import common as C, metrics as M

HERE = os.path.dirname(os.path.abspath(__file__))
# libaom is the reference only (it will not ship): the unstripped build, which has every code path (the lean dist module traps
# outside the shipped presets, e.g. at q55)
LIBAOM_FULL = '/opt/build/fmavif-full.wasm'
TINY_WASM = os.environ.get('TINY_WASM', os.path.join(HERE, '..', 'dist', 'tiny-wide.wasm'))
SPEEDS = {'tiny': 0, 'tiny-bal': 0.8, 'tiny-fast': 1}
WASM = {'libaom': os.environ.get('LIBAOM_WASM', LIBAOM_FULL if os.path.exists(LIBAOM_FULL) else os.path.join(HERE, '..', 'dist', 'fmavif.wasm')),
        **dict.fromkeys(SPEEDS, TINY_WASM)}
KEYS = ['psnr', 'ssim', 'de_mean', 'de_p99', 'line_de', 'edge_ret', 'ringing', 'stray', 'text_ssim', 'glyph_flip']


def encode_all(wasm, q, tiles, d, speed):
  lst = os.path.join(d, 'list.txt'); names = []
  with open(lst, 'w') as f:
    for t in tiles:
      p = os.path.join(d, C.tile_name(t) + '.rgba'); C.load_rgba(t).tofile(p); f.write(p + '\n'); names.append(os.path.basename(p))
  out = os.path.join(d, f'out_{q}')
  r = subprocess.run(['node', os.path.join(HERE, 'enc_batch.mjs'), wasm, str(q), lst, out] + ([str(speed)] if speed is not None else []), capture_output=True, text=True, check=True)
  return json.loads(r.stdout), out


def score(tile, avif_path):
  orig = C.load_rgba(tile)
  m = M.evaluate(orig, C.avifdec(open(avif_path, 'rb').read()))
  m['psnr'] = min(m['psnr'], 60.0)
  return m


def main():
  ap = argparse.ArgumentParser()
  ap.add_argument('--providers', default='kartverket,swisstopo,ign,otm')
  ap.add_argument('--per-terrain', type=int, default=0, help='tiles per terrain class (0 = all 520 tiles; small subsets skew timings)')
  ap.add_argument('--qs', default='55,65,75,85')
  ap.add_argument('--encoders', default='libaom,tiny,tiny-bal,tiny-fast')
  ap.add_argument('--rounds', type=int, default=3)
  ap.add_argument('--time-qs', default='75', help='qualities to time (the frontier uses q75)')
  ap.add_argument('--extra', action='append', default=[], help='extra encoder name=module.wasm (e.g. a previous build)')
  ap.add_argument('--out', default=os.path.join(C.RESULTS, 'pareto.json'))
  a = ap.parse_args()
  qs = [int(x) for x in a.qs.split(',')]; tqs = {int(x) for x in a.time_qs.split(',')}
  for x in a.extra: n, w = x.split('=', 1); WASM[n] = w
  results = {}; n_tiles = 0; n_per = {}
  for prov in a.providers.split(','):
    tiles = C.subset(C.manifest(prov), per_terrain=a.per_terrain or None)
    print(prov, len(tiles), 'tiles', file=sys.stderr); n_tiles += len(tiles); n_per[prov] = len(tiles)
    results[prov] = {}
    encs = a.encoders.split(',') + [x.split('=', 1)[0] for x in a.extra]
    for q in qs:
      with tempfile.TemporaryDirectory() as d:
        for enc in encs:
          info, out = encode_all(WASM[enc], q, tiles, d, SPEEDS.get(enc))
          with ThreadPoolExecutor(8) as ex:
            ms_ = list(ex.map(lambda t: score(t, os.path.join(out, C.tile_name(t) + '.rgba.avif')), tiles))
          row = {k: float(np.mean([m[k] for m in ms_])) for k in KEYS if k in ms_[0]}
          sizes = np.array([info[C.tile_name(t) + '.rgba']['bytes'] for t in tiles], float)
          orig = np.array([t['bytes'] for t in tiles], float)
          row.update(pct=float(np.mean(sizes / orig) * 100), bytes=float(sizes.mean()))
          results[prov].setdefault(enc, {})[q] = row
        if q not in tqs: continue
        # timing: all encoders interleaved in one process (round-robin per tile and round), best of --rounds per tile,
        # so machine-load changes affect every encoder equally
        r = subprocess.run(['node', os.path.join(HERE, 'time_interleaved.mjs'), str(q), str(a.rounds), os.path.join(d, 'list.txt')] +
                           [f'{e}={WASM[e]}' for e in encs], capture_output=True, text=True, check=True,
                           env=dict(os.environ, TINY_BENCH_SPEEDS=json.dumps(SPEEDS)))
        tm = json.loads(r.stdout)
      for enc in encs if q in tqs else []:
        row = results[prov][enc][q]
        times = np.array([tm[enc][C.tile_name(t) + '.rgba'] for t in tiles])
        row.update(ms_med=float(np.median(times)), ms_p90=float(np.percentile(times, 90)), ms_mean=float(times.mean()))
      for enc in encs:
        row = results[prov][enc][q]; tms = f' ms med {row["ms_med"]:.0f} p90 {row["ms_p90"]:.0f}' if 'ms_med' in row else ''
        print(f'{prov} {enc} q{q}: {row["pct"]:.1f}% psnr {row["psnr"]:.2f} ring {row["ringing"]:.3f} lineDE {row["line_de"]:.2f}{tms}', file=sys.stderr)
  results['_meta'] = dict(tiles=n_tiles, rounds=a.rounds, time_qs=sorted(tqs)); results['_n'] = n_per
  json.dump(results, open(a.out, 'w'), indent=1)


if __name__ == '__main__':
  main()
