#!/usr/bin/env python3
"""Per-tile features for the learned photo-mode heuristics (HEURISTICS.md).

Every feature is an integer count over the planes the encoder actually codes: the 256x256 4:4:4 BT.601 planes of
tiny_encode_rgba after tavif's transparent-pixel fill (fill_transparent), plus the alpha plane. Integers make the Python
and C versions (heur_features_ref.c, the code an encoder change would use) agree bit for bit, and the learned thresholds
are integer comparisons the encoder can make directly. All but the block statistics come from one pass over the pixels
(the colour hash pass tiny_encode already makes); the 16x16 block statistics are a second cheap pass (min / max per block).

  ncol      distinct colours as tiny_encode counts them (hash of Y, Cb, Cr into 2^17 bits; today's rule: > 11000)
  nluma     distinct Y values
  st0 st1 st4 st16 st48   horizontal + vertical luma neighbour steps |dY| = 0, 1..3, 4..15, 16..47, >= 48
            (of 2*256*255 = 130560; st0 = the aerial rule's flat runs, st1 = the greyscale rule's soft steps, st48 = hard steps)
  cdev      sum over pixels of |Cb-128| + |Cr-128| (tiny_encode's chroma deviation, x 65536)
  ngrey     pixels with Cb = Cr = 128
  edge      pixels with |dY right| + |dY down| >= 48
  transp    pixels with alpha 0;  partial: 0 < alpha < 255
  top1 top8 pixels in the largest / 8 largest colour-hash buckets (dominant-colour coverage)
  ytop1     pixels in the largest luma-histogram bin
  bflat     16x16 blocks of one colour;  bsmooth: luma range 1..4;  bhard: luma range >= 96   (of 256 blocks)
Derived (today's rule, reproduced exactly): gphoto, aphoto, photo.
"""
import os, sys
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

W = H = 256
NSTEP = 2 * W * (H - 1)
FEATURES = ['ncol', 'nluma', 'st0', 'st1', 'st4', 'st16', 'st48', 'cdev', 'ngrey', 'edge', 'transp', 'partial',
            'top1', 'top8', 'ytop1', 'bflat', 'bsmooth', 'bhard']
DERIVED = ['gphoto', 'aphoto', 'photo']
# scale of each feature (for shares in reports and for readable thresholds)
SCALE = dict(ncol=1, nluma=1, st0=NSTEP, st1=NSTEP, st4=NSTEP, st16=NSTEP, st48=NSTEP, cdev=W * H, ngrey=W * H, edge=W * H,
             transp=W * H, partial=W * H, top1=W * H, top8=W * H, ytop1=W * H, bflat=256, bsmooth=256, bhard=256)

# today's rule (body1.inc defaults; body5.inc tiny_encode)
PHOTO, GCD, GSOFT, AFL, ABG, ANU = 11000, 0.5, 0.22, 0.15, 0.07, 2000


def fill_transparent(rgba):
  """tavif.c fill_transparent + the rgba2 substitution: the RGB the colour frame codes."""
  a = rgba[..., 3]
  if (a == 255).all(): return rgba[..., :3].copy()
  rgb = np.zeros((H, W, 3), np.uint8); ok = np.zeros(H, bool)
  for y in range(H):
    nz = np.flatnonzero(a[y])
    if not len(nz): continue
    ok[y] = True
    idx = np.maximum.accumulate(np.where(a[y] > 0, np.arange(W), -1)); idx[idx < 0] = nz[0]
    rgb[y] = rgba[y, idx, :3]
  for y in range(H):
    if ok[y]: continue
    src = -1
    for k in range(1, H):
      if y - k >= 0 and ok[y - k]: src = y - k; break
      if y + k < H and ok[y + k]: src = y + k; break
    if src >= 0 and ok.any(): rgb[y] = rgb[src]
    else: rgb[y] = 255
  return np.where((a > 0)[..., None], rgba[..., :3], rgb)


def planes(rgba):
  """(Y, Cb, Cr) int64 planes as tiny_encode_rgba makes them, from the filled RGB."""
  rgb = fill_transparent(rgba).astype(np.int64)
  r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
  y = np.clip((19595 * r + 38470 * g + 7471 * b + 32768) >> 16, 0, 255)
  cb = np.clip(((-11059 * r - 21709 * g + 32768 * b + 32768) >> 16) + 128, 0, 255)
  cr = np.clip(((32768 * r - 27439 * g - 5329 * b + 32768) >> 16) + 128, 0, 255)
  return y, cb, cr


def colour_hash(y, cb, cr):
  """tiny_encode's colour hash (uint32 arithmetic) -> bucket in [0, 2^17)."""
  m = 0xFFFFFFFF
  h = ((y * 0x9E3779B1) & m) ^ ((cb * 0x85EBCA6B) & m) ^ ((cr * 0xC2B2AE35) & m)
  return (h & m) >> 15


