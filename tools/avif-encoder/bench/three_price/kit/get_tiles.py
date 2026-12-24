"""Downloads the 364 benchmark tiles of tiles.lst as raw RGBA into DIR and writes DIR/{all,quick,ir28}.txt (`id path` lines, as bq.py takes them).
usage: get_tiles.py DIR
The tiles stay their providers' property: keep DIR outside the repository. One request at a time per host, cached, never fetched twice."""
import collections, hashlib, io, os, re, sys, threading, time, urllib.request
import numpy as np
from PIL import Image
K = os.path.dirname(os.path.abspath(__file__)); D = os.path.abspath(sys.argv[1]); UA = 'tile-codec-benchmark/0.1 (offline tile storage research)'
IGN = 'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=%s&STYLE=normal&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/%s'
CH = 'https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.%s/default/current/3857/{z}/{x}/{y}.%s'; KV = 'https://cache.kartverket.no/v1/wmts/1.0.0/%s/default/webmercator/{z}/{y}/{x}.png'
URL = {'kartverket': (KV % 'topo', .3), 'kv-grey': (KV % 'topograatone', .3), 'otm': ('https://tile.opentopomap.org/{z}/{x}/{y}.png', 1.5),
  'swisstopo': (CH % ('pixelkarte-farbe', 'jpeg'), .25), 'ch-winter': (CH % ('pixelkarte-farbe-winter', 'jpeg'), .25), 'ch-relief': (CH % ('swissalti3d-reliefschattierung', 'png'), .25),
  'ign': (IGN % ('GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2', 'png'), .3), 'ign-ortho': (IGN % ('ORTHOIMAGERY.ORTHOPHOTOS', 'jpeg'), .3), 'ign-slopes': (IGN % ('GEOGRAPHICALGRIDSYSTEMS.SLOPES.MOUNTAIN', 'png'), .3),
  'ngi': ('https://cartoweb.wmts.ngi.be/1.0.0/topo/default/3857/{z}/{y}/{x}.png', .4), 'bas': ('https://tiles.arcgis.com/tiles/tPxy1hrFDhJfZ0Mf/arcgis/rest/services/Antarctica_and_the_Southern_Ocean/MapServer/tile/{z}/{y}/{x}', .4),
  'nve-steep': ('https://gis3.nve.no/arcgis/rest/services/wmts/Bratthet_2024/MapServer/tile/{z}/{y}/{x}', .4), 'mapterhorn': ('https://tiles.mapterhorn.com/{z}/{x}/{y}.webp', .3), 'kodak': ('https://r0k.us/graphics/kodak/kodak/{n}.png', .5)}
def source(i):
  l, r = i.split('__'); u, pause = URL[l]
  if l == 'kodak': n, y, x = r.split('_'); return u.format(n=n), pause, (int(x), int(y))
  z, x, y = map(int, re.findall(r'\d+', r)); return u.format(z=z, x=x, y=y), pause, (0, 0)
bad = []
def host(jobs):
  for i, sha in jobs:
    p = f'{D}/{i}.rgba'
    if os.path.exists(p): continue
    u, pause, (x, y) = source(i)
    for n in range(4):
      try: a = np.asarray(Image.open(io.BytesIO(urllib.request.urlopen(urllib.request.Request(u, headers={'User-Agent': UA}), timeout=40).read())).convert('RGBA')); break
      except Exception as e: err = e; a = None; time.sleep(3 * (n + 1))
    time.sleep(pause)
    if a is None: bad.append(f'{i}: missing ({err})'); continue
    b = a[y:y + 256, x:x + 256].tobytes()
    if hashlib.sha256(b).hexdigest()[:16] != sha: bad.append(f'{i}: differs from the tile the published results used')
    open(p + '.part', 'wb').write(b); os.replace(p + '.part', p)
os.makedirs(D, exist_ok=True); by = collections.defaultdict(list)
for l in open(K + '/tiles.lst'): i, sha = l.split(); by[source(i)[0].split('/')[2]].append((i, sha))
T = [threading.Thread(target=host, args=(v,)) for v in by.values()]; [t.start() for t in T]; [t.join() for t in T]
for n in ('tiles', 'quick', 'ir28'):
  ids = [l.split()[0] for l in open(f'{K}/{n}.lst')]; ids = [i for i in ids if os.path.exists(f'{D}/{i}.rgba')]
  open(f"{D}/{'all' if n == 'tiles' else n}.txt", 'w').writelines(f'{i} {D}/{i}.rgba\n' for i in ids); print(n, len(ids))
print('\n'.join(bad) or 'all tiles identical to the published set')
