#!/usr/bin/env python3
"""Encode logger: encodes tiles with several builds x settings x qualities, decodes, scores and writes one row per encode
into the SQLite log (logdb.py). See LOGGING.md.

    # benchmark set (.cache/avif-tiles), 2 tiles per layer, two tiers, a 2-setting toggle grid:
    python3 logrun.py --bench --per-layer 2 --tiers best,fast --set base= --set noief=ief=0 --qs 55,65,75,85 --rounds 2
    # streamed sample (logsample.py + logfetch.py): every phase the tile belongs to, then the fetched bytes are deleted
    python3 logrun.py --stream --phases a,b,c

Builds: --tiers best,bal,fast = standalone stats/settings WASM programs (-O2 -flto) of the current source; their output is
byte-identical to the dist build of the same flags (test_logleak.py). --wasm name=path adds any wasm (a dist module
takes no settings). --native name=path adds the dev CLI (tiny/gen/tiny_cli.c, TINY env params, one process per encode).
Settings: configs share a wasm instance only if they set exactly the same parameter names (some overrides preserve photo / ief /
iefc, so a config leaving one at its default must not follow one that set it; test_logleak.py). Timed encodes run one at a time in one Node process, interleaved
across configs per tile and quality (order rotating each round); only decoding and scoring run in parallel.
Re-running an identical (tile, build, settings, q, aq) is skipped unless --force.
"""
import argparse, hashlib, json, os, random, re, shutil, subprocess, sys, tempfile, threading, time
from concurrent.futures import ProcessPoolExecutor
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import common as C, logdb as L, logcost as K

BUSY_RE = re.compile(r'pareto\.py|enc_batch|same\.mjs|time\.mjs|tcfg')


# ---------------------------------------------------------------- phase grids (tool vectors, see LOGGING.md)
TOOLS = ['deblock', 'cdef', 'ief', 'palette', 'part', 'xmodes', 'txtypes', 'txsel']
MAP_BASE = dict(photo=1000000000, gsoft=0, afl=0)   # photo detection off (colour count, greyscale and aerial rules): every tool is set explicitly below


def tool_settings(v):
  """8-bit tool vector (1 = the photo-mode behaviour / tool on) -> explicit settings."""
  d = dict(MAP_BASE, ph_lf=v[0], ph_cdef=v[1], ief=v[2], ph_pal=v[3], ph_part=v[4], ph_xm=v[5], adst=v[6], ts=v[6], txs=2 if v[7] else 0)
  return d


def baselines(tier):
  e = list(L.TIER_SPEEDS).index(tier)
  tx = 1 if e == 0 else 0                       # ADST / identity transform search: best tier only
  return {'map': (0, 0, 0, 0, 0, 0, tx, 1), 'photo': (1, 1, 1, 1, 1, 1, tx, 0 if e == 2 else 1)}


def phase_configs(phase, tier, factorial_tier='bal'):
  """[(label, settings dict)] for a phase at a tier. a: shipped defaults; b: both baselines and every single-tool flip;
  c: the full 2^8 factorial (factorial_tier only)."""
  if phase == 'a': return [('default', {})]
  if phase == 'b':
    out = []
    for mode, v in baselines(tier).items():
      out.append((f'{mode}', tool_settings(v)))
      for i, t in enumerate(TOOLS):
        w = list(v); w[i] = 1 - w[i]; out.append((f'{mode}^{t}', tool_settings(w)))
    return out
  if phase == 'c':
    if tier != factorial_tier: return []
    return [('f' + ''.join(map(str, v)), tool_settings(v)) for v in (tuple((k >> (7 - i)) & 1 for i in range(8)) for k in range(256))]
  raise ValueError(phase)


# ---------------------------------------------------------------- encoder backends
class NodeWorker:
  def __init__(self):
    self.p = subprocess.Popen(['node', os.path.join(HERE, 'logenc.mjs')], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1)
    self.lock = threading.Lock()

  def call(self, **c):
    self.p.stdin.write(json.dumps(c) + '\n'); self.p.stdin.flush()
    r = json.loads(self.p.stdout.readline())
    if 'error' in r: raise RuntimeError(r['error'])
    return r

  def close(self):
    self.p.stdin.close(); self.p.wait()


class Job:
  """One (build, settings) pair. key is unique per run."""
  def __init__(self, key, build_id, kind, path, settings, sjson, phase, rounds, speed):
    self.key, self.build_id, self.kind, self.path, self.settings, self.sjson, self.phase, self.rounds = key, build_id, kind, path, settings, sjson, phase, rounds
    self.stat_names = None
    self.speed = speed


