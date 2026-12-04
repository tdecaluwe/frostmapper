#!/usr/bin/env python3
"""Build a self-contained copy of the browser benchmark (wasm + tiles bundled beside the page) for hosts that cannot
fetch from the tile servers, e.g. a sandboxed artifact page.

    python3 make_bundle.py OUTDIR

Tiles come from the local tile cache (.cache/avif-tiles, see ../fetch_tiles.py), one tiles-<provider>.json per
provider ({"z/x/y": [mime, base64]}). The page switches to bundled tiles when it sees <meta name="wasm-dir">.
"""
import base64, json, os, re, shutil, sys
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..'))
import common as C

out = sys.argv[1]
os.makedirs(os.path.join(out, 'wasm'), exist_ok=True)
page = open(os.path.join(HERE, 'index.html')).read()
page = re.sub(r'^<!doctype html>\s*<html[^>]*>\s*<meta charset="utf-8">\s*', '', page)   # the host adds the document skeleton
page = page.replace('</html>', '').replace('<title>', '<meta name="wasm-dir" content="wasm/">\n<title>', 1)
open(os.path.join(out, 'index.html'), 'w').write(page)
w = open(os.path.join(HERE, 'encode-worker.js')).read().replace("'../../src/fmavif.js'", "'./fmavif.js'")
open(os.path.join(out, 'encode-worker.js'), 'w').write(w)
for f in ('score-worker.js', 'metrics.js', 'tiles.json'): shutil.copy(os.path.join(HERE, f), out)
shutil.copy(os.path.join(HERE, '..', '..', 'src', 'fmavif.js'), out)
for f in ('fmavif.wasm', 'tiny.wasm', 'tiny-bal.wasm', 'tiny-fast.wasm'): shutil.copy(os.path.join(HERE, '..', '..', 'dist', f), os.path.join(out, 'wasm'))
for prov in C.PROVIDERS:
  b = {}
  for t in C.manifest(prov):
    data = open(os.path.join(C.CACHE, t['file']), 'rb').read()
    b[f"{t['z']}/{t['x']}/{t['y']}"] = ['image/jpeg' if t['file'].endswith(('.jpg', '.jpeg')) else 'image/png', base64.b64encode(data).decode()]
  json.dump(b, open(os.path.join(out, f'tiles-{prov}.json'), 'w'), separators=(',', ':'))
for root, _, files in os.walk(out):
  for f in sorted(files): print(f'{os.path.getsize(os.path.join(root, f)) / 1e6:7.2f} MB  {os.path.relpath(os.path.join(root, f), out)}')
