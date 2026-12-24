#!/usr/bin/env python3
"""Build a self-contained copy of the browser benchmark (wasm + tiles bundled beside the page) for hosts that cannot
fetch from the tile servers, e.g. a sandboxed artifact page.

    python3 make_bundle.py OUTDIR

Tiles come from the local tile cache (.cache/avif-tiles, see ../fetch_tiles.py and ../fetch_more.py), one tiles-<provider>.json per
provider ({"z/x/y": [mime, base64]}). The page switches to bundled tiles when it sees <meta name="wasm-dir">.
"""
import base64, itertools, json, os, re, shutil, sys
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..'))
import common as C

out = sys.argv[1]
os.makedirs(os.path.join(out, 'wasm'), exist_ok=True)
page = open(os.path.join(HERE, 'index.html')).read()
page = re.sub(r'^<!doctype html>\s*<html[^>]*>\s*<meta charset="utf-8">\s*', '', page)   # the host adds the document skeleton
page = page.replace('</html>', '').replace('<title>', '<meta name="wasm-dir" content="wasm/">\n<title>', 1)
open(os.path.join(out, 'index.html'), 'w').write(page)
w = open(os.path.join(HERE, 'encode-worker.js')).read().replace("'../../src/fmavif.js'", "'./fmavif.js'").replace("'../quality_scale.mjs'", "'./quality_scale.mjs'")
open(os.path.join(out, 'encode-worker.js'), 'w').write(w)
def tile_list():
  per = []
  for prov in C.PROVIDERS + C.CARTO_MORE + C.AERIAL:
    m = sorted(C.manifest(prov), key=lambda t: (t['terrain'], t['z'], t['x'], t['y']))
    by = {}
    for t in m: by.setdefault(t['terrain'], []).append(t)
    seq = [t for grp in itertools.zip_longest(*by.values()) for t in grp if t]      # terrains interleaved
    per.append([[t['provider'], t['terrain'], t['z'], t['x'], t['y'], t['bytes']] for t in seq])
  n = max(map(len, per)); out = []
  for i in range(n):                                                                    # layers interleaved, by fraction done
    for L in per:
      k = int(i * len(L) / n)
      if int((i - 1) * len(L) / n) != k or i == 0: out.append(L[k]) if k < len(L) else None
  return out
json.dump(tile_list(), open(os.path.join(HERE, 'tiles.json'), 'w'), separators=(',', ':'))
for f in ('score-worker.js', 'metrics.js', 'tiles.json', '../quality_scale.mjs', '../quality_scale.inc'): shutil.copy(os.path.join(HERE, f), out)
shutil.copy(os.path.join(HERE, '..', '..', 'src', 'fmavif.js'), out)
shutil.copy(os.path.join(HERE, '..', '..', 'dist', 'tiny-wide.wasm'), os.path.join(out, 'wasm'))
# libaom is the reference only: the unstripped build (LIBAOM_WASM, default the build.sh output) runs every quality
full = os.environ.get('LIBAOM_WASM', '/opt/build/fmavif-full.wasm')
shutil.copy(full if os.path.exists(full) else os.path.join(HERE, '..', '..', 'dist', 'fmavif.wasm'), os.path.join(out, 'wasm', 'fmavif.wasm'))
# optional faster presets (speed-matched comparison): full libaom builds with the default speed set to 8 / 9, if present
for sp in (8, 9):
  f = os.environ.get(f'LIBAOM_WASM_S{sp}', f'/opt/build/fmavif-full-s{sp}.wasm')
  if os.path.exists(f): shutil.copy(f, os.path.join(out, 'wasm', f'fmavif-s{sp}.wasm'))
for prov in C.PROVIDERS + C.CARTO_MORE + C.AERIAL:
  b = {}
  for t in C.manifest(prov):
    data = open(os.path.join(C.CACHE, t['file']), 'rb').read()
    b[f"{t['z']}/{t['x']}/{t['y']}"] = ['image/jpeg' if t['file'].endswith(('.jpg', '.jpeg')) else 'image/png', base64.b64encode(data).decode()]
  json.dump(b, open(os.path.join(out, f'tiles-{prov}.json'), 'w'), separators=(',', ':'))
for root, _, files in os.walk(out):
  for f in sorted(files): print(f'{os.path.getsize(os.path.join(root, f)) / 1e6:7.2f} MB  {os.path.relpath(os.path.join(root, f), out)}')
