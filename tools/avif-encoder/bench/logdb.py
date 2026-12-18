"""Encode log: SQLite schema, tile features, build registration (see LOGGING.md).

One database (default <cache>/avif-log/encodes.sqlite, next to .cache/avif-tiles; never committed) holds
  tiles    one row per tile content (id = provider/z/x/y@sha256[:12]): source, sha256, format, bytes, fetch date,
           sampling strata (terrain, region, holdout, phase subsets) and cheap content features
  builds   one row per encoder binary (id = sha256 of the wasm / native binary): commit, compiler, flags, tier, gzip size
  runs     one row per logrun.py invocation (host, load, Node version, rounds, note)
  encodes  one row per tile x build x settings x quality x alpha quality: sizes, times (wall ms, CPU ms), metrics, decision
           stats, work counters (w_<name>) and the modelled cost (cost_mi, cost_wasm_ms; logcost.py, cost_model.json)
  plan     the sampling design of streamed tiles (logsample.py) and their fetch / encode status
"""
import datetime, gzip, hashlib, io, json, os, platform, re, sqlite3, subprocess, sys
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import common as C

LOG_DIR = os.environ.get('AVIF_LOG_DIR', os.path.join(C.CACHE_ROOT, 'avif-log'))
DB_PATH = os.path.join(LOG_DIR, 'encodes.sqlite')

METRICS = ['psnr', 'ssim', 'de_mean', 'de_p99', 'line_de', 'edge_ret', 'ringing', 'stray', 'text_ssim', 'glyph_flip', 'text_frac']
NOREF = ['sharpness', 'acutance', 'blockiness', 'colours']          # of the decoded image, columns nr_<name>
FEATURES = ['n_colours', 'n_luma', 'flat_share', 'soft_share', 'large_share', 'chroma_dev', 'grey', 'alpha_any',
            'transparent_share', 'alpha_partial_share', 'edge_density', 'uniform', 'luma_mean', 'luma_std',
            'sharpness', 'acutance', 'text_frac', 'photo_colours']

SCHEMA = f'''
CREATE TABLE IF NOT EXISTS tiles (
  tile_id TEXT PRIMARY KEY, provider TEXT, layer_class TEXT, z INT, x INT, y INT, terrain TEXT, region TEXT,
  stratum TEXT, holdout INT DEFAULT 0, holdout_kind TEXT, subsets TEXT, origin TEXT, file TEXT,
  service TEXT, url TEXT, src_format TEXT, src_bytes INT, sha256 TEXT, fetch_date TEXT,
  {', '.join(f + ' REAL' for f in FEATURES)});
CREATE INDEX IF NOT EXISTS tiles_prov ON tiles(provider);
CREATE TABLE IF NOT EXISTS builds (
  build_id TEXT PRIMARY KEY, name TEXT, kind TEXT, path TEXT, git_commit TEXT, git_dirty INT, compiler TEXT, flags TEXT,
  tier TEXT, effort INT, bytes INT, gzip_bytes INT, stats INT, config INT, created TEXT);
CREATE TABLE IF NOT EXISTS runs (
  run_id INTEGER PRIMARY KEY AUTOINCREMENT, started TEXT, finished TEXT, host TEXT, nproc INT, load_start TEXT,
  load_end TEXT, node TEXT, rounds INT, phase TEXT, argv TEXT, note TEXT, encodes INT DEFAULT 0);
CREATE TABLE IF NOT EXISTS encodes (
  tile_id TEXT, build_id TEXT, settings TEXT, q INT, aq INT,
  settings_json TEXT, phase TEXT, run_id INT, created TEXT, load1 REAL,
  bytes INT, colour_bytes INT, alpha_bytes INT, ms REAL, ms_all TEXT, cpu_ms REAL, cpu_all TEXT, cost_mi REAL, cost_wasm_ms REAL,
  out_sha TEXT, deterministic INT, decode_ok INT, error TEXT,
  {', '.join(m + ' REAL' for m in METRICS)}, {', '.join('nr_' + m + ' REAL' for m in NOREF)},
  stats_alpha TEXT,
  PRIMARY KEY (tile_id, build_id, settings, q, aq));
CREATE INDEX IF NOT EXISTS enc_cfg ON encodes(build_id, settings, q);
CREATE TABLE IF NOT EXISTS plan (
  key TEXT PRIMARY KEY, provider TEXT, z INT, x INT, y INT, terrain TEXT, region TEXT, stratum TEXT, holdout INT,
  holdout_kind TEXT, subsets TEXT, url TEXT, host TEXT, seq INT, status TEXT DEFAULT 'planned', tile_id TEXT,
  attempts INT DEFAULT 0, error TEXT, updated TEXT, block TEXT);
CREATE INDEX IF NOT EXISTS plan_status ON plan(status, seq);
CREATE TABLE IF NOT EXISTS refetch (key TEXT, old_tile_id TEXT, new_tile_id TEXT, date TEXT);
'''


