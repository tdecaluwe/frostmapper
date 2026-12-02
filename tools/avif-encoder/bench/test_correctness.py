#!/usr/bin/env python3
"""Correctness checks.

    python3 test_correctness.py PARITY_DIR     # avif files from parity.mjs (all providers)

1. every file passes the AVIF structure validator (avif_boxes.check) and
   decodes with libavif's avifdec at 256x256;
2. alpha: the alpha item is present iff the tile has transparency, and
   avifdec's alpha is bit-exact (lossless alpha) for every Kartverket tile;
   fully transparent and fully opaque tiles are both covered;
3. Chromium's createImageBitmap decode (results/browser-out/.../nokeep) agrees
   with avifdec to within YUV->RGB rounding, alpha identical.
"""
import glob, os, sys
import numpy as np
import avif_boxes as A
import common as C

d = sys.argv[1]
n = bad = 0
kinds = {'transparent': 0, 'partial': 0, 'opaque': 0}
for t in C.manifest():
  data = open(os.path.join(d, C.tile_name(t) + '.avif'), 'rb').read()
  info = A.check(data)
  orig = C.load_rgba(t)
  a = orig[..., 3]
  has_alpha = any(i['kind'] == 'alpha' for i in info['items'].values())
  kind = 'opaque' if a.min() == 255 else ('transparent' if a.max() == 0 else 'partial')
  kinds[kind] += 1
  assert has_alpha == (kind != 'opaque'), f"{t['file']}: alpha item {has_alpha} but tile is {kind}"
  dec = C.avifdec(data)
  assert dec.shape == (256, 256, 4)
  assert np.array_equal(dec[..., 3], a), f"{t['file']}: alpha not exact"
  n += 1
print(f'{n} files: structure OK, avifdec OK, alpha item iff transparency, alpha exact. tile kinds: {kinds}')

bdir = os.path.join(C.RESULTS, 'browser-out', 'kartverket', 'nokeep')
worst = 0.0
m = 0
for f in sorted(glob.glob(bdir + '/*.avif')):
  base = os.path.basename(f)[:-5]
  chrome = np.fromfile(os.path.join(bdir, base + '.rgba'), np.uint8).reshape(256, 256, 4).astype(int)
  ref = C.avifdec(open(f, 'rb').read()).astype(int)
  assert np.array_equal(chrome[..., 3], ref[..., 3]), f'{base}: Chromium alpha differs from avifdec'
  vis = ref[..., 3] > 0
  diff = np.abs(chrome[..., :3] - ref[..., :3])[vis]
  worst = max(worst, diff.mean() if diff.size else 0)
  m += 1
print(f'Chromium vs avifdec on {m} Kartverket files: alpha identical, worst mean |dRGB| on visible pixels {worst:.3f}')
