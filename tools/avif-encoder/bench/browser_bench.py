#!/usr/bin/env python3
"""Run the WASM encoder in headless Chromium (Playwright) and score the result.

    python3 browser_bench.py --provider kartverket --preset kartverket [--wasm dist/fmavif.wasm]

Serves the repo root on localhost, encodes every tile of the provider in the
real Web Worker, decodes with createImageBitmap, and computes the same metrics
as the native sweep on the browser-decoded pixels. Timings are per tile in the
worker (single thread). Results -> results/browser-<provider>-<tag>.json
"""
import argparse, functools, http.server, json, os, threading, time
import numpy as np
from playwright.sync_api import sync_playwright
import common as C
import metrics as M

OUT = os.path.join(C.RESULTS, 'browser-out')


class Handler(http.server.SimpleHTTPRequestHandler):
  extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map,
                    '.wasm': 'application/wasm', '.js': 'text/javascript', '.mjs': 'text/javascript'}

  def do_PUT(self):
    rel = self.path[len('/put/'):]
    p = os.path.join(OUT, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    n = int(self.headers['Content-Length'])
    open(p, 'wb').write(self.rfile.read(n))
    self.send_response(204); self.end_headers()

  def log_message(self, *a): pass


def serve():
  h = functools.partial(Handler, directory=C.ROOT)
  srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), h)
  threading.Thread(target=srv.serve_forever, daemon=True).start()
  return srv


def main():
  ap = argparse.ArgumentParser()
  ap.add_argument('--provider', required=True)
  ap.add_argument('--preset', default=None)
  ap.add_argument('--options', default='{}', help='JSON overrides passed to encodeTile')
  ap.add_argument('--wasm', default='/tools/avif-encoder/dist/fmavif.wasm')
  ap.add_argument('--tag', default='run')
  ap.add_argument('--limit', type=int, default=None)
  ap.add_argument('--per-terrain', type=int, default=None)
  ap.add_argument('--keep-ratio', type=int, default=0)
  a = ap.parse_args()
  tiles = C.subset(C.manifest(a.provider), per_terrain=a.per_terrain, limit=a.limit)
  opts = json.loads(a.options)
  if a.keep_ratio: opts['keepRatio'] = a.keep_ratio
  tasks = [dict(key=f'{a.provider}/{a.tag}/{C.tile_name(t)}', name=C.tile_name(t), preset=a.preset or a.provider,
                options=opts, originalBytes=t['bytes']) for t in tiles]
  for t in tiles: C.load_rgba(t)
  srv = serve()
  with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/opt/pw-browsers/chromium')
    pg = b.new_page()
    pg.on('console', lambda m: print('[page]', m.text) if m.type in ('error', 'warning') else None)
    pg.on('pageerror', lambda e: print('[pageerror]', e))
    pg.goto(f'http://127.0.0.1:{srv.server_port}/tools/avif-encoder/bench/page.html?wasm={a.wasm}')
    pg.wait_for_function('window.ready === true')
    res = pg.evaluate('tasks => window.run(tasks)', tasks)
    ua = pg.evaluate('navigator.userAgent')
    b.close()
  rows = []
  for t, r in zip(tiles, res['results']):
    if 'error' in r: raise SystemExit(f"{t['file']}: {r['error']}")
    row = dict(tile=t['file'], terrain=t['terrain'], orig=t['bytes'], **r)
    if not r['kept']:
      if 'decodeError' in r: raise SystemExit(f"{t['file']}: browser failed to decode: {r['decodeError']}")
      dec = np.fromfile(os.path.join(OUT, r['key'] + '.rgba'), np.uint8).reshape(256, 256, 4)
      row.update(M.evaluate(C.load_rgba(t), dec))
    rows.append(row)
  summary = summarize(rows)
  summary.update(initMs=res['initMs'], ua=ua, provider=a.provider, tag=a.tag)
  os.makedirs(C.RESULTS, exist_ok=True)
  json.dump(dict(summary=summary, rows=rows), open(os.path.join(C.RESULTS, f'browser-{a.provider}-{a.tag}.json'), 'w'), indent=1)
  print(json.dumps(summary, indent=1))


def summarize(rows):
  enc = [r for r in rows if not r['kept']]
  ms = np.array([r['ms'] for r in rows])
  s = dict(tiles=len(rows), kept=len(rows) - len(enc),
           pct=100 * sum(r['bytes'] if not r['kept'] else r['orig'] for r in rows) / sum(r['orig'] for r in rows),
           pct_avif_only=100 * sum(r['bytes'] for r in enc) / max(1, sum(r['orig'] for r in enc)),
           ms_median=float(np.median(ms)), ms_p90=float(np.percentile(ms, 90)), ms_max=float(ms.max()),
           decode_ms_median=float(np.median([r['decodeMs'] for r in enc])) if enc else None)
  for k in ('psnr', 'ssim', 'de_mean', 'de_p99', 'line_de', 'edge_ret', 'ringing', 'stray'):
    s[k] = float(np.mean([r[k] for r in enc])) if enc else None
  s['worst_psnr'] = float(min(r['psnr'] for r in enc)) if enc else None
  return s


if __name__ == '__main__':
  main()
