#!/usr/bin/env python3
"""Shared benchmark queue: one scheduler for every experiment on the machine, results cached per encode.

  bq.py run BIN TILES QUALITIES SPEEDS OUT.jsonl [--ir [--wasm MODULE]] [--files] [--measures] [--env K=V ...]
         [--who NAME]
      Scored encodes (bytes, psnr, work). --ir: also the modelled WASM time, the default for comparing speed: "ms" from
      time_model.json, out of instructions ("ir") and simulated misses ("code", "data", "branch"), independent of load.
      --wasm MODULE (benchmark build of the same source): then times a sample of the encodes against the reference encoder
      and warns when the model is off by more than the noise of those timings (time_model.py check; $BQ_HOME/reference.json).
      --measures: every row has all of measure.py's (opsnr, wpsnr, spsnr). Rows cached before these existed are encoded again.
      --files: keep the encoded files, named in "file", for three hours (only when you decode or inspect them).
  bq.py exec [--est SECONDS] [--who NAME] -- COMMAND ...     any other heavy command, on one core
  bq.py status
  bq.py drain          let running tasks finish, then restart the scheduler (after editing this file)

- Never more running tasks than idle cores: load from outside the queue is measured and subtracted.
- Shortest remaining batch first, in tasks of a few seconds, so a small run overtakes a long one between tasks.
  Jobs a caller submits within 10 s of each other are one batch: splitting work does not move it forward.
  While others wait, one caller gets at most half of the cores.
  Waiting lowers a job's rank value, so long jobs are not starved.
- An encode is keyed by (binary contents, TP_/TINY_ settings, tile contents, quality, speed): work already done
  or in progress for another caller is shared. The binary is copied at submission and may be rebuilt at once.
- Batches of two core-minutes or less go before everything else, together with those of --who main.
- Then callers named in $BQ_HOME/first, in that order.
- Jobs of --who main (what the user waits for) and batches older than 20 minutes go first, on half of the cores.
- With less than 1 GB of free disk nothing new starts (status says so).
- A job is dropped when its client exits. "ms" of a run without --ir is CPU time under load: not for comparisons.
BQ_HOME holds the state (required), BQ_CORES limits the cores.
"""
import collections, ctypes, fcntl, glob, hashlib, json, os, re, shutil, signal, subprocess, sys, time

HOME = os.environ['BQ_HOME']
SMALL = 120   # core-seconds
printed = lambda s: float('%.4f' % s)   # a setting as bench_driver prints it: the cache is looked up by that
CORES = int(os.environ.get('BQ_CORES', os.cpu_count()))
MIN_FREE, KEEP_SECONDS = 1 << 30, 3 * 3600
TASK_SECONDS, MAX_ITEMS, AGING = 8.0, {'run': 80, 'ir': 12}, 300.0
P = lambda *a: os.path.join(HOME, *a)
for d in ('jobs', 'done', 'bin', 'cache', 'out', 'tmp'): os.makedirs(P(d), exist_ok=True)

LIBC = ctypes.CDLL(None)
def die_with_parent(): LIBC.prctl(1, signal.SIGTERM)   # no orphans if the scheduler stops

def digest(path):
  with open(path, 'rb') as f: return hashlib.sha256(f.read()).hexdigest()[:16]

def write(path, text):
  with open(path + '.new', 'w') as f: f.write(text)
  os.replace(path + '.new', path)

def alive(pid):
  try: return open(f'/proc/{pid}/stat').read().rsplit(')', 1)[1].split()[0] != 'Z'
  except OSError: return False

