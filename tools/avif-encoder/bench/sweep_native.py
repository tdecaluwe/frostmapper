#!/usr/bin/env python3
"""Native parameter sweep with the same libaom + fmavif.c as the wasm build.

    python3 sweep_native.py --provider kartverket [--per-terrain 4] [--variants a,b]

Each variant is encoded at a ladder of qualities; for every variant the metrics
are interpolated at the file size of the baseline at q=75 ("iso-size"), so
variants are compared at equal bytes, not equal quality number.
Output: results/sweep-<provider>.json and a table on stdout.
"""
import argparse, json, os, sys
from concurrent.futures import ProcessPoolExecutor
import numpy as np
import common as C
import metrics as M

BASE = dict(quality=75, speed=7, matrix=6, subsample=0, tune_screen=1, intrabc=0, tune=0, cdef=1)  # = shipped presets
QS = [int(q) for q in os.environ.get('QS', '60,65,70,75,80,85,90').split(',')]
TOOLS = {  # libaom tool switches (AV1E_SET_* ids) probed for code size vs quality
  'restoration-off': (59, 0), 'tx64-off': (80, 0), 'rect-tx-off': (82, 0), 'flip-idtx-off': (81, 0),
  'filter-intra-off': (98, 0), 'cfl-off': (101, 0), 'smooth-intra-off': (99, 0), 'paeth-off': (100, 0),
  'edge-filter-off': (78, 0), 'angle-delta-off': (106, 0), 'directional-off': (145, 0), 'diagonal-off': (141, 0),
  'dct-only': (119, 1), 'reduced-tx-set': (118, 1), 'rect-part-off': (73, 0), 'ab-part-off': (74, 0),
  '1to4-part-off': (75, 0), 'order-hint-off': (79, 0), 'ref-mvs-off': (84, 0), 'tx-size-search-off': (146, 0),
  'default-tx-only': (121, 1), 'auto-intra-tools-off': (151, 1),
}
VARIANTS = {
  'baseline': {},
  'speed6': dict(speed=6), 'speed5': dict(speed=5), 'speed8': dict(speed=8),
  'no-screen': dict(tune_screen=0),
  'intrabc': dict(intrabc=1),
  'palette-off': dict(palette=0), 'palette-on': dict(palette=1),
  'sharp1': dict(sharpness=1), 'sharp3': dict(sharpness=3),
  'deltaq0': dict(deltaq_mode=0), 'deltaq1': dict(deltaq_mode=1),
  'chroma-dq': dict(chroma_deltaq=1),
  'aq1': dict(aq_mode=1), 'aq2': dict(aq_mode=2),
  'tune-psnr': dict(tune=0),
  'cdef-on': dict(cdef=1), 'cdef-off': dict(cdef=0),
  'identity': dict(matrix=0), 'bt709': dict(matrix=1),
  '420': dict(subsample=1),
  'psnr+cdef': dict(tune=0, cdef=1),
  'psnr+cdef+s6': dict(tune=0, cdef=1, speed=6),
  'cdef+s6': dict(cdef=1, speed=6),
}


VARIANTS.update({k: dict(ctl=[v]) for k, v in TOOLS.items()})


def job(args):
  provider, tname, tile, vname, opts, q = args
  rgba = C.load_rgba(tile)
  o = dict(BASE, **opts, quality=q)
  data, ms = C.native_encode(rgba, o)
  dec = C.avifdec(data)
  m = M.evaluate(rgba, dec)
  m.update(bytes=len(data), ms=ms, orig=tile['bytes'])
  return (vname, q, tname, m)


def agg(rows):
  keys = ['psnr', 'ssim', 'de_mean', 'de_p99', 'line_de', 'edge_ret', 'ringing', 'stray', 'ms']
  out = {k: float(np.mean([r[k] for r in rows])) for k in keys}
  out['pct'] = 100 * sum(r['bytes'] for r in rows) / sum(r['orig'] for r in rows)
  out['bytes'] = float(np.mean([r['bytes'] for r in rows]))
  out['worst_psnr'] = float(min(r['psnr'] for r in rows))
  out['ms_p90'] = float(np.percentile([r['ms'] for r in rows], 90))
  return out


def iso(curve, target_pct):
  """Interpolate every metric along the quality ladder at a given size %."""
  pts = sorted(curve.items(), key=lambda kv: kv[1]['pct'])
  xs = np.log([p[1]['pct'] for p in pts])
  res = {}
  for k in pts[0][1]:
    ys = [p[1][k] for p in pts]
    res[k] = float(np.interp(np.log(target_pct), xs, ys))
  return res


def main():
  ap = argparse.ArgumentParser()
  ap.add_argument('--provider', required=True)
  ap.add_argument('--per-terrain', type=int, default=4)
  ap.add_argument('--variants', default=','.join(VARIANTS))
  ap.add_argument('--jobs', type=int, default=os.cpu_count())
  a = ap.parse_args()
  tiles = C.subset(C.manifest(a.provider), per_terrain=a.per_terrain)
  names = a.variants.split(',')
  qs = QS
  tasks = [(a.provider, C.tile_name(t), t, v, VARIANTS[v], q) for v in names for q in qs for t in tiles]
  print(f'{a.provider}: {len(tiles)} tiles x {len(names)} variants x {len(qs)} q = {len(tasks)} encodes', file=sys.stderr)
  rows = {}
  with ProcessPoolExecutor(a.jobs) as ex:
    for v, q, tn, m in ex.map(job, tasks, chunksize=8):
      rows.setdefault(v, {}).setdefault(q, []).append(m)
  curves = {v: {q: agg(r) for q, r in qq.items()} for v, qq in rows.items()}
  os.makedirs(C.RESULTS, exist_ok=True)
  json.dump(dict(provider=a.provider, tiles=len(tiles), curves=curves),
            open(os.path.join(C.RESULTS, f'sweep-{a.provider}.json'), 'w'), indent=1)
  base_pct = curves['baseline'][75]['pct'] if 'baseline' in curves else None
  print(f'\n== {a.provider}: variants at the size of baseline q75 ({base_pct:.1f}% of original) ==')
  hdr = f"{'variant':12s} {'q@iso':>6s} {'pct':>6s} {'psnr':>6s} {'ssim':>7s} {'de99':>6s} {'lineDE':>6s} {'edgeR':>6s} {'ring':>6s} {'stray%':>7s} {'ms':>6s}"
  print(hdr)
  for v in names:
    if v not in curves: continue
    r = iso(curves[v], base_pct)
    print(f"{v:12s} {'':>6s} {r['pct']:6.1f} {r['psnr']:6.2f} {r['ssim']:7.4f} {r['de_p99']:6.2f} "
          f"{r['line_de']:6.2f} {r['edge_ret']:6.3f} {r['ringing']:6.3f} {r['stray']:7.4f} {r['ms']:6.1f}")


if __name__ == '__main__':
  main()
