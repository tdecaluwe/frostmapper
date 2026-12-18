#!/usr/bin/env python3
"""Modelled encode cost: a deterministic, load-independent speed measure for the encode log (LOGGING.md).

Stats builds (TINY_STATS) count the work of the hot kernels (av1_head.inc WK_FIELDS: calls, pixels, operations). This
script fits non-negative weights so that

    native instructions (callgrind Ir of the -O2 dev CLI, the encode only) ~= sum_i w_i * counter_i

and stores them in bench/cost_model.json. logrun.py then logs cost_mi = that sum / 1e6 for every encode ("millions of
native-equivalent instructions"), and, when the wasm model is fitted, wasm_ms_model = modelled single-thread CPU ms of the
shipped wasm module on the quiet calibration machine.

    python3 logcost.py calib [-j 2]           # callgrind on the stratified sample (resumable; <log dir>/cost/calib.jsonl)
    python3 logcost.py fit                    # NNLS fit, train/test split by tile, report, writes cost_model.json
    python3 logcost.py wasm [--tiles-per-layer 5] [--rounds 5]   # quiet-machine wasm timing (waits), correlation, wasm weights
    python3 logcost.py overhead               # stats build with vs without the counters vs dist (wasm, quiet machine)

Sample: every image layer of the benchmark set (C.PROVIDERS + CARTO_MORE + AERIAL), --per-layer tiles each (terrain-
stratified, C.subset), every tier, 2 qualities per (tile, tier) drawn from 55..85 (seeded). Split: by tile, 2 of every 5 tiles
of a layer are test tiles. Fit: non-negative least squares on relative error (rows scaled by 1 / Ir).
"""
import argparse, hashlib, json, os, random, subprocess, sys, tempfile, time
from concurrent.futures import ThreadPoolExecutor
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import common as C
import logdb as L

TINY = os.path.join(HERE, '..', 'tiny')
MODEL_PATH = os.path.join(HERE, 'cost_model.json')
TIER_SPEEDS = L.TIER_SPEEDS
BUSY = r'pareto.py|enc_batch|same.mjs|time.mjs|mixed|logrun'


def log_dir():
  import logdb as L
  d = os.path.join(L.LOG_DIR, 'cost'); os.makedirs(d, exist_ok=True); return d


# ---------------------------------------------------------------- model use (logrun.py)
_MODEL = None
def load_model(path=MODEL_PATH):
  global _MODEL
  if _MODEL is None:
    _MODEL = json.load(open(path)) if os.path.exists(path) else {}
  return _MODEL


def predict(work, which='native'):
  """work: {counter name: value}. Returns cost_mi (native, millions of instructions) or wasm ms ('wasm'); None if the
  model is missing or a counter it uses is absent."""
  m = load_model().get(which)
  if not m: return None
  s = 0.0
  for k, w in m['weights'].items():
    if w == 0: continue
    if k == '_const': s += w; continue
    if k not in work: return None
    s += w * work[k]
  return s / 1e6 if which == 'native' else s