# ---------------------------------------------------------------- one task: encode, score, report
def task(spec_path):
  import numpy as np
  import time_model
  from measure import measure_file
  spec = json.load(open(spec_path)); d = spec_path + '.d'; os.makedirs(d)
  open(d + '/list', 'w').write(''.join(f'{i} {p}\n' for i, p in spec['tiles']))
  bench = [spec['bin'], d + '/list', ','.join(map(str, spec['q'])), ','.join(map(str, spec['s'])), '1', d, '100']
  if spec['ir']: bench = ['valgrind', '--tool=callgrind', '--cache-sim=yes', '--branch-sim=yes', '--collect-atstart=no', '--toggle-collect=tavif_encode_tuned',
                          '--dump-after=tavif_encode_tuned', f'--callgrind-out-file={d}/cg.%p'] + bench
  r = subprocess.run(bench, env={**os.environ, **spec['env']}, capture_output=True, text=True)
  rows = [json.loads(l) for l in r.stdout.splitlines() if l.startswith('{')]
  want = len(spec['tiles']) * len(spec['q']) * len(spec['s'])
  if r.returncode or len(rows) != want: sys.exit(f'bench exit {r.returncode}, {len(rows)} of {want} encodes: {r.stderr[-800:]}')
  if spec['ir']:
    dumps = sorted(glob.glob(d + '/cg.*.*'), key=lambda p: int(p.rsplit('.', 1)[1]))[1:]   # first: the warm-up encode
    assert len(dumps) == len(rows), 'callgrind dumps do not match the encodes'
    for row, p in zip(rows, dumps):
      row.update(time_model.counts(open(p).read())); row['ms'] = time_model.ms(row)
  paths = dict(spec['tiles'])
  for row in rows:
    p, *size = paths[row['id']].split(' '); w, h = map(int, size[0].split('x')) if size else (256, 256)
    src = np.fromfile(p, np.uint8).reshape(h, w, 4)
    row.update(measure_file(row['file'], src, row.get('ss')))
    if spec['files']: keep = os.path.join(spec['out'], os.path.basename(row['file'])); os.replace(row['file'], keep); row['file'] = keep
    else: row['file'] = ''   # goes with the task's folder
  json.dump(rows, open(spec_path + '.result', 'w'))
  shutil.rmtree(d)

# ---------------------------------------------------------------- scheduler
def busy_jiffies():
  v = list(map(int, open('/proc/stat').readline().split()[1:9])); return sum(v) - v[3] - v[4]

class Cache:
  """Scored encodes per binary and settings, append-only on disk."""
  def __init__(self): self.data = {}
  def of(self, build):
    if build not in self.data:
      d = self.data[build] = {}
      if os.path.exists(P('cache', build)):
        whole, cut = [], False
        for l in open(P('cache', build), errors='replace'):
          try: self.put(d, json.loads(l)); whole.append(l)
          except (ValueError, KeyError, TypeError): cut = True   # a full disk cut this line off
        if len(whole) and (not whole[-1].endswith('\n') or cut): write(P('cache', build), ''.join(l.rstrip('\n') + '\n' for l in whole))
    return self.data[build]
  @staticmethod
  def put(d, r):
    k = (r['tile'], r['q'], r['s'])
    if k in d and 'wpsnr' in r and 'wpsnr' not in d[k]: d[k] = {**r, **d[k]}   # the same encode: its modelled time stays
    if k not in d or 'branch' in r or ('ir' in r and 'branch' not in d[k]): d[k] = {**d.get(k, {}), **r, 'file': r.get('file') or d.get(k, {}).get('file', '')}
    elif r.get('file'): d[k]['file'] = r['file']
  def add(self, build, rows):
    d = self.of(build)
    with open(P('cache', build), 'a') as f:
      for r in rows: self.put(d, r); f.write(json.dumps(r) + '\n')