def features(rgba):
  y, cb, cr = planes(rgba)
  a = rgba[..., 3].astype(np.int64)
  f = {}
  hc = np.bincount(colour_hash(y, cb, cr).ravel(), minlength=1 << 17)
  f['ncol'] = int((hc > 0).sum())
  srt = np.sort(hc)[::-1]
  f['top1'] = int(srt[0]); f['top8'] = int(srt[:8].sum())
  yh = np.bincount(y.ravel(), minlength=256)
  f['nluma'] = int((yh > 0).sum()); f['ytop1'] = int(yh.max())
  dh, dv = np.abs(np.diff(y, axis=1)), np.abs(np.diff(y, axis=0))
  st = np.concatenate([dh.ravel(), dv.ravel()])
  f['st0'] = int((st == 0).sum()); f['st1'] = int(((st >= 1) & (st <= 3)).sum()); f['st4'] = int(((st >= 4) & (st <= 15)).sum())
  f['st16'] = int(((st >= 16) & (st <= 47)).sum()); f['st48'] = int((st >= 48).sum())
  f['cdev'] = int((np.abs(cb - 128) + np.abs(cr - 128)).sum())
  f['ngrey'] = int(((cb == 128) & (cr == 128)).sum())
  eh = np.zeros_like(y); ev = np.zeros_like(y); eh[:, :-1] = dh; ev[:-1, :] = dv
  f['edge'] = int(((eh + ev) >= 48).sum())
  f['transp'] = int((a == 0).sum()); f['partial'] = int(((a > 0) & (a < 255)).sum())
  f.update(block_stats(y, cb, cr))
  f.update(today(f))
  return f


def block_stats(y, cb, cr):
  """16x16 grid: one-colour blocks, smooth blocks (luma range 1..4), high-contrast blocks (luma range >= 96)."""
  def blk(p): return p.reshape(16, 16, 16, 16).transpose(0, 2, 1, 3).reshape(256, 256)
  by = blk(y); rng = by.max(1) - by.min(1)
  one = (rng == 0) & (np.ptp(blk(cb), 1) == 0) & (np.ptp(blk(cr), 1) == 0)
  return dict(bflat=int(one.sum()), bsmooth=int(((rng >= 1) & (rng <= 4)).sum()), bhard=int((rng >= 96).sum()))


def f32(x): return np.float32(x)


def today(f):
  """tiny_encode's photo decision from the counts (float thresholds as the C code computes them)."""
  cdlim = int(f32(GCD) * f32(W * H))
  g = int(f['cdev'] < cdlim and f['st1'] > int(f32(GSOFT) * f32(2 * W * (H - 1))))
  ap = int(not g and f['ncol'] > ANU and f['ncol'] <= PHOTO and f['cdev'] >= cdlim and
           f['st0'] < int(f32(AFL) * f32(NSTEP)) and f['st48'] < int(f32(ABG) * f32(NSTEP)))
  return dict(gphoto=g, aphoto=ap, photo=int(f['ncol'] > PHOTO or g or ap))


def share(name, v): return v / SCALE.get(name, 1)


# ---------------------------------------------------------------- feature tables (keyed by tile_id = content)
def cache_path():
  import logdb as L
  return os.path.join(L.LOG_DIR if os.path.isdir(L.LOG_DIR) else HERE, 'heur_features.json')


def table(db, tile_ids):
  """{tile_id: features} for the given tiles of a log database. Sources, in order: the cache (heur_features.json in the
  log dir), hf_<name> columns of the tiles table (if the logger stores them), the benchmark set's cached RGBA, the tile
  file if it still exists (stream tiles are deleted after logging unless kept). Tiles with no source are left out."""
  import json, logdb as L, common as C
  cache = cache_path()
  try: out = json.load(open(cache))
  except (OSError, ValueError): out = {}
  n0 = len(out)
  cols = {r[1] for r in db.execute('PRAGMA table_info(tiles)')}
  hf = all('hf_' + k in cols for k in FEATURES)
  man = {t['file']: t for t in C.manifest()} if os.path.exists(os.path.join(C.CACHE, 'manifest.json')) else {}
  for tid in tile_ids:
    if tid in out: continue
    r = db.execute(f'SELECT origin, file{"".join(", hf_" + k for k in FEATURES) if hf else ""} FROM tiles WHERE tile_id=?', (tid,)).fetchone()
    if r is None: continue
    if hf and r[2] is not None:
      f = dict(zip(FEATURES, map(int, r[2:]))); f.update(today(f)); out[tid] = f; continue
    rgba = None
    if r[0] == 'bench' and r[1] in man: rgba = np.asarray(C.load_rgba(man[r[1]]))
    elif r[1]:
      p = next((x for x in (r[1], os.path.join(L.LOG_DIR, 'kept', os.path.basename(r[1]))) if os.path.exists(x)), None)   # logrun keeps b/c tiles in <log>/kept
      try: rgba = L.decode_rgba(open(p, 'rb').read()) if p else None
      except Exception: rgba = None  # noqa: BLE001
    if rgba is not None: out[tid] = features(rgba)
  if len(out) != n0:
    try: json.dump(out, open(cache + '.tmp', 'w')); os.replace(cache + '.tmp', cache)
    except OSError: pass
  return out


if __name__ == '__main__':
  import argparse, json
  ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
  ap.add_argument('files', nargs='*', help='.rgba (256x256x4 raw) or image files; none = fill the cache for every tile of --db that has a source')
  ap.add_argument('--db')
  a = ap.parse_args()
  if not a.files:
    import sqlite3, logdb as L
    db = sqlite3.connect(f'file:{a.db or L.DB_PATH}?mode=ro', uri=True, timeout=60)
    ids = [r[0] for r in db.execute('SELECT tile_id FROM tiles')]
    t = table(db, ids); print(f'{len(t)} of {len(ids)} tiles have features ({cache_path()})', file=sys.stderr)
  for p in a.files:
    if p.endswith('.rgba'): rgba = np.fromfile(p, np.uint8).reshape(H, W, 4)
    else:
      from PIL import Image; rgba = np.asarray(Image.open(p).convert('RGBA'))
    print(p, json.dumps(features(rgba)))