def now(): return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='seconds')


def connect(path=None):
  path = path or DB_PATH
  os.makedirs(os.path.dirname(path), exist_ok=True)
  db = sqlite3.connect(path, timeout=900, check_same_thread=False)   # several runners + the fetcher share the log; a writer can hold the lock while a tile batch commits
  db.execute('PRAGMA journal_mode=WAL'); db.execute('PRAGMA synchronous=NORMAL')
  db.executescript(SCHEMA)
  have = {r[1] for r in db.execute('PRAGMA table_info(encodes)')}
  for c, t in ADDED_COLUMNS:                       # databases created before these columns: added as NULL for old rows
    if c not in have: db.execute(f'ALTER TABLE encodes ADD COLUMN {c} {t}')
  db.commit()
  return db


ADDED_COLUMNS = [('cpu_ms', 'REAL'), ('cpu_all', 'TEXT'), ('cost_mi', 'REAL'), ('cost_wasm_ms', 'REAL')]


def ensure_work_columns(db, names):
  """Work counters (colour + alpha frames, stats builds with counters) are columns w_<name>, added on first sight."""
  have = {r[1] for r in db.execute('PRAGMA table_info(encodes)')}
  for n in names:
    if 'w_' + n not in have and re.fullmatch(r'[a-z0-9_]+', n):
      db.execute(f'ALTER TABLE encodes ADD COLUMN w_{n} INT')


def ensure_stat_columns(db, names):
  """Colour-frame decision stats are columns s_<name> (added on first sight); the alpha frame is JSON."""
  have = {r[1] for r in db.execute('PRAGMA table_info(encodes)')}
  for n in names:
    if 's_' + n not in have and re.fullmatch(r'[a-z0-9_]+', n):
      db.execute(f'ALTER TABLE encodes ADD COLUMN s_{n} INT')


def canon_settings(s):
  """'b=2, a=1.50' / {'b': 2, 'a': 1.5} -> ('a=1.5,b=2', {'a': 1.5, 'b': 2}). Empty = the build's defaults."""
  d = s if isinstance(s, dict) else dict(kv.split('=', 1) for kv in (x.strip() for x in (s or '').split(',')) if kv)
  out = {}
  for k, v in d.items():
    v = float(v); out[k.strip()] = int(v) if v == int(v) and abs(v) < 1e15 else v
  return ','.join(f'{k}={out[k]:g}' if isinstance(out[k], float) else f'{k}={out[k]}' for k in sorted(out)), dict(sorted(out.items()))


# ---------------------------------------------------------------- tiles
def sniff(data):
  return 'png' if data[:4] == b'\x89PNG' else 'jpeg' if data[:2] == b'\xff\xd8' else \
         'webp' if data[:4] == b'RIFF' and data[8:12] == b'WEBP' else 'unknown'


def decode_rgba(data):
  from PIL import Image
  im = Image.open(io.BytesIO(data))
  if im.size != (256, 256): raise ValueError(f'tile size {im.size}')
  return np.ascontiguousarray(np.asarray(im.convert('RGBA')))


def ycbcr(rgba):
  """The encoder's own BT.601 full-range conversion (tiny_encode_rgba), integer."""
  r, g, b = (rgba[..., i].astype(np.int64) for i in range(3))
  y = np.clip((19595 * r + 38470 * g + 7471 * b + 32768) >> 16, 0, 255)
  cb = np.clip(((-11059 * r - 21709 * g + 32768 * b + 32768) >> 16) + 128, 0, 255)
  cr = np.clip(((32768 * r - 27439 * g - 5329 * b + 32768) >> 16) + 128, 0, 255)
  return y, cb, cr