def serve():
  lock = open(P('lock'), 'w')
  try: fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
  except OSError: return
  cache, jobs, running, inflight = Cache(), {}, {}, set()
  seconds = {'run': 0.12, 'ir': 5.0}   # per encode, learned
  external, last, serial, idle_since = 0.0, (time.time(), busy_jiffies(), 0.0), 0, time.time()
  tick = os.sysconf('SC_CLK_TCK'); tidied, full = 0.0, False
  looped = time.time()
  def missing(j):
    d = cache.of(j['build']); j['left'] = [k for k in j['left'] if not (k in d and ('wpsnr' in d[k] or not j.get('measures')) and (j['kind'] == 'run' or 'branch' in d[k]) and (not j.get('files') or os.path.exists(d[k].get('file') or '')))]
    return j['left']
  def finish(n, error=None, code=0):
    j = jobs.pop(n)
    if error is None and j['kind'] != 'exec':
      d = cache.of(j['build']); rows = [{**d[(t, q, printed(s))], 'id': i} for i, _, t in j['tiles'] for q in j['q'] for s in j['s']]
      write(j['dest'], ''.join(json.dumps(r) + '\n' for r in rows))
    write(P('done', n), json.dumps(dict(error=error, code=code)))
    try: os.remove(P('jobs', n))
    except OSError: pass
  while True:
    for n in sorted(os.listdir(P('jobs'))):
      if n in jobs or n.endswith('.new'): continue
      j = json.load(open(P('jobs', n))); jobs[n] = j; j['busy'] = 0
      if j['kind'] != 'exec': j['left'] = [(t, q, printed(s)) for _, _, t in j['tiles'] for q in j['q'] for s in j['s']]
    for pid, t in list(running.items()):
      if t['proc'].poll() is None: continue
      del running[pid]; ok = t['proc'].returncode == 0
      if t['job'] in jobs: jobs[t['job']]['busy'] -= 1
      if t['kind'] == 'exec':
        if t['job'] in jobs: finish(t['job'], code=t['proc'].returncode)
        continue
      inflight -= t['keys']
      if ok:
        ids = t['hash']; rows = json.load(open(t['spec'] + '.result'))
        for r in rows: r['tile'] = ids[r['id']]
        cache.add(t['build'], rows)
        k = t['kind']; seconds[k] += 0.2 * ((time.time() - t['start']) / len(rows) - seconds[k])
      else:
        error = open(t['spec'] + '.err').read()[-1500:]
        for n in [n for n, j in jobs.items() if j['kind'] != 'exec' and any((j['build'], j['kind'], *k) in t['keys'] for k in j['left'])]:
          finish(n, error=error)
      for f in glob.glob(t['spec'] + '*'): shutil.rmtree(f) if os.path.isdir(f) else os.remove(f)
    for n, j in list(jobs.items()):
      if not alive(j['pid']) and not j['busy']: finish(n, error='client exited'); os.remove(P('done', n)); continue
      if j['kind'] != 'exec' and not missing(j): finish(n)
    # Cores used by anything else: total busy time minus our own running tasks.
    drain = os.path.exists(P('drain'))
    if time.time() - tidied > 60:   # kept files go three hours after their last use; a nearly full disk stops new tasks
      tidied = time.time(); full = shutil.disk_usage(HOME).free < MIN_FREE
      for d in glob.glob(P('out', '*')):
        if tidied - os.stat(d).st_mtime > KEEP_SECONDS and not any(j.get('out') == d for j in jobs.values()): shutil.rmtree(d, ignore_errors=True)
    now = time.time(); own = last[2] + len(running) * (now - looped); looped = now   # real time: a pass takes longer with many jobs
    if now - last[0] >= 3:
      b = busy_jiffies(); external += 0.5 * (max(0.0, ((b - last[1]) / tick - own) / (now - last[0])) - external); last = (now, b, 0.0)
    else: last = (last[0], last[1], own)
    slots = max(1, CORES - int(external + 0.4))
    def remaining(j): return j['est'] if j['kind'] == 'exec' else seconds[j['kind']] * len(j['left'])
    def rank(j): return remaining(j) / (1 + (now - j['at']) / AGING)
    batches, newest = {}, {}   # batch id -> jobs; caller -> (batch id, last submission)
    for n, j in sorted(jobs.items()):
      b, at = newest.get(j['who'], (None, 0))
      if b is None or j['at'] - at > 10: b = n
      newest[j['who']] = (b, j['at']); batches.setdefault(b, []).append((n, j))
    try: ahead = open(P('first')).read().split()   # callers that go before everything else, in this order
    except OSError: ahead = []
    place = lambda b: ahead.index(b[0][1]['who']) if b[0][1]['who'] in ahead else len(ahead)
    first = lambda b: b[0][1]['who'] == 'main' or now - b[0][1]['at'] > 1200   # the user's own requests, and whatever waited 20 minutes, go first
    small = lambda b: sum(remaining(j) for _, j in b) <= SMALL   # a build or a quick check: somebody's next step waits for it
    batch_rank = lambda b: (b[0][1]['who'] != 'main' and not small(b), place(b), not first(b), sum(remaining(j) for _, j in b) / (1 + (now - b[0][1]['at']) / AGING))
    order = [x for b in sorted(batches.values(), key=batch_rank) for x in sorted(b, key=lambda x: rank(x[1])) if alive(x[1]['pid'])]   # nothing new for a caller that left
    load = lambda who: sum(j['busy'] for j in jobs.values() if j['who'] == who)
    # First pass: at most half of the cores per caller. Second: whatever is still free.
    for cap in ((slots + 1) // 2, slots):
     if drain or full: break
     for n, j in order:
      while len(running) < slots and load(j['who']) < cap:
        serial += 1; spec = P('tmp', f't{os.getpid()}_{serial}')
        if j['kind'] == 'exec':
          if j['busy']: break
          log = open(j['log'], 'w')
          try: p = subprocess.Popen(j['cmd'], cwd=j['cwd'], env=j['env'], stdout=log, stderr=subprocess.STDOUT, start_new_session=True, preexec_fn=die_with_parent)
          except OSError as e: print(f'cannot start: {e}', file=log, flush=True); finish(n, code=126); break   # the caller's mistake must not stop the queue
          running[p.pid] = dict(proc=p, kind='exec', job=n, start=now); j['busy'] = 1; break
        todo = collections.OrderedDict()   # tile -> {(q, s)} not done and not being done
        for t, q, s in j['left']:
          if (j['build'], j['kind'], t, q, s) not in inflight and (j['build'], 'ir', t, q, s) not in inflight: todo.setdefault(t, set()).add((q, s))
        if not todo: break
        limit = max(1, min(MAX_ITEMS[j['kind']], int(TASK_SECONDS / seconds[j['kind']])))
        head = next(iter(todo.values())); qs = sorted({q for q, _ in head}); ss = sorted({s for q, s in head if q == qs[0]}, reverse=True)
        qs = [q for q in qs if all((q, s) in head for s in ss)]
        if len(ss) > limit: ss = ss[:limit]
        qs = qs[:max(1, limit // len(ss))]; grid = {(q, s) for q in qs for s in ss}
        tiles = [t for t, v in todo.items() if grid <= v][:max(1, limit // len(grid))]
        where = {t: (i, p) for i, p, t in j['tiles']}
        json.dump(dict(bin=j['bin'], env=j['set'], ir=j['kind'] == 'ir', q=qs, s=ss, tiles=[where[t] for t in tiles], out=j['out'], files=bool(j.get('files'))), open(spec, 'w'))
        p = subprocess.Popen([sys.executable, os.path.abspath(__file__), '_task', spec], stdout=subprocess.DEVNULL, stderr=open(spec + '.err', 'w'), preexec_fn=die_with_parent,
                             env={**os.environ, 'OMP_NUM_THREADS': '1', 'OPENBLAS_NUM_THREADS': '1'})
        keys = {(j['build'], j['kind'], t, q, s) for t in tiles for q, s in grid}; inflight |= keys; j['busy'] += 1
        running[p.pid] = dict(proc=p, kind=j['kind'], job=n, start=now, spec=spec, keys=keys, build=j['build'], hash={where[t][0]: t for t in tiles})
    if drain and not running: os.remove(P('drain')); return
    write(P('status'), json.dumps(dict(slots=slots, external=round(external, 1), running=len(running), full=full, jobs=[
        dict(who=j['who'], kind=j['kind'], what=j['what'], tasks=j['busy'], left=round(remaining(j)), waited=round(now - j['at'])) for j in [j for _, j in order]])))
    time.sleep(0.2)

# ---------------------------------------------------------------- client
def submit(job):
  if job['kind'] != 'exec' and not job['tiles']: sys.exit('no tiles')
  n = f"{time.time():.3f}_{os.getpid()}"; job.update(pid=os.getpid(), at=time.time())
  if job['kind'] == 'exec': job['log'] = P('tmp', n + '.log')
  write(P('jobs', n), json.dumps(job))
  while not os.path.exists(P('done', n)):
    with open(P('lock'), 'a') as l:   # start the scheduler when none runs
      try: fcntl.flock(l, fcntl.LOCK_EX | fcntl.LOCK_NB); free = True
      except OSError: free = False
    if free: subprocess.Popen([sys.executable, os.path.abspath(__file__), '_serve'], stdin=subprocess.DEVNULL, stdout=open(P('serve.log'), 'a'),
                              stderr=subprocess.STDOUT, start_new_session=True); time.sleep(1)
    time.sleep(0.2)
  r = json.load(open(P('done', n))); os.remove(P('done', n))
  if job['kind'] == 'exec':
    shutil.copyfileobj(open(job['log']), sys.stdout); os.remove(job['log'])
  if r['error']: sys.exit('bq: ' + r['error'])
  if job.get('wasm') and not r['code']:
    import time_model
    time_model.check(job['dest'], job['wasm'], {i: p for i, p, _ in job['tiles']}, P('reference.json'))
  sys.exit(r['code'])

def option(args, name, value=True, many=False):
  found = []
  while name in args:
    i = args.index(name); args.pop(i); found.append(args.pop(i) if value else True)
  return found if many else (found[-1] if found else None)

def main():
  mode, args = (sys.argv[1] if len(sys.argv) > 1 else ''), sys.argv[2:]
  if mode == '_task': return task(args[0])
  if mode == '_serve': return serve()
  if mode == 'status':
    s = json.load(open(P('status'))); print(f"{s['running']} running, {s['slots']} slots, {s['external']} cores used outside the queue" + (', PAUSED: less than 1 GB of disk free' if s.get('full') else ''))
    for j in s['jobs']: print(f"  {j['who']:<12} {j['kind']:<4} {j['tasks']} running, ~{j['left']} core-s left, waited {j['waited']} s: {j['what']}")
    return
  if mode == 'drain': open(P('drain'), 'w').close(); return
  if mode == 'exec':
    cut = args.index('--'); opts, cmd = args[:cut], args[cut + 1:]
    est = float(option(opts, '--est') or 60); who = option(opts, '--who') or '-'
    if opts or not cmd: sys.exit(__doc__)
    submit(dict(kind='exec', cmd=cmd, cwd=os.getcwd(), env=dict(os.environ), est=est, who=who, what=' '.join(cmd)[:80]))
  if mode != 'run': sys.exit(__doc__)
  who, ir, sets = option(args, '--who') or '-', option(args, '--ir', False), option(args, '--env', many=True); files, measures = option(args, '--files', False), option(args, '--measures', False)
  wasm = option(args, '--wasm')
  if len(args) != 5 or (wasm and not ir): sys.exit(__doc__)
  binary, tiles, q, s, dest = args; h = digest(binary); keep = P('bin', h)
  if not os.path.exists(keep): shutil.copy(binary, f'{keep}.{os.getpid()}'); os.replace(f'{keep}.{os.getpid()}', keep)
  # Settings the encoder or bench might read count as part of the build, whether given or inherited.
  env = {k: v for k, v in os.environ.items() if k.startswith(('TP_', 'TINY_'))}; env.update(e.split('=', 1) for e in sets)
  build = h + ('_' + hashlib.sha256(json.dumps(sorted(env.items())).encode()).hexdigest()[:8] if env else '')
  if files: os.makedirs(P('out', build), exist_ok=True)
  rows = [l.split() for l in open(tiles) if l.strip()]
  submit(dict(kind='ir' if ir else 'run', bin=keep, build=build, set=env, out=P('out', build), dest=os.path.abspath(dest), who=who, wasm=wasm and os.path.abspath(wasm), files=files, measures=measures,
              what=f'{os.path.basename(binary)} {len(rows)} tiles q{q} s{s}', tiles=[(i, ' '.join([os.path.abspath(p), *size]), digest(p)) for i, p, *size in rows]   # size: WxH, 256x256 without
             ,
              q=[int(x) for x in q.split(',')], s=[printed(float(x)) for x in s.split(',')]))
main()
