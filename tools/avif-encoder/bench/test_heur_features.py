#!/usr/bin/env python3
"""heur_features.py (Python) and heur_features_ref.c (C reference) agree bit for bit on the benchmark set.

    python3 test_heur_features.py [--limit N]

Also checks that the derived 'photo' (today's rule from the counts) matches the encoder's own decision (s_photo of
the default encodes in the log), where the log has them.
"""
import argparse, os, subprocess, sys, tempfile
import numpy as np
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import common as C, heur_features as F


def main():
  ap = argparse.ArgumentParser(); ap.add_argument('--limit', type=int); a = ap.parse_args()
  tiles = [t for t in C.manifest() if C.kind(t['provider']) != 'data'][:a.limit]
  d = tempfile.mkdtemp()
  exe = os.path.join(d, 'hf')
  subprocess.run(['cc', '-O2', '-Wall', '-o', exe, os.path.join(HERE, 'heur_features_ref.c')], check=True)
  names = subprocess.run([exe, '--names'], capture_output=True, text=True, check=True).stdout.strip().split(',')
  assert names == F.FEATURES, (names, F.FEATURES)
  paths = []
  for t in tiles:
    C.load_rgba(t); paths.append(os.path.join(C.RGBA_CACHE, C.tile_name(t) + '.rgba'))
  out = {}
  for i in range(0, len(paths), 200):
    for line in subprocess.run([exe] + paths[i:i + 200], capture_output=True, text=True, check=True).stdout.splitlines():
      p, *v = line.split(); out[p] = list(map(int, v))
  bad = 0; nalpha = 0
  for t, p in zip(tiles, paths):
    rgba = C.load_rgba(t); f = F.features(rgba); nalpha += int((rgba[..., 3] < 255).any())
    py = [f[k] for k in F.FEATURES]
    if py != out[p]:
      bad += 1
      if bad <= 5: print('MISMATCH', t['file'], {k: (x, y) for k, x, y in zip(F.FEATURES, py, out[p]) if x != y})
  print(f'{len(tiles)} tiles ({nalpha} with alpha): {len(tiles) - bad} identical, {bad} mismatches')
  # today's rule vs the encoder's logged decision
  try:
    import logdb as L
    import sqlite3
    db = sqlite3.connect(f'file:{L.DB_PATH}?mode=ro', uri=True, timeout=60)
    rows = db.execute("SELECT t.file, MAX(e.s_photo) FROM encodes e JOIN tiles t USING(tile_id) WHERE t.origin='bench' AND e.settings='' "
                      "AND e.s_photo IS NOT NULL GROUP BY t.file").fetchall()
    logged = dict(rows)
    if logged:
      mis = [t['file'] for t in tiles if t['file'] in logged and F.today(F.features(C.load_rgba(t)))['photo'] != logged[t['file']]]
      print(f'today\'s photo rule from the counts vs the encoder (logged default encodes): {len([t for t in tiles if t["file"] in logged])} tiles, {len(mis)} differ', mis[:5])
      bad += len(mis)
  except Exception as e:  # noqa: BLE001
    print('(no log check:', e, ')')
  sys.exit(1 if bad else 0)


if __name__ == '__main__':
  main()
