#!/usr/bin/env python3
"""4x nearest-neighbour crop sheets: original | avifenc reference | WASM (Chromium-decoded).

    python3 crop_sheets.py [--per-provider 6] [--tag presets]

Per tile: the most edge-dense 72x72 region (luminance gradient > 40). The
reference column is the documented avifenc line (aom 3.8.2, q75, screen tuning,
no IntraBC, SSIM tuning). Composited over white. -> results/crops-<provider>.png
"""
import argparse, os
import numpy as np
from PIL import Image, ImageDraw
import common as C
import metrics as M

ap = argparse.ArgumentParser()
ap.add_argument('--per-provider', type=int, default=6)
ap.add_argument('--tag', default='presets')
a = ap.parse_args()
Z, S = 4, 72

def white(rgba):
  return np.clip(M.over_white(rgba), 0, 255).astype(np.uint8)

for provider in C.PROVIDERS:
  tiles = C.subset(C.manifest(provider), limit=a.per_provider * 3)
  rows = []
  for t in tiles:
    p = os.path.join(C.RESULTS, 'browser-out', provider, a.tag, C.tile_name(t) + '.rgba')
    if not os.path.exists(p): continue  # kept original: nothing to compare
    orig = C.load_rgba(t)
    if orig[..., 3].max() == 0: continue
    ref_bytes, _ = C.avifenc_reference(os.path.join(C.CACHE, t['file']))
    ref = C.avifdec(ref_bytes)
    wasm = np.fromfile(p, np.uint8).reshape(256, 256, 4)
    y, x = M.crop_sheet_region(M.luma(M.over_white(orig)), S)
    cols = [white(im)[y:y + S, x:x + S] for im in (orig, ref, wasm)]
    cols = [np.kron(c, np.ones((Z, Z, 1), np.uint8)) for c in cols]
    row = np.concatenate([np.pad(c, ((0, 0), (0, 6), (0, 0)), constant_values=128) for c in cols], 1)
    rows.append((t, row))
    if len(rows) == a.per_provider: break
  if not rows: continue
  W = rows[0][1].shape[1]
  sheet = Image.new('RGB', (W, 20 + sum(r.shape[0] + 14 for _, r in rows)), 'white')
  d = ImageDraw.Draw(sheet)
  cw = W // 3
  for i, lab in enumerate(['original', 'avifenc ref (aom 3.8.2, q75)', 'wasm preset']):
    d.text((i * cw + 4, 4), lab, fill='black')
  y0 = 20
  for t, r in rows:
    d.text((4, y0), f"{t['file']}  orig {t['bytes']} B", fill='gray')
    sheet.paste(Image.fromarray(r), (0, y0 + 12)); y0 += r.shape[0] + 14
  out = os.path.join(C.RESULTS, f'crops-{provider}.png')
  sheet.save(out, optimize=True); print(out, sheet.size)
