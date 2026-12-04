#!/usr/bin/env python3
"""Extended tile sample: other map styles, aerial imagery, slope / hillshade layers, the BAS Antarctic basemap,
NGI Belgium, IGN SCAN 25 Touristique, Mapterhorn elevation and the app's own steepness rendering of it.

    python3 fetch_more.py [provider ...]      (appends to .cache/avif-tiles/manifest.json, like fetch_tiles.py)

Same politeness as fetch_tiles.py: one request at a time, a pause, a neutral User-Agent, cached tiles never re-fetched.
Tiles stay in the gitignored cache (the providers' property). Mapterhorn tiles are 512x512: each is split into its four
256x256 quadrants (= the tiles of the next zoom level), since the encoders here are 256x256 only. 'steep-app' renders
the app's steepness layer (src/map/terrain/slope.js, run in Node) from Mapterhorn elevation.
"""
import io, json, math, os, subprocess, sys, time, urllib.request, urllib.error
import numpy as np
from PIL import Image
from fetch_tiles import CACHE, UA, tile_xy

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..', '..'))
GEOPF = ('https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER={layer}&STYLE={style}&TILEMATRIXSET=PM'
         '&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT={fmt}')
SCAN = GEOPF.replace('data.geopf.fr/wmts?', 'data.geopf.fr/private/wmts?apikey=ign_scan_ws&')   # IGN's public key for the scan maps
CH = 'https://wmts.geo.admin.ch/1.0.0/{layer}/default/current/3857/{z}/{x}/{y}.{ext}'
KV = 'https://cache.kartverket.no/v1/wmts/1.0.0/{layer}/default/webmercator/{z}/{y}/{x}.png'
BAS = 'https://tiles.arcgis.com/tiles/tPxy1hrFDhJfZ0Mf/arcgis/rest/services/Antarctica_and_the_Southern_Ocean/MapServer/tile/{z}/{y}/{x}'
NVE = 'https://gis3.nve.no/arcgis/rest/services/wmts/Bratthet_2024/MapServer/tile/{z}/{y}/{x}'
MH = 'https://tiles.mapterhorn.com/{z}/{x}/{y}.webp'

FR = [('mountain', 45.92, 6.87), ('mountain', 42.80, 0.15), ('glacier', 45.88, 6.93), ('city', 45.19, 5.72), ('coast', 43.21, 5.45), ('forest', 48.00, 7.00)]
FR_STEEP = [('mountain', 45.92, 6.87), ('mountain', 42.80, 0.15), ('glacier', 45.88, 6.93), ('forest', 48.00, 7.00)]
NO = [('mountain', 61.636, 8.312), ('city', 59.913, 10.739), ('coast', 67.93, 13.09), ('glacier', 61.70, 7.00)]
NO_STEEP = [('mountain', 61.636, 8.312), ('mountain', 62.45, 7.75), ('coast', 69.60, 20.20), ('edge', 61.95, 4.40)]
CHA = [('mountain', 46.02, 7.75), ('glacier', 46.47, 8.06), ('city', 47.37, 8.54), ('forest', 47.20, 7.10)]
CH_STEEP = [('mountain', 46.02, 7.75), ('mountain', 46.58, 8.00), ('glacier', 46.47, 8.06), ('forest', 47.20, 7.10)]
BE = [('city', 50.85, 4.35), ('forest', 50.20, 5.60), ('coast', 51.20, 2.90), ('edge', 50.70, 6.20)]
AQ = [('mountain', -64.80, -62.90), ('coast', -77.70, 166.70), ('ice', -71.50, 10.00), ('edge', -78.50, -170.0)]
FR_HO = [('mountain', 44.92, 6.36), ('city', 47.218, -1.554), ('coast', 48.64, -2.03), ('forest', 44.25, -0.95)]   # aerial holdout areas (validation only)
CH_HO = [('mountain', 46.50, 9.85), ('city', 46.948, 7.447), ('lake', 46.46, 6.60), ('farm', 47.05, 7.95)]
ELEV = [('mountain', 45.92, 6.87), ('mountain', 61.636, 8.312), ('glacier', 46.47, 8.06), ('forest', 47.20, 7.10), ('flat', 52.30, 5.50)]