def features(rgba):
  """Cheap content features of the original tile (computed once per tile).
  n_colours / n_luma: distinct RGB / Y values; flat / soft / large_share: share of horizontal+vertical luma neighbour steps
  that are 0, 1..3 (the greyscale-photo test) and >= 32; chroma_dev: mean |Cb-128|+|Cr-128| (encoder conversion);
  grey: chroma_dev < 0.5; alpha_*: any non-opaque pixel, share fully transparent, share partially transparent;
  edge_density: share of pixels with luma gradient > 40 (metrics.py edges); photo_colours: the encoder's hashed colour count
  rule input (exact count here); sharpness / acutance / text_frac: no-reference measures of the original."""
  import metrics as M
  a = rgba[..., 3]
  y, cb, cr = ycbcr(rgba)
  dh, dv = np.abs(np.diff(y, axis=1)), np.abs(np.diff(y, axis=0))
  steps = np.concatenate([dh.ravel(), dv.ravel()])
  rgb = rgba[..., :3].astype(np.int64)
  cols = np.unique(rgb[..., 0] << 16 | rgb[..., 1] << 8 | rgb[..., 2])
  cd = float(np.mean(np.abs(cb - 128) + np.abs(cr - 128)))
  nr = M.noref(rgba)
  lw = M.luma(M.over_white(rgba))
  gy, gx = np.gradient(lw); edge = np.hypot(gx, gy) > 40
  ed = M.box(edge.astype(float), 9); txt = M.dilate(edge, 2) & (ed > 0.12)
  return dict(n_colours=len(cols), n_luma=len(np.unique(y)), flat_share=float(np.mean(steps == 0)),
              soft_share=float(np.mean((steps >= 1) & (steps <= 3))), large_share=float(np.mean(steps >= 32)),
              chroma_dev=cd, grey=int(cd < 0.5), alpha_any=int((a < 255).any()), transparent_share=float(np.mean(a == 0)),
              alpha_partial_share=float(np.mean((a > 0) & (a < 255))), edge_density=float(edge.mean()),
              uniform=int((rgba.reshape(-1, 4) == rgba.reshape(-1, 4)[0]).all()), luma_mean=float(lw.mean()), luma_std=float(lw.std()),
              sharpness=nr['sharpness'], acutance=nr['acutance'], text_frac=float(100 * txt.mean()) if txt.sum() > 50 else 0.0,
              photo_colours=len(cols))


def tile_id(provider, z, x, y, sha):
  return f'{provider}/{z}/{x}/{y}@{sha[:12]}'


def add_tile(db, row, rgba=None, data=None):
  """Insert a tile row (features computed from rgba / data if not present). Returns the tile id."""
  if db.execute('SELECT 1 FROM tiles WHERE tile_id=?', (row['tile_id'],)).fetchone(): return row['tile_id']
  if rgba is None: rgba = decode_rgba(data)
  row = dict(row, **features(rgba))
  row['layer_class'] = C.kind(row['provider'])
  cols = ','.join(row); db.execute(f'INSERT INTO tiles ({cols}) VALUES ({",".join("?" * len(row))})', list(row.values()))
  return row['tile_id']


# ---------------------------------------------------------------- tile sources (for the tiles table and refetching)
def services():
  """provider -> URL template (or service description) from the fetch scripts."""
  import fetch_tiles, fetch_more
  out = {p: c['url'] for p, c in fetch_tiles.PROVIDERS.items()}
  for p, c in fetch_more.P.items():
    if 'url' in c:
      try: out[p] = c['url'].replace('{z}', '\0z').replace('{x}', '\0x').replace('{y}', '\0y').format(**c['kw']).replace('\0z', '{z}').replace('\0x', '{x}').replace('\0y', '{y}')
      except Exception: out[p] = c['url']
  out['steep-app'] = 'derived: src/map/terrain/slope.js on ' + fetch_more.MH
  return out