def native_encode(job, rgba_path, q, aq, out):
  env = dict(os.environ, TINY=job.settings, TINY_SPEED=str(job.speed), TINY_AVIF=str(aq if aq < 100 else 1), TINY_STATS='1')
  r = subprocess.run([job.path, rgba_path, str(q), out], capture_output=True, text=True, env=env)
  if r.returncode: raise RuntimeError(f'native rc {r.returncode}: {r.stderr[-200:]}')
  st = json.loads(r.stderr.strip().split('\n')[-1])
  data = open(out, 'rb').read()
  return dict(ms=st['ms'], cpu_ms=st.get('cpu_ms'), bytes=len(data), sha=hashlib.sha256(data).hexdigest()[:16], stats=dict(colour=st['colour'], alpha=st['alpha']),
              names=st['names'], work=st.get('work'), work_names=st.get('work_names'))


# ---------------------------------------------------------------- scoring (worker processes)
def score(args):
  """Decode every encode of a tile and compute the metric set. Runs in a pool process."""
  import metrics as M
  from PIL import Image
  rgba_path, items = args
  orig = np.fromfile(rgba_path, np.uint8).reshape(256, 256, 4)
  out = []
  for key, q, path in items:
    try:
      dec = np.asarray(Image.open(path).convert('RGBA'))
      m = M.evaluate(orig, dec); m.update({'nr_' + k: v for k, v in M.noref(dec).items()}); m['decode_ok'] = 1
      m['alpha_exact'] = int((dec[..., 3] == orig[..., 3]).all())
    except Exception as e:  # noqa: BLE001 - logged in the row
      m = dict(decode_ok=0, error=f'decode: {e}')
    out.append((key, q, m))
  return out


# ---------------------------------------------------------------- other benchmarks
def busy():
  """Other benchmark processes (the agreed pattern), ignoring this process tree and pgrep-like probes."""
  me = {os.getpid(), os.getppid()}
  hits = []
  for pid in os.listdir('/proc'):
    if not pid.isdigit() or int(pid) in me: continue
    try: cmd = open(f'/proc/{pid}/cmdline', 'rb').read().replace(b'\0', b' ').decode(errors='replace')
    except OSError: continue
    if BUSY_RE.search(cmd) and 'pgrep' not in cmd and 'logrun.py' not in cmd: hits.append(f'{pid} {cmd[:100]}')
  return hits


def wait_idle(poll, log):
  t0 = time.time(); said = False
  while True:
    h = busy()
    if not h: return time.time() - t0
    if not said: log(f'waiting: other benchmark running ({h[0][:80]}...)'); said = True
    _write_status(dict(state='waiting', since=t0, other=h[0][:120]))
    time.sleep(poll)


STATUS = os.path.join(L.LOG_DIR, 'logrun.status.json')
def _write_status(d):
  try:
    os.makedirs(L.LOG_DIR, exist_ok=True); json.dump(dict(d, t=time.time()), open(STATUS + '.tmp', 'w')); os.replace(STATUS + '.tmp', STATUS)
  except OSError: pass