P = {   # provider: url template, areas, zooms, w x h tiles per area and zoom, pause
  'ign-scan25':  dict(url=SCAN, kw=dict(layer='GEOGRAPHICALGRIDSYSTEMS.MAPS.SCAN25TOUR', style='normal', fmt='image/jpeg'), areas=FR, zs=(15, 16), wh=(2, 2), pause=0.5),
  'ign-slopes':  dict(url=GEOPF, kw=dict(layer='GEOGRAPHICALGRIDSYSTEMS.SLOPES.MOUNTAIN', style='normal', fmt='image/png'), areas=FR_STEEP, zs=(14, 15), wh=(2, 2), pause=0.5),
  'ign-shade':   dict(url=GEOPF, kw=dict(layer='ELEVATION.ELEVATIONGRIDCOVERAGE.SHADOW', style='estompage_grayscale', fmt='image/png'), areas=FR_STEEP, zs=(14, 15), wh=(2, 2), pause=0.5),
  'ign-ortho':   dict(url=GEOPF, kw=dict(layer='ORTHOIMAGERY.ORTHOPHOTOS', style='normal', fmt='image/jpeg'), areas=FR_STEEP, zs=(15, 16), wh=(2, 2), pause=0.5),
  'kv-grey':     dict(url=KV, kw=dict(layer='topograatone'), areas=NO, zs=(15, 16), wh=(2, 2), pause=0.5),
  'kv-raster':   dict(url=KV, kw=dict(layer='toporaster'), areas=NO, zs=(15, 16), wh=(2, 2), pause=0.5),
  'nve-steep':   dict(url=NVE, kw={}, areas=NO_STEEP, zs=(14, 15), wh=(2, 2), pause=0.5),
  'ch-grey':     dict(url=CH, kw=dict(layer='ch.swisstopo.pixelkarte-grau', ext='jpeg'), areas=CHA, zs=(15, 16), wh=(2, 2), pause=0.2),
  'ch-winter':   dict(url=CH, kw=dict(layer='ch.swisstopo.pixelkarte-farbe-winter', ext='jpeg'), areas=CHA, zs=(15, 16), wh=(2, 2), pause=0.2),
  'ch-aerial':   dict(url=CH, kw=dict(layer='ch.swisstopo.swissimage', ext='jpeg'), areas=CHA, zs=(15, 16), wh=(2, 2), pause=0.2),
  'ign-ortho-ho': dict(url=GEOPF, kw=dict(layer='ORTHOIMAGERY.ORTHOPHOTOS', style='normal', fmt='image/jpeg'), areas=FR_HO, zs=(15, 16), wh=(2, 2), pause=0.5),
  'ch-aerial-ho': dict(url=CH, kw=dict(layer='ch.swisstopo.swissimage', ext='jpeg'), areas=CH_HO, zs=(15, 16), wh=(2, 2), pause=0.2),
  'ch-slope30':  dict(url=CH, kw=dict(layer='ch.swisstopo.hangneigung-ueber_30', ext='png'), areas=CH_STEEP, zs=(14, 15), wh=(2, 2), pause=0.2),
  'ch-relief':   dict(url=CH, kw=dict(layer='ch.swisstopo.swissalti3d-reliefschattierung', ext='png'), areas=CH_STEEP, zs=(14, 15), wh=(2, 2), pause=0.2),
  'ngi':         dict(url='https://cartoweb.wmts.ngi.be/1.0.0/topo/default/3857/{z}/{y}/{x}.png', kw={}, areas=BE, zs=(15, 16), wh=(2, 2), pause=0.5),
  'bas':         dict(url=BAS, kw={}, areas=AQ, zs=(9, 11), wh=(2, 2), pause=0.5, polar=True),
  'mapterhorn':  dict(url=MH, kw={}, areas=ELEV, zs=(12, 14), wh=(1, 1), pause=0.5, split=True),   # 512 px -> 4 tiles at z+1
  'steep-app':   dict(areas=ELEV[:4], zs=(13, 14), derived=True),                                  # rendered from 2x2 Mapterhorn tiles
}


