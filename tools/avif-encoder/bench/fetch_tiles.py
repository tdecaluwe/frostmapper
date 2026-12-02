#!/usr/bin/env python3
"""Fetch and cache a small, stratified tile sample (provider x terrain).

Tiles go to .cache/avif-tiles/<provider>/<terrain>/<z>_<x>_<y>.<ext> (gitignored:
the tiles stay the providers' property; only the manifest is committed).
Polite: one request at a time, a pause between requests, a neutral User-Agent,
already-cached tiles are never re-fetched.
"""
import json, math, os, sys, time, urllib.request, urllib.error

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..', '..'))
CACHE = os.path.join(ROOT, '.cache', 'avif-tiles')
UA = 'tile-codec-benchmark/0.1 (offline tile storage research)'

PROVIDERS = {
  'kartverket': dict(pause=0.5, ext='png',
    url='https://cache.kartverket.no/v1/wmts/1.0.0/topo/default/webmercator/{z}/{y}/{x}.png'),
  'otm': dict(pause=1.5, ext='png', url='https://tile.opentopomap.org/{z}/{x}/{y}.png'),
  'swisstopo': dict(pause=0.2, ext='jpeg',
    url='https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.pixelkarte-farbe/default/current/3857/{z}/{x}/{y}.jpeg'),
  'ign': dict(pause=0.5, ext='png',
    url='https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2'
        '&STYLE=normal&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/png'),
}

# (terrain, lat, lon) per provider. 'edge' = coverage border / sea / empty (alpha, uniform tiles).
AREAS = {
  'kartverket': [
    ('mountain', 61.636, 8.312), ('mountain', 62.45, 7.75),
    ('city', 59.913, 10.739), ('city', 60.392, 5.324),
    ('coast', 67.93, 13.09), ('coast', 62.47, 6.15),
    ('forest', 60.95, 11.75), ('forest', 61.30, 12.20),
    ('glacier', 61.70, 7.00), ('glacier', 60.03, 6.33),
    ('edge', 63.32, 12.17), ('edge', 61.95, 4.40), ('edge', 59.10, 11.45)],
  'otm': [
    ('mountain', 45.92, 6.87), ('mountain', 61.636, 8.312),
    ('city', 59.913, 10.739), ('city', 47.37, 8.54),
    ('coast', 67.93, 13.09), ('coast', 43.21, 5.45),
    ('forest', 48.00, 8.20), ('forest', 60.95, 11.75),
    ('glacier', 46.47, 8.06), ('glacier', 61.70, 7.00),
    ('edge', 61.95, 4.40)],
  'swisstopo': [
    ('mountain', 46.02, 7.75), ('mountain', 46.58, 8.00),
    ('city', 47.37, 8.54), ('city', 46.95, 7.45),
    ('coast', 46.51, 6.63), ('coast', 47.60, 9.40),
    ('forest', 47.20, 7.10), ('forest', 46.95, 7.80),
    ('glacier', 46.47, 8.06), ('glacier', 46.60, 8.38),
    ('edge', 47.56, 7.59), ('edge', 46.30, 6.40)],
  'ign': [
    ('mountain', 45.92, 6.87), ('mountain', 42.80, 0.15),
    ('city', 48.857, 2.35), ('city', 45.76, 4.83),
    ('coast', 48.82, -3.45), ('coast', 43.21, 5.45),
    ('forest', 48.41, 2.67), ('forest', 44.20, -0.90),
    ('glacier', 45.88, 6.93), ('glacier', 45.33, 6.82),
    ('edge', 46.20, 6.15), ('edge', 47.50, -4.60), ('edge', 49.50, 7.20)],
}

def tile_xy(lat, lon, z):
  n = 2 ** z
  x = int((lon + 180) / 360 * n)
  y = int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)
  return x, y

def plan(provider):
  # OpenTopoMap forbids mass downloads: 2x2 per zoom per area, others 3x2.
  w, h = (2, 2) if provider == 'otm' else (3, 2)
  out = []
  for terrain, lat, lon in AREAS[provider]:
    for z in (15, 16):
      cx, cy = tile_xy(lat, lon, z)
      for dy in range(h):
        for dx in range(w):
          out.append((terrain, z, cx + dx - w // 2, cy + dy - h // 2))
  return out

def fetch(provider, only=None):
  cfg = PROVIDERS[provider]
  entries = []
  for terrain, z, x, y in plan(provider):
    path = os.path.join(CACHE, provider, terrain, f'{z}_{x}_{y}.{cfg["ext"]}')
    rel = os.path.relpath(path, CACHE)
    if not os.path.exists(path):
      os.makedirs(os.path.dirname(path), exist_ok=True)
      url = cfg['url'].format(z=z, x=x, y=y)
      req = urllib.request.Request(url, headers={'User-Agent': UA})
      try:
        with urllib.request.urlopen(req, timeout=30) as r:
          data = r.read()
      except urllib.error.HTTPError as e:
        print(provider, rel, 'HTTP', e.code, file=sys.stderr)
        time.sleep(cfg['pause'] * 4)
        continue
      with open(path, 'wb') as f:
        f.write(data)
      time.sleep(cfg['pause'])
    entries.append(dict(provider=provider, terrain=terrain, z=z, x=x, y=y, file=rel,
                        bytes=os.path.getsize(path)))
  return entries

if __name__ == '__main__':
  providers = sys.argv[1:] or list(PROVIDERS)
  manifest_path = os.path.join(CACHE, 'manifest.json')
  manifest = json.load(open(manifest_path)) if os.path.exists(manifest_path) else []
  manifest = [m for m in manifest if m['provider'] not in providers]
  for p in providers:
    got = fetch(p)
    manifest += got
    print(p, len(got), 'tiles', sum(e['bytes'] for e in got) // max(1, len(got)), 'B avg')
  json.dump(manifest, open(manifest_path, 'w'), indent=0)