# ---------------------------------------------------------------- main loop
def main():
  ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
  ap.add_argument('--db', default=L.DB_PATH)
  src = ap.add_mutually_exclusive_group(required=True)
  src.add_argument('--bench', action='store_true', help='the benchmark set in .cache/avif-tiles (files kept)')
  src.add_argument('--stream', action='store_true', help='fetched plan tiles in the buffer (deleted after logging)')
  src.add_argument('--kept', action='store_true', help='refinement pass over logged phase b/c tiles whose bytes were kept (.cache/avif-log/kept); only missing encodes run')
  ap.add_argument('--providers', help='comma list (default: all except data layers)')
  ap.add_argument('--terrains')
  ap.add_argument('--per-layer', type=int, help='bench: tiles per layer (terrain-stratified, deterministic)')
  ap.add_argument('--sample', type=float, help='bench: random fraction of tiles (seeded)')
  ap.add_argument('--holdout', choices=['include', 'exclude', 'only'], default='include')
  ap.add_argument('--seed', type=int, default=1)
  ap.add_argument('--tiers', default='', help='stats builds of the current source: best,bal,fast')
  ap.add_argument('--opt', default=L.OPT, help='OPT for the tier builds (default "-O2 -flto")')
  ap.add_argument('--wasm', action='append', default=[], help='name=path[@tier] extra wasm module')
  ap.add_argument('--native', action='append', default=[], help='name=path dev CLI binary')
  ap.add_argument('--set', action='append', default=[], help='settings grid entry label=k=v,k=v (label= for defaults); applies to every build')
  ap.add_argument('--phases', help='use the phase grids (a, b, c) instead of --set; stream: by plan membership')
  ap.add_argument('--factorial-tier', default='bal')
  ap.add_argument('--qs', default='55,65,75,85')
  ap.add_argument('--aq', type=int, default=100)
  ap.add_argument('--rounds', type=int, default=2, help='timing rounds (best of) for phase a / --set grids')
  ap.add_argument('--rounds-bc', type=int, default=1, help='timing rounds for phase b / c configs')
  ap.add_argument('--score-jobs', type=int, default=max(1, (os.cpu_count() or 2) - 1))
  ap.add_argument('--force', action='store_true')
  ap.add_argument('--note', default='')
  ap.add_argument('--max-tiles', type=int)
  ap.add_argument('--chunk', type=int, default=1, help='tiles between checks for other benchmarks (a /proc scan, a few ms)')
  ap.add_argument('--no-wait', action='store_true', help='do not wait for other benchmarks')
  ap.add_argument('--poll', type=int, default=180)
  ap.add_argument('--follow', action='store_true', help='stream: keep waiting for fetched tiles until the plan is done')
  ap.add_argument('--subsets', help="stream: only tiles of these subset sets, ';'-separated (e.g. 'a,b;a,b,c'); lets two runners split the stream without taking the same tiles")
  a = ap.parse_args()
  qs = [int(x) for x in a.qs.split(',')]
  log = lambda *m: print(time.strftime('%H:%M:%S'), *m, file=sys.stderr, flush=True)
  db = L.connect(a.db)

  # ---- builds
  builds = []   # (name, build_id, kind, path, tier)
  for t in [x for x in a.tiers.split(',') if x]:
    p, flags = L.build_stats_wasm(opt=a.opt)
    builds.append((t, L.register_build(db, p, f'tiny-{t}-stats', 'wasm', t, None, flags + f' speedTune={L.TIER_SPEEDS[t]}', 1, 1, speed_tune=L.TIER_SPEEDS[t]), 'wasm', p, t))
  for x in a.wasm:
    n, p = x.split('=', 1); tier = None
    if '@' in p: p, tier = p.rsplit('@', 1)
    builds.append((n, L.register_build(db, p, n, 'wasm', tier, None, f'external speedTune={L.TIER_SPEEDS[tier]}' if tier else 'external', speed_tune=L.TIER_SPEEDS.get(tier)), 'wasm', p, tier))
  for x in a.native:
    n, p = x.split('=', 1)
    builds.append((n, L.register_build(db, p, n, 'native', None, None, 'native dev CLI (-DTINY_DEV)', 1, 1), 'native', p, None))
  if not builds: sys.exit('no builds (--tiers / --wasm / --native)')

  def jobs_for(phases):
    out = {}
    for name, bid, kind, path, tier in builds:
      grid = []
      if phases:
        for ph in phases:
          for label, s in phase_configs(ph, tier or 'best', a.factorial_tier): grid.append((ph, label, s))
      else:
        for x in a.set or ['default=']:
          label, s = x.split('=', 1) if '=' in x else (x, '')
          grid.append(('set', label, s))
      for ph, label, s in grid:
        canon, sj = L.canon_settings(s)
        k = (bid, canon)
        if k in out: continue
        out[k] = Job(f'{name}|{canon}', bid, kind, path, canon, json.dumps(sj), ph, a.rounds if ph in ('a', 'set') else a.rounds_bc, L.TIER_SPEEDS.get(tier, 49 / 99))
    return out

  # ---- run record
  hi = L.host_info()
  cur = db.execute('INSERT INTO runs (started, host, nproc, load_start, node, rounds, phase, argv, note) VALUES (?,?,?,?,?,?,?,?,?)',
                   (L.now(), hi['host'], hi['nproc'], L.loadavg(), hi['node'], a.rounds, a.phases or 'set', json.dumps(sys.argv[1:]), a.note))
  run_id = cur.lastrowid; db.commit()

  node = NodeWorker(); added = set()
  tmp = tempfile.mkdtemp(prefix='logrun-', dir=os.environ.get('LOGRUN_TMP'))
  pool = ProcessPoolExecutor(a.score_jobs)
  pending = []           # (future, tile ctx)
  n_rows = 0; n_tiles = 0; t_start = time.time(); stat_names = {}; work_names = {}

  def ensure_instance(j):
    if j.kind != 'wasm' or j.key in added: return
    r = node.call(cmd='add', key=j.key, wasm=j.path, settings=j.settings, speed=j.speed)
    stat_names[j.key] = r['stats']; work_names[j.key] = r.get('work')
    if r['stats']: L.ensure_stat_columns(db, r['stats'])
    if r.get('work'): L.ensure_work_columns(db, r['work'])
    added.add(j.key)

  def drain(block=False):
    nonlocal n_rows
    keep = []
    for fut, ctx in pending:
      if not block and not fut.done(): keep.append((fut, ctx)); continue
      res = fut.result()
      for key, q, m in res:
        e = ctx['enc'][(key, q)]; j = ctx['jobs'][key]
        row = dict(tile_id=ctx['tile_id'], build_id=j.build_id, settings=j.settings, q=q, aq=a.aq, settings_json=j.sjson, phase=j.phase,
                   run_id=run_id, created=L.now(), load1=e['load1'], bytes=e['bytes'], ms=min(e['ms']), ms_all=json.dumps([round(x, 3) for x in e['ms']]),
                   out_sha=e['sha'], deterministic=int(e['det']), decode_ok=m.get('decode_ok', 0), error=m.get('error'))
        if all(c is not None for c in e['cpu']): row.update(cpu_ms=min(e['cpu']), cpu_all=json.dumps([round(x, 3) for x in e['cpu']]))
        if e['work'] and e['work_names']:          # work counters (deterministic: checked equal across rounds) and modelled cost
          L.ensure_work_columns(db, e['work_names'])
          wk = dict(zip(e['work_names'], e['work'])); row.update({'w_' + n: v for n, v in wk.items()})
          row['cost_mi'] = K.predict(wk); row['cost_wasm_ms'] = K.predict(wk, 'wasm')
        for k in L.METRICS: row[k] = m.get(k)
        for k in L.NOREF: row['nr_' + k] = m.get('nr_' + k)
        st, names = e['stats'], e['names']
        if st and names:
          L.ensure_stat_columns(db, names)
          row.update({'s_' + n: v for n, v in zip(names, st['colour'])})
          sa = dict(zip(names, st['alpha'])); row['stats_alpha'] = json.dumps(sa) if any(sa.values()) else None
          row['colour_bytes'] = st['colour'][names.index('bytes')]; row['alpha_bytes'] = st['alpha'][names.index('bytes')]
        if m.get('alpha_exact') == 0 and a.aq >= 100: row['error'] = (row['error'] or '') + 'alpha not lossless'
        cols = ','.join(row)
        db.execute(f'INSERT OR REPLACE INTO encodes ({cols}) VALUES ({",".join("?" * len(row))})', list(row.values()))
        n_rows += 1
      db.commit()
      if ctx.get("on_done"): ctx["on_done"](); db.commit()   # on_done writes plan status: commit it now, or an idle runner keeps the write lock
      shutil.rmtree(ctx['dir'], ignore_errors=True)
    pending[:] = keep

  def process(tile_id, rgba, phases, on_done=None):
    """Encode one tile with every job (and quality) not yet logged."""
    nonlocal n_tiles
    jobs = jobs_for(phases)
    have = set() if a.force else {(r[0], r[1], r[2]) for r in db.execute('SELECT build_id, settings, q FROM encodes WHERE tile_id=? AND aq=?', (tile_id, a.aq))}
    todo = [(j, q) for j in jobs.values() for q in qs if (j.build_id, j.settings, q) not in have]
    if not todo:
      if on_done: on_done(); db.commit()
      return
    d = tempfile.mkdtemp(dir=tmp); rp = os.path.join(d, 't.rgba'); rgba.tofile(rp)
    for j, _ in todo: ensure_instance(j)
    if any(j.kind == 'wasm' for j, _ in todo):
      node.call(cmd='tile', rgba=rp)
      if n_tiles == 0: node.call(cmd='warm', q=75)
    enc = {}; maxr = max(j.rounds for j, _ in todo)
    for q in qs:
      lst = [j for j, qq in todo if qq == q]
      for r in range(maxr):
        act = [j for j in lst if j.rounds > r]
        if not act: continue
        off = (r + n_tiles) % len(act)
        for j in act[off:] + act[:off]:
          out = os.path.join(d, f'{len(enc)}_{q}.avif') if r == 0 else None
          if j.kind == 'wasm': res = node.call(cmd='enc', key=j.key, q=q, aq=a.aq, out=out); res['names'] = stat_names.get(j.key); res['work_names'] = work_names.get(j.key)
          else: res = native_encode(j, rp, q, a.aq, out or os.path.join(d, 'x.avif'))
          e = enc.get((j.key, q))
          if e is None: enc[(j.key, q)] = dict(ms=[res['ms']], cpu=[res.get('cpu_ms')], bytes=res['bytes'], sha=res['sha'], det=True, stats=res['stats'], names=res['names'],
                                               work=res.get('work'), work_names=res.get('work_names'), path=out, load1=os.getloadavg()[0])
          else: e['ms'].append(res['ms']); e['cpu'].append(res.get('cpu_ms')); e['det'] &= res['sha'] == e['sha'] and res.get('work') == e['work']
    items = [(k, q, e['path']) for (k, q), e in enc.items()]
    pending.append((pool.submit(score, (rp, items)), dict(tile_id=tile_id, enc=enc, jobs={j.key: j for j, _ in todo}, dir=d, on_done=on_done)))
    n_tiles += 1
    if len(pending) > 2 * a.score_jobs: drain(block=False)
    while len(pending) > 4 * a.score_jobs:
      time.sleep(0.05); drain(block=False)

  def status(extra=''):
    el = time.time() - t_start
    _write_status(dict(state='running', run_id=run_id, tiles=n_tiles, rows=n_rows, elapsed=el, load=L.loadavg(), extra=extra))

  phases = a.phases.split(',') if a.phases else None
  try:
    if a.bench:
      provs = a.providers.split(',') if a.providers else C.PROVIDERS + C.CARTO_MORE + C.AERIAL + [p for p in {t['provider'] for t in C.manifest()} if p.endswith('-ho')]
      tiles = L.bench_tiles(db, provs)
      if a.terrains: tiles = [t for t in tiles if t[2]['terrain'] in a.terrains.split(',')]
      if a.holdout != 'include': tiles = [t for t in tiles if bool(t[2]['holdout']) == (a.holdout == 'only')]
      if a.per_layer:
        sel = []
        for p in provs:
          lst = [t for t in tiles if t[2]['provider'] == p]
          names = {C.tile_name(m) for m in C.subset([dict(file=t[2]['file'], terrain=t[2]['terrain']) for t in lst], limit=a.per_layer)}
          sel += [t for t in lst if t[2]['file'].replace('/', '_') in names][:a.per_layer]
        tiles = sel
      if a.sample: tiles = [t for t in tiles if random.Random(f'{a.seed}:{t[0]}').random() < a.sample]
      if a.max_tiles: tiles = tiles[:a.max_tiles]
      log(f'run {run_id}: {len(tiles)} tiles x {len(jobs_for(phases))} configs x {len(qs)} q')
      for i, (tid, path, row) in enumerate(tiles):
        if i % a.chunk == 0:
          if not a.no_wait: wait_idle(a.poll, log)
          status()
        rgba = np.asarray(C.load_rgba(next(m for m in C.manifest(row['provider']) if m['file'] == row['file'])))
        process(tid, rgba, phases)
        if i % 10 == 9: log(f'{i + 1}/{len(tiles)} tiles, {n_rows} rows, load {L.loadavg()}')
    elif a.kept:
      kd = os.path.join(L.LOG_DIR, 'kept')
      sets = a.subsets.split(';') if a.subsets else ['a,b', 'a,b,c']
      rows = db.execute("SELECT p.tile_id, p.subsets, t.file FROM plan p JOIN tiles t USING (tile_id) WHERE p.status='done' AND p.subsets IN (%s) ORDER BY p.seq" % ','.join('?' * len(sets)), sets).fetchall()
      if a.holdout != 'include':
        ho = {r[0] for r in db.execute('SELECT tile_id FROM tiles WHERE holdout=1')}
        rows = [r for r in rows if (r[0] in ho) == (a.holdout == 'only')]
      if a.max_tiles: rows = rows[:a.max_tiles]
      log(f'kept pass: {len(rows)} tiles')
      for i, (tid, subsets, f) in enumerate(rows):
        if i % a.chunk == 0:
          if not a.no_wait: wait_idle(a.poll, log)
          status()
        fp = os.path.join(kd, os.path.basename(f)) if f else None
        if not fp or not os.path.exists(fp): fp = f
        try: rgba = L.decode_rgba(open(fp, 'rb').read())
        except Exception as e:  # noqa: BLE001
          log(f'skip {tid}: {e}'); continue
        process(tid, rgba, [p for p in (phases or ['a', 'b', 'c']) if p in subsets.split(',')])
        if i % 10 == 9: log(f'{i + 1}/{len(rows)} tiles, {n_rows} rows, load {L.loadavg()}')
    else:
      i = 0
      while True:
        # default: only tiles whose every phase is in --phases (phase-a-only bytes are deleted afterwards, so a tile is never
        # half-done). An explicit --subsets is trusted: b/c tiles keep their bytes, so a first fast pass may run a subset of
        # their phases / tiers and a later --kept pass fills in the rest (progressive logging).
        if a.subsets: ok_sets = [s for s in a.subsets.split(';') if set(s.split(',')) & set(phases or 'abc')]
        else: ok_sets = [s for s in ('a', 'a,b', 'a,b,c') if set(s.split(',')) <= set(phases or 'abc')]
        rows = db.execute("SELECT key, tile_id, subsets, block FROM plan WHERE status='fetched' AND subsets IN (%s) ORDER BY seq LIMIT 50" % ','.join('?' * len(ok_sets)), ok_sets).fetchall()
        if not rows:
          left = db.execute("SELECT COUNT(*) FROM plan WHERE status IN ('planned', 'fetching') AND subsets IN (%s)" % ','.join('?' * len(ok_sets)), ok_sets).fetchone()[0]
          if not a.follow or not left: break
          status('waiting for fetcher'); drain(block=False); db.commit(); time.sleep(20); continue
        for key, tid, subsets, _ in rows:
          if i % a.chunk == 0:
            if not a.no_wait: wait_idle(a.poll, log)
            status()
          f = db.execute('SELECT file FROM tiles WHERE tile_id=?', (tid,)).fetchone()[0]
          ph = [p for p in (phases or ['a', 'b', 'c']) if p in subsets.split(',')]
          try: rgba = L.decode_rgba(open(f, 'rb').read())
          except Exception as e:  # noqa: BLE001
            db.execute("UPDATE plan SET status='failed', error=? WHERE key=?", (f'decode: {e}', key)); db.commit(); continue
          db.execute("UPDATE plan SET status='encoding' WHERE key=?", (key,)); db.commit()
          def done(key=key, f=f, subsets=subsets):
            db.execute("UPDATE plan SET status='done', updated=? WHERE key=?", (L.now(), key))
            try:
              if subsets == 'a': os.remove(f)   # phase-a-only tiles: bytes not kept (hash + z/x/y in the log)
              else:                               # phase b/c tiles (~2.8k, tens of MB): kept for training features (bench/heur_features.py)
                kd = os.path.join(L.LOG_DIR, 'kept'); os.makedirs(kd, exist_ok=True); shutil.move(f, os.path.join(kd, os.path.basename(f)))
            except OSError: pass
          process(tid, rgba, ph, on_done=done)
          i += 1
          if a.max_tiles and i >= a.max_tiles: break
          if i % 10 == 0: log(f'{i} tiles, {n_rows} rows, load {L.loadavg()}')
        if a.max_tiles and i >= a.max_tiles: break
    drain(block=True)
  finally:
    pool.shutdown(wait=True)
    try: drain(block=True)
    except Exception: pass  # noqa: BLE001
    node.close()
    db.execute('UPDATE runs SET finished=?, load_end=?, encodes=? WHERE run_id=?', (L.now(), L.loadavg(), n_rows, run_id)); db.commit()
    if a.stream:   # only this runner's subsets: a second runner on other subsets keeps its in-flight tiles
      sets = a.subsets.split(';') if a.subsets else ['a', 'a,b', 'a,b,c']
      db.execute("UPDATE plan SET status='fetched' WHERE status='encoding' AND subsets IN (%s)" % ','.join('?' * len(sets)), sets); db.commit()
    shutil.rmtree(tmp, ignore_errors=True)
    _write_status(dict(state='finished', run_id=run_id, tiles=n_tiles, rows=n_rows, elapsed=time.time() - t_start))
  log(f'run {run_id}: {n_tiles} tiles, {n_rows} rows in {time.time() - t_start:.0f} s')


if __name__ == '__main__':
  main()