def bench_tiles(db, providers=None):
  """Register the existing benchmark set (.cache/avif-tiles manifest, files kept). Returns [(tile_id, path, row)]."""
  svc = services(); out = []
  for t in C.manifest():
    if providers and t['provider'] not in providers: continue
    p = os.path.join(C.CACHE, t['file']); data = open(p, 'rb').read(); sha = hashlib.sha256(data).hexdigest()
    tid = tile_id(t['provider'], t['z'], t['x'], t['y'], sha)
    row = dict(tile_id=tid, provider=t['provider'], z=t['z'], x=t['x'], y=t['y'], terrain=t['terrain'], origin='bench',
               file=t['file'], service=svc.get(t['provider'], '?'), url=None, src_format=sniff(data), src_bytes=t['bytes'], sha256=sha,
               fetch_date=datetime.datetime.fromtimestamp(os.path.getmtime(p), datetime.timezone.utc).isoformat(timespec='seconds'),
               holdout=int(t['provider'].endswith('-ho') or bool(t.get('holdout'))), subsets='bench')
    if not db.execute('SELECT 1 FROM tiles WHERE tile_id=?', (tid,)).fetchone():
      add_tile(db, row, rgba=np.asarray(C.load_rgba(t)) if os.path.exists(os.path.join(C.RGBA_CACHE, C.tile_name(t) + '.rgba')) else None, data=data)
    out.append((tid, p, row))
  db.commit()
  return out


# ---------------------------------------------------------------- builds
def sh(*a, cwd=None):
  try: return subprocess.run(a, capture_output=True, text=True, cwd=cwd).stdout.strip()
  except OSError: return ''


def git_info():
  commit = sh('git', 'rev-parse', 'HEAD', cwd=HERE)
  dirty = int(bool(sh('git', 'status', '--porcelain', '--', os.path.join(HERE, '..', 'tiny'), cwd=HERE)))
  return commit, dirty


def register_build(db, path, name, kind='wasm', tier=None, effort=None, flags='', stats=None, config=None, speed_tune=None):
  data = open(path, 'rb').read()
  identity = hashlib.sha256(data)
  if speed_tune is not None:
    identity.update(f'\0speedTune={speed_tune}'.encode())
  bid = identity.hexdigest()
  if not db.execute('SELECT 1 FROM builds WHERE build_id=?', (bid,)).fetchone():
    commit, dirty = git_info()
    db.execute('INSERT INTO builds VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
               (bid, name, kind, os.path.abspath(path), commit, dirty, sh('clang', '--version').split('\n')[0] if kind == 'wasm' else sh('cc', '--version').split('\n')[0],
                flags, tier, effort, len(data), len(gzip.compress(data, 9, mtime=0)), stats, config, now()))
    db.commit()
  return bid


TIER_SPEEDS = {'best': 0.0, 'bal': 0.8, 'fast': 1.0}
OPT = os.environ.get('TINY_OPT', '-O2 -flto')


def build_stats_wasm(out_dir=None, opt=OPT):
  """Standalone stats/settings program for the current source; cached by source hash. Returns (path, flags)."""
  tiny = os.path.join(HERE, '..', 'tiny'); src = os.path.join(tiny, 'src')
  h = hashlib.sha256()
  for f in sorted(os.listdir(src)):
    if f.endswith(('.c', '.h', '.hpp', '.inc')) and f != 'av1.c': h.update(f.encode()); h.update(open(os.path.join(src, f), 'rb').read())
  for f in sorted(os.listdir(os.path.join(src, 'fs'))) if os.path.isdir(os.path.join(src, 'fs')) else []:
    fp = os.path.join(src, 'fs', f)
    if os.path.isfile(fp): h.update(open(fp, 'rb').read())
  for filename in (os.path.join(tiny, 'wasm_build.sh'), os.path.join(HERE, 'build_tiny_stats_wasm.sh'),
                   os.path.join(HERE, 'tiny_stats_wasm.c')):
    h.update(open(filename, 'rb').read())
  wide = os.environ.get("WIDE", "1")
  h.update(repr((opt, wide)).encode())
  out_dir = out_dir or os.path.join(LOG_DIR, 'builds'); os.makedirs(out_dir, exist_ok=True)
  out = os.path.join(out_dir, f'tiny-stats-{h.hexdigest()[:10]}.wasm')
  flags = f"bench/build_tiny_stats_wasm.sh WIDE={wide} OPT={opt}"
  if not os.path.exists(out):
    subprocess.run(['sh', os.path.join(tiny, 'build_av1.sh')], check=True)
    env = dict(os.environ, OPT=opt)
    subprocess.run(['sh', os.path.join(HERE, 'build_tiny_stats_wasm.sh'), os.path.abspath(out)],
                   check=True, env=env, capture_output=True)
  return out, flags


def host_info():
  node = sh('node', '--version')
  return dict(host=platform.node(), nproc=os.cpu_count(), node=node)


def loadavg(): return ' '.join(f'{x:.2f}' for x in os.getloadavg())