# ---------------------------------------------------------------- sample
def sample(per_layer, seed=1):
  """[(tile dict, tier, q, test)]: every image layer, per_layer tiles, every tier, 2 qualities per (tile, tier)."""
  out = []
  for p in C.PROVIDERS + C.CARTO_MORE + C.AERIAL:
    lst = C.subset(C.manifest(p), limit=per_layer)
    if len(lst) < per_layer:                     # subset() can return fewer when there are many terrains
      rest = [t for t in sorted(C.manifest(p), key=lambda t: t['file']) if t not in lst]
      lst += rest[::max(1, len(rest) // (per_layer - len(lst)))][:per_layer - len(lst)]
    for i, t in enumerate(sorted(lst, key=lambda t: hashlib.sha256(t['file'].encode()).hexdigest())):
      test = i % 5 in (1, 3)
      for tier in TIER_SPEEDS:
        r = random.Random(f'{seed}:{t["file"]}:{tier}')
        for q in sorted(r.sample(range(55, 86), 2)): out.append((t, tier, q, test))
  return out


def build_cli(d):
  """The native dev CLI with the callgrind toggle (TINY_CG), from the current source."""
  subprocess.run(['sh', os.path.join(TINY, 'build_av1.sh')], check=True)
  exe = os.path.join(d, 'tiny_cli_cg')
  src = os.path.join(TINY, 'src')
  subprocess.run(['c++', '-O2', '-g', '-DTINY_DEV', '-DTINY_CG', '-I', src, '-o', exe, os.path.join(TINY, 'gen', 'tiny_cli.c'),
                  os.path.join(src, 'av1.c'), os.path.join(src, 'tavif.c'), '-lm'], check=True)
  return exe


def run_cg(exe, rgba_path, speed, q, d):
  """Callgrind Ir of one encode (warm-up and set-up excluded) + the work counters + output hash."""
  fd, outf = tempfile.mkstemp(dir=d, suffix='.cg'); os.close(fd)
  av = outf + '.avif'
  env = dict(os.environ, TINY_SPEED=str(speed), TINY_AVIF='1', TINY_STATS='1', TINY_CG='1')
  r = subprocess.run(['valgrind', '--tool=callgrind', '--collect-atstart=no', f'--callgrind-out-file={outf}', exe, rgba_path, str(q), av],
                     capture_output=True, text=True, env=env)
  if r.returncode: raise RuntimeError(r.stderr[-400:])
  ir = None
  for line in open(outf):
    if line.startswith('totals:') or line.startswith('summary:'): ir = int(line.split()[1])
  st = json.loads(next(l for l in r.stderr.split('\n') if l.startswith('{"ms"')))
  sha = hashlib.sha256(open(av, 'rb').read()).hexdigest()[:16]
  os.remove(outf); os.remove(av)
  return dict(ir=ir, work=dict(zip(st['work_names'], st['work'])), sha=sha, bytes=st['colour'][0] + st['alpha'][0])


def cmd_calib(a):
  d = log_dir(); path = os.path.join(d, 'calib.jsonl')
  done = set()
  if os.path.exists(path):
    for l in open(path): r = json.loads(l); done.add((r['file'], r['tier'], r['q'], r['src']))
  tmp = tempfile.mkdtemp(prefix='calib-', dir=d); exe = build_cli(tmp)
  srch = hashlib.sha256(open(exe, 'rb').read()).hexdigest()[:12]
  todo = [s for s in sample(a.per_layer, a.seed) if (s[0]['file'], s[1], s[2], srch) not in done]
  print(f'{len(todo)} encodes to run (cli {srch}), -j {a.jobs}', file=sys.stderr)
  rgba = {}
  for t, *_ in todo:
    if t['file'] not in rgba:
      p = os.path.join(C.RGBA_CACHE, C.tile_name(t) + '.rgba')
      if not os.path.exists(p): C.load_rgba(t)
      rgba[t['file']] = p
  f = open(path, 'a'); t0 = time.time()
  def job(s):
    t, tier, q, test = s
    r = run_cg(exe, rgba[t['file']], TIER_SPEEDS[tier], q, tmp)
    return dict(file=t['file'], provider=t['provider'], terrain=t['terrain'], tier=tier, q=q, test=test, src=srch, **r)
  with ThreadPoolExecutor(a.jobs) as ex:
    for i, r in enumerate(ex.map(job, todo)):
      f.write(json.dumps(r) + '\n'); f.flush()
      if i % 50 == 49: print(f'{i + 1}/{len(todo)} {time.time() - t0:.0f} s, load {os.getloadavg()[0]:.1f}', file=sys.stderr)
  subprocess.run(['rm', '-rf', tmp])


# ---------------------------------------------------------------- fitting
def nnls(A, b, iters=None):
  """Lawson-Hanson non-negative least squares: min |Ax - b|, x >= 0."""
  m, n = A.shape; x = np.zeros(n); P = np.zeros(n, bool); w = A.T @ (b - A @ x)
  tol = 10 * np.finfo(float).eps * np.linalg.norm(A, 1) * max(m, n)
  for _ in range(iters or 3 * n):
    if P.all() or (w[~P] <= tol).all(): break
    j = np.argmax(np.where(P, -np.inf, w)); P[j] = True
    while True:
      z = np.zeros(n); z[P] = np.linalg.lstsq(A[:, P], b, rcond=None)[0]
      if (z[P] > 0).all(): x = z; break
      neg = P & (z <= 0); alpha = np.min(x[neg] / (x[neg] - z[neg])); x = x + alpha * (z - x)
      P &= x > tol; x[~P] = 0
    w = A.T @ (b - A @ x)
  return x


def fit_rel(X, y):
  """NNLS on relative error: rows scaled by 1 / y; columns scaled to unit norm for conditioning."""
  A = X / y[:, None]; s = np.linalg.norm(A, axis=0); s[s == 0] = 1
  return nnls(A / s, np.ones(len(y))) / s


def errs(pred, y):
  e = np.abs(pred / y - 1) * 100
  return dict(n=int(len(y)), median=round(float(np.median(e)), 2), p95=round(float(np.percentile(e, 95)), 2), max=round(float(e.max()), 2),
              r2=round(float(1 - np.sum((y - pred) ** 2) / np.sum((y - y.mean()) ** 2)), 5), bias=round(float(np.median(pred / y - 1) * 100), 2))


def breakdown(rows, pred, y, key):
  out = {}
  for k in sorted({key(r) for r in rows}):
    m = np.array([key(r) == k for r in rows])
    out[k] = errs(pred[m], y[m])
  return out


def report(title, rows, pred, y):
  e = errs(pred, y)
  print(f'{title}: n {e["n"]}  R2 {e["r2"]:.4f}  |err| median {e["median"]:.2f} %  p95 {e["p95"]:.2f} %  max {e["max"]:.1f} %')
  for name, key in (('tier', lambda r: r['tier']), ('layer', lambda r: r['provider'])):
    for k, v in breakdown(rows, pred, y, key).items():
      print(f'   {name:5s} {k:12s} n {v["n"]:4d}  median {v["median"]:5.2f} %  p95 {v["p95"]:5.2f} %  bias {v["bias"]:+5.2f} %')
  return e


def cmd_fit(a):
  path = os.path.join(log_dir(), 'calib.jsonl')
  rows = [json.loads(l) for l in open(path)]
  src = rows[-1]['src']; rows = [r for r in rows if r['src'] == src]
  names = list(rows[0]['work'])
  X = np.array([[r['work'][n] for n in names] for r in rows], float); y = np.array([r['ir'] for r in rows], float)
  te = np.array([r['test'] for r in rows]); tr = ~te
  w = fit_rel(X[tr], y[tr])
  print(f'{len(rows)} encodes ({tr.sum()} train / {te.sum()} test, {len({r["file"] for r in rows})} tiles), cli {src}')
  print('weights (Ir per unit): ' + ', '.join(f'{n} {v:.3g}' for n, v in zip(names, w) if v > 0))
  print('zero weight: ' + ', '.join(n for n, v in zip(names, w) if v == 0))
  e_tr = report('train', [r for r, m in zip(rows, tr) if m], X[tr] @ w, y[tr])
  rows_te = [r for r, m in zip(rows, te) if m]
  e_te = report('test ', rows_te, X[te] @ w, y[te])
  wall = fit_rel(X, y)                                 # final weights: every encode
  e_all = errs(X @ wall, y)
  print(f'all-data refit: R2 {e_all["r2"]:.4f}  median {e_all["median"]:.2f} %  p95 {e_all["p95"]:.2f} %')
  m = load_model() if os.path.exists(MODEL_PATH) else {}
  m.update(version=1, counters=names, note='bench/logcost.py; counters: tiny/src/av1_head.inc WK_FIELDS')
  m['native'] = dict(target='callgrind Ir of the -O2 native dev CLI (gcc), encode only (TINY_CG)', unit='instructions; cost_mi = sum / 1e6',
                     weights={n: float(f'{v:.6g}') for n, v in zip(names, wall)}, cli=src, n=len(rows),
                     test=dict(e_te, tier=breakdown(rows_te, X[te] @ w, y[te], lambda r: r['tier']),
                               layer=breakdown(rows_te, X[te] @ w, y[te], lambda r: r['provider'])), train=e_tr, all=e_all)
  json.dump(m, open(MODEL_PATH, 'w'), indent=1); print('wrote', MODEL_PATH)


# ---------------------------------------------------------------- wasm timing (quiet machine)
def busy():
  r = subprocess.run(['pgrep', '-af', BUSY], capture_output=True, text=True).stdout.strip().split('\n')
  # benchmark processes only: shells that merely mention a pattern (a wait loop grepping a log) do not count
  return [l for l in r if l and len(l.split()) > 1 and os.path.basename(l.split()[1]) not in ('bash', 'sh', 'pgrep', 'grep') and 'logcost' not in l]


def wait_quiet(per_core=1.5, poll=60):
  n = os.cpu_count() or 1; said = 0
  while True:
    b = busy(); l1 = os.getloadavg()[0]
    if not b and l1 < per_core * n: return l1
    if time.time() - said > 600: print(f'{time.strftime("%H:%M:%S")} waiting: load {l1:.2f}, busy {b[:1]}', file=sys.stderr); said = time.time()
    time.sleep(poll)


def stats_builds():
  import logdb as L
  path, _ = L.build_stats_wasm()
  return dict.fromkeys(TIER_SPEEDS, path)


def run_wasm(cfg, out):
  fd, p = tempfile.mkstemp(suffix='.json'); os.close(fd); json.dump(cfg, open(p, 'w'))
  with open(out, 'w') as f: subprocess.run(['node', os.path.join(HERE, 'logcost_wasm.mjs'), p], stdout=f, check=True)
  os.remove(p)
  return [json.loads(l) for l in open(out)]


def wasm_tiles(per_layer):
  out = []
  for p in C.PROVIDERS + C.CARTO_MORE + C.AERIAL:
    for t in C.subset(C.manifest(p), limit=per_layer):
      pth = os.path.join(C.RGBA_CACHE, C.tile_name(t) + '.rgba')
      if not os.path.exists(pth): C.load_rgba(t)
      out.append((t, pth))
  return out


def cmd_wasm(a):
  tiles = wasm_tiles(a.tiles_per_layer)
  st = stats_builds(); dist = os.path.join(HERE, '..', 'dist')
  mods = [dict(name=t, tier=t, speed=TIER_SPEEDS[t], wasm=os.path.join(dist, "tiny-wide.wasm")) for t in TIER_SPEEDS] + [dict(name=t + '-stats', tier=t, speed=TIER_SPEEDS[t], wasm=st[t]) for t in TIER_SPEEDS]
  out = os.path.join(log_dir(), 'wasm_time.jsonl'); rows = []
  chunk = a.chunk
  open(out + '.part', 'w').close()
  for i in range(0, len(tiles), chunk):         # load check between chunks of tiles
    l1 = wait_quiet(a.per_core)
    part = run_wasm(dict(tiles=[p for _, p in tiles[i:i + chunk]], qs=a.qs, rounds=a.rounds, modules=mods), out + '.tmp')
    for r in part: r['load1'] = l1
    rows += part
    with open(out + '.part', 'a') as f:
      for r in part: f.write(json.dumps(r) + '\n')
    print(f'{time.strftime("%H:%M:%S")} {min(i + chunk, len(tiles))}/{len(tiles)} tiles, load {os.getloadavg()[0]:.2f}', file=sys.stderr)
  os.replace(out + '.part', out); os.remove(out + '.tmp')
  analyse_wasm(out)


def analyse_wasm(path, write=True):
  rows = [json.loads(l) for l in open(path)]
  prov = {C.tile_name(t) + '.rgba': t['provider'] for t in C.manifest()}
  by = {}
  for r in rows: by.setdefault((r['tile'], r['tier'], r['q']), {})[r['name']] = r
  recs = []
  for (tile, tier, q), d in by.items():
    if tier not in d or tier + '-stats' not in d: continue
    dd, ss = d[tier], d[tier + '-stats']
    if dd['sha'] != ss['sha']: print('OUTPUT DIFFERS', tile, tier, q)
    work = dict(zip(ss['work_names'], ss['work']))
    recs.append(dict(tile=tile, provider=prov.get(os.path.basename(tile), '?'), tier=tier, q=q, work=work, det=ss['det'],
                     cpu=min(dd['cpu']), wall=min(dd['wall']), cpu_st=min(ss['cpu']), wall_st=min(ss['wall']),
                     cpu_med=float(np.median(dd['cpu']))))
  names = load_model()['counters']
  cost = np.array([predict(r['work']) for r in recs]); cpu = np.array([r['cpu'] for r in recs]); wall = np.array([r['wall'] for r in recs])
  print(f'{len(recs)} (tile, tier, q) cells, {len({r["tile"] for r in recs})} tiles; counters deterministic across rounds: {all(r["det"] for r in recs)}')
  for nm, t in (('cpu', cpu), ('wall', wall)):
    print(f'corr(cost_mi, wasm {nm} ms): pearson {np.corrcoef(cost, t)[0, 1]:.4f}  log-log {np.corrcoef(np.log(cost), np.log(t))[0, 1]:.4f}')
  ratio = cpu / cost; k = float(np.median(ratio))
  print(f'wasm cpu ms per Mi: median {k:.4f}; one-scale model |err| median {np.median(np.abs(ratio / k - 1)) * 100:.2f} %  p95 {np.percentile(np.abs(ratio / k - 1) * 100, 95):.2f} %')
  for key in ('tier', 'provider'):
    for v in sorted({r[key] for r in recs}):
      m = np.array([r[key] == v for r in recs])
      print(f'   {key:8s} {v:12s} ms/Mi median {np.median(ratio[m]):.4f} ({(np.median(ratio[m]) / k - 1) * 100:+5.1f} %)  spread p95 {np.percentile(np.abs(ratio[m] / np.median(ratio[m]) - 1) * 100, 95):.1f} %')
  ov = np.array([r['cpu_st'] / r['cpu'] for r in recs])
  print(f'stats build (decision stats + counters) vs dist, cpu: median {np.median(ov) * 100 - 100:+.2f} %  (per tier: ' +
        ', '.join(f'{t} {np.median(ov[[r["tier"] == t for r in recs]]) * 100 - 100:+.2f} %' for t in TIER_SPEEDS) + ')')
  # second model: wasm cpu ms from the counters directly (split by tile)
  X = np.array([[r['work'][n] for n in names] for r in recs], float)
  tiles = sorted({r['tile'] for r in recs}); test_t = {t for i, t in enumerate(sorted(tiles, key=lambda t: hashlib.sha256(t.encode()).hexdigest())) if i % 5 in (1, 3)}
  te = np.array([r['tile'] in test_t for r in recs]); tr = ~te
  w = fit_rel(X[tr], cpu[tr])
  e1 = errs(k * cost[te], cpu[te]); e2 = errs(X[te] @ w, cpu[te])
  print(f'test tiles ({te.sum()} cells): one scale x cost_mi: median {e1["median"]:.2f} %  p95 {e1["p95"]:.2f} %; own wasm weights: median {e2["median"]:.2f} %  p95 {e2["p95"]:.2f} %')
  rows_te = [r for r, m in zip(recs, te) if m]
  report('wasm weights, test', rows_te, X[te] @ w, cpu[te])
  wall_w = fit_rel(X, cpu); e_all = errs(X @ wall_w, cpu)
  if write:
    m = load_model()
    m['wasm_scale'] = dict(ms_per_mi=round(k, 5), test=e1, note='wasm cpu ms ~= ms_per_mi * cost_mi (dist modules, quiet machine)')
    m['wasm'] = dict(target='CPU ms (process.cpuUsage, best of rounds) of the dist wasm modules in Node ' + subprocess.run(['node', '--version'], capture_output=True, text=True).stdout.strip() +
                     ', quiet machine', unit='ms', weights={n: float(f'{v:.6g}') for n, v in zip(names, wall_w)}, n=len(recs),
                     test=dict(e2, tier=breakdown(rows_te, X[te] @ w, cpu[te], lambda r: r['tier']), layer=breakdown(rows_te, X[te] @ w, cpu[te], lambda r: r['provider'])),
                     all=e_all, corr_cost_cpu=round(float(np.corrcoef(cost, cpu)[0, 1]), 5), corr_cost_wall=round(float(np.corrcoef(cost, wall)[0, 1]), 5),
                     load1_max=max(r.get('load1', 0) for r in rows) if rows else None)
    json.dump(m, open(MODEL_PATH, 'w'), indent=1); print('wrote', MODEL_PATH)


def cmd_overhead(a):
  """Best tier: dist vs the stats build without the counters (--old) vs the stats build with them, interleaved."""
  tiles = wasm_tiles(a.tiles_per_layer)
  st = stats_builds()
  mods = [dict(name='dist', tier='best', speed=TIER_SPEEDS['best'], wasm=os.path.join(HERE, '..', 'dist', 'tiny-wide.wasm')), dict(name='stats-old', tier='best', speed=TIER_SPEEDS['best'], wasm=a.old), dict(name='stats-new', tier='best', speed=TIER_SPEEDS['best'], wasm=st['best'])]
  wait_quiet(a.per_core)
  rows = run_wasm(dict(tiles=[p for _, p in tiles], qs=a.qs, rounds=a.rounds, modules=mods), os.path.join(log_dir(), 'overhead.jsonl'))
  by = {}
  for r in rows: by.setdefault((r['tile'], r['q']), {})[r['name']] = r
  for base, other in (('dist', 'stats-old'), ('dist', 'stats-new'), ('stats-old', 'stats-new')):
    x = np.array([min(d[other]['cpu']) / min(d[base]['cpu']) for d in by.values()])
    same = all(d[base]['sha'] == d[other]['sha'] for d in by.values())
    print(f'{other} vs {base}: cpu median {np.median(x) * 100 - 100:+.2f} %  (IQR {np.percentile(x, 25) * 100 - 100:+.2f} .. {np.percentile(x, 75) * 100 - 100:+.2f} %)  output identical: {same}')


def main():
  ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
  sp = ap.add_subparsers(dest='cmd', required=True)
  c = sp.add_parser('calib'); c.add_argument('--per-layer', type=int, default=5); c.add_argument('--seed', type=int, default=1); c.add_argument('-j', '--jobs', type=int, default=2)
  sp.add_parser('fit')
  for n in ('wasm', 'overhead'):
    w = sp.add_parser(n); w.add_argument('--tiles-per-layer', type=int, default=5 if n == 'wasm' else 1); w.add_argument('--rounds', type=int, default=5)
    w.add_argument('--qs', type=lambda s: [int(x) for x in s.split(',')], default=[55, 70, 85]); w.add_argument('--per-core', type=float, default=1.5)
    w.add_argument('--chunk', type=int, default=10)
    if n == 'overhead': w.add_argument('--old', required=True, help='stats build of the source before the counters')
  sp.add_parser('analyse-wasm')
  a = ap.parse_args()
  if a.cmd == 'analyse-wasm': analyse_wasm(os.path.join(log_dir(), 'wasm_time.jsonl'))
  else: globals()['cmd_' + a.cmd](a)


if __name__ == '__main__':
  main()
