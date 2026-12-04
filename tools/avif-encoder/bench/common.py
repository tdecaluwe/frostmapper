"""Shared helpers for the AVIF benchmark scripts."""
import json, os, subprocess, sys, tempfile
import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..', '..'))
def _cache_root():
  """The .cache directory holding avif-tiles: $AVIF_CACHE_DIR, else the repo's own, else (in a worktree under
  .claude/worktrees) the nearest parent checkout that has one."""
  if os.environ.get('AVIF_CACHE_DIR'): return os.environ['AVIF_CACHE_DIR']
  d = ROOT
  while True:
    if os.path.exists(os.path.join(d, '.cache', 'avif-tiles', 'manifest.json')): return os.path.join(d, '.cache')
    up = os.path.dirname(d)
    if up == d: return os.path.join(ROOT, '.cache')
    d = up
CACHE_ROOT = _cache_root()
CACHE = os.path.join(CACHE_ROOT, 'avif-tiles')
RGBA_CACHE = os.path.join(CACHE_ROOT, 'avif-tiles-rgba')
RESULTS = os.path.join(HERE, '..', 'results')
# Native build of the same libaom + fmavif.c that goes into the wasm module.
NATIVE_CLI = os.environ.get('FMAVIF_CLI', '/opt/build/sys/fmavif-cli-native')
PROVIDERS = ['kartverket', 'otm', 'swisstopo', 'ign']   # the app's base maps (presets, parity)
# Extended sample (fetch_more.py). Decisions are made on cartography; aerial imagery is reported as a tie-breaker only;
# elevation data tiles (Mapterhorn, Terrarium-encoded) need lossless storage and are not benchmarked as images.
CARTO_MORE = ['ign-scan25', 'kv-grey', 'kv-raster', 'ch-grey', 'ch-winter', 'ngi', 'bas',
              'ign-slopes', 'nve-steep', 'ch-slope30', 'steep-app', 'ign-shade', 'ch-relief']
AERIAL = ['ign-ortho', 'ch-aerial']
DATA = ['mapterhorn']
def kind(provider): return 'aerial' if provider in AERIAL else 'data' if provider in DATA else 'carto'

sys.path.insert(0, HERE)


def manifest(provider=None):
  m = json.load(open(os.path.join(CACHE, 'manifest.json')))
  return [t for t in m if provider in (None, t['provider'])]


def tile_name(t):
  return t['file'].replace('/', '_')


def load_rgba(t):
  """Decoded original as (256,256,4) uint8 (cached as raw .rgba next to the tiles)."""
  p = os.path.join(RGBA_CACHE, tile_name(t) + '.rgba')
  if os.path.exists(p):
    return np.fromfile(p, np.uint8).reshape(256, 256, 4)
  os.makedirs(RGBA_CACHE, exist_ok=True)
  a = np.asarray(Image.open(os.path.join(CACHE, t['file'])).convert('RGBA'))
  a.tofile(p)
  return a


def subset(tiles, per_terrain=None, limit=None):
  """Deterministic, terrain-stratified subset."""
  if per_terrain is None and limit is None:
    return tiles
  by = {}
  for t in tiles:
    by.setdefault(t['terrain'], []).append(t)
  out = []
  k = per_terrain or max(1, limit // max(1, len(by)))
  for terr in sorted(by):
    lst = sorted(by[terr], key=lambda t: t['file'])
    step = max(1, len(lst) // k)
    out += lst[::step][:k]
  return out[:limit] if limit else out


def native_encode(rgba, opts, tmp=None):
  """Encode with the native fmavif CLI. Returns (avif_bytes, ms)."""
  with tempfile.TemporaryDirectory(dir=tmp) as d:
    i, o = os.path.join(d, 'in.rgba'), os.path.join(d, 'out.avif')
    rgba.tofile(i)
    args = [NATIVE_CLI] + [f'ctl={a}:{b}' for a, b in opts.get('ctl', [])] + \
           [f'{k}={v}' for k, v in opts.items() if k != 'ctl'] + [i, '256x256', o]
    out = subprocess.run(args, capture_output=True, text=True, check=True).stdout.split()
    return open(o, 'rb').read(), float(out[2])


def avifdec(avif_bytes):
  """Decode with libavif's avifdec (independent reference decoder) -> (256,256,4)."""
  with tempfile.TemporaryDirectory() as d:
    i, o = os.path.join(d, 'a.avif'), os.path.join(d, 'a.png')
    open(i, 'wb').write(avif_bytes)
    subprocess.run(['avifdec', i, o], capture_output=True, check=True)
    return np.asarray(Image.open(o).convert('RGBA'))


def avifenc_reference(png_path, extra=(), q=75, speed=7):
  """The documented native reference: avifenc 1.0.4 / aom 3.8.2."""
  import time
  with tempfile.TemporaryDirectory() as d:
    o = os.path.join(d, 'r.avif')
    cmd = ['avifenc', '-j', '1', '-y', '444', '-c', 'aom', '-s', str(speed), '-q', str(q),
           '-a', 'tune-content=screen', '-a', 'enable-intrabc=0', *extra, png_path, o]
    t = time.perf_counter()
    subprocess.run(cmd, capture_output=True, check=True)
    ms = (time.perf_counter() - t) * 1e3
    return open(o, 'rb').read(), ms