def polar_xy(lat, lon, z):
  """EPSG:3031 (polar stereographic south, true scale at -71) tile column/row on the BAS cache grid."""
  a, e = 6378137.0, 0.0818191908426215
  def t(phi): return math.tan(math.pi / 4 - phi / 2) / ((1 - e * math.sin(phi)) / (1 + e * math.sin(phi))) ** (e / 2)
  pc, p = math.radians(71), math.radians(-lat)
  mc = math.cos(pc) / math.sqrt(1 - (e * math.sin(pc)) ** 2)
  rho = a * mc * t(p) / t(pc)
  x, y = rho * math.sin(math.radians(lon)), rho * math.cos(math.radians(lon))
  res = 239343.40193181095 / 2 ** z
  return int((x + 30635955.4472718) / (256 * res)), int((30635955.4472718 - y) / (256 * res))


def get(url, pause):
  req = urllib.request.Request(url, headers={'User-Agent': UA})
  try:
    with urllib.request.urlopen(req, timeout=30) as r: data, ct = r.read(), r.headers.get('Content-Type', '')
  except urllib.error.HTTPError as e:
    print('HTTP', e.code, url[:120], file=sys.stderr); time.sleep(pause * 4); return None, None
  time.sleep(pause); return data, ct


def entry(prov, terrain, z, x, y, path, nbytes):
  return dict(provider=prov, terrain=terrain, z=z, x=x, y=y, file=os.path.relpath(path, CACHE), bytes=nbytes)


def fetch(prov):
  c = P[prov]; out = []
  if c.get('derived'): return steep_app()
  for terrain, lat, lon in c['areas']:
    for z in c['zs']:
      cx, cy = polar_xy(lat, lon, z) if c.get('polar') else tile_xy(lat, lon, z)
      w, h = c['wh']
      for dy in range(h):
        for dx in range(w):
          x, y = cx + dx - w // 2, cy + dy - h // 2
          d = os.path.join(CACHE, prov, terrain); os.makedirs(d, exist_ok=True)
          if c.get('split'):
            src = mapterhorn(z, x, y)
            if src is None: continue
            for q in range(4):
              qx, qy = 2 * x + (q & 1), 2 * y + (q >> 1)
              p = os.path.join(d, f'{z + 1}_{qx}_{qy}.png')
              if not os.path.exists(p): Image.fromarray(src[(q >> 1) * 256:(q >> 1) * 256 + 256, (q & 1) * 256:(q & 1) * 256 + 256]).save(p)
              # original bytes: a quarter of the lossless WebP it came from (the format it is stored in)
              out.append(entry(prov, terrain, z + 1, qx, qy, p, os.path.getsize(mh_path(z, x, y)) // 4))
            continue
          hit = [f for f in (os.path.join(d, f'{z}_{x}_{y}.{e}') for e in ('png', 'jpeg', 'jpg')) if os.path.exists(f)]
          if not hit:
            data, ct = get(c['url'].format(z=z, x=x, y=y, **c['kw']), c['pause'])
            kind = 'png' if data and data[:4] == b'\x89PNG' else 'jpeg' if data and data[:2] == b'\xff\xd8' else None   # some servers say octet-stream
            if not kind: continue
            hit = [os.path.join(d, f'{z}_{x}_{y}.{kind}')]
            open(hit[0], 'wb').write(data)
          im = Image.open(hit[0])
          if im.size != (256, 256): print(prov, hit[0], 'size', im.size, file=sys.stderr); continue
          out.append(entry(prov, terrain, z, x, y, hit[0], os.path.getsize(hit[0])))
  return out


def mh_path(z, x, y): return os.path.join(CACHE, 'mapterhorn-src', f'{z}_{x}_{y}.webp')


def mapterhorn(z, x, y):
  p = mh_path(z, x, y)
  if not os.path.exists(p):
    os.makedirs(os.path.dirname(p), exist_ok=True)
    data, ct = get(MH.format(z=z, x=x, y=y), P['mapterhorn']['pause'])
    if not data: return None
    open(p, 'wb').write(data)
  return np.asarray(Image.open(p).convert('RGB'))


def steep_app():
  """The app's steepness tiles (src/map/terrain/slope.js) at z+1 from a 2x2 block of 512 px Mapterhorn tiles at z:
  the 1024x1024 elevation block holds the interior 2x2 256-tiles with all four neighbours."""
  out = []; c = P['steep-app']
  for terrain, lat, lon in c['areas']:
    for z in c['zs']:
      cx, cy = tile_xy(lat, lon, z)
      blk = np.zeros((1024, 1024, 3), np.uint8); ok = True
      for dy in range(2):
        for dx in range(2):
          m = mapterhorn(z, cx + dx - 1, cy + dy - 1)
          if m is None: ok = False; break
          blk[dy * 512:dy * 512 + 512, dx * 512:dx * 512 + 512] = m
      if not ok: continue
      e = blk.astype(np.float64); elev = (e[..., 0] * 256 + e[..., 1] + e[..., 2] / 256 - 32768).astype(np.float32)
      tx0, ty0 = 2 * (cx - 1), 2 * (cy - 1)                      # 256-tile coords (z+1) of the block's top-left
      d = os.path.join(CACHE, 'steep-app', terrain); os.makedirs(d, exist_ok=True)
      for j in (1, 2):
        for i in (1, 2):
          p = os.path.join(d, f'{z + 1}_{tx0 + i}_{ty0 + j}.png')
          if not os.path.exists(p):
            tiles = [elev[(j + dj) * 256:(j + dj) * 256 + 256, (i + di) * 256:(i + di) * 256 + 256] for di, dj in ((0, 0), (-1, 0), (1, 0), (0, -1), (0, 1))]
            rgba = render_slope(tiles, z + 1, ty0 + j)
            Image.fromarray(rgba, 'RGBA').save(p)
          out.append(entry('steep-app', terrain, z + 1, tx0 + i, ty0 + j, p, os.path.getsize(p)))
  return out


def render_slope(tiles, z, ty):
  """center, west, east, north, south float32 elevations -> RGBA via the app's shadeSlope (Node)."""
  js = ("import {shadeSlope} from '%s';import fs from 'fs';const b=fs.readFileSync(0);"
        "const f=new Float32Array(b.buffer,b.byteOffset,5*65536);const t=[0,1,2,3,4].map(i=>f.subarray(i*65536,(i+1)*65536));"
        "process.stdout.write(Buffer.from(shadeSlope(...t,%d,%d).buffer))" % (os.path.join(ROOT, 'src', 'map', 'terrain', 'slope.js'), z, ty))
  r = subprocess.run(['node', '--input-type=module', '-e', js], input=np.concatenate([t.ravel() for t in tiles]).astype(np.float32).tobytes(),
                     capture_output=True, check=True)
  return np.frombuffer(r.stdout, np.uint8).reshape(256, 256, 4)


if __name__ == '__main__':
  provs = sys.argv[1:] or list(P)
  mp = os.path.join(CACHE, 'manifest.json')
  man = [m for m in json.load(open(mp)) if m['provider'] not in provs]
  for p in provs:
    got = fetch(p); man += got
    print(p, len(got), 'tiles', sum(e['bytes'] for e in got) // max(1, len(got)), 'B avg', flush=True)
  json.dump(man, open(mp, 'w'), indent=0)
