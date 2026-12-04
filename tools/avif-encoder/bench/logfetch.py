#!/usr/bin/env python3
"""Polite streaming fetcher for the encode log: fetches planned tiles (logsample.py) into a small rolling buffer that
logrun.py --stream consumes (and deletes). Only the fetched bytes are kept, and only until logged; the log keeps
provider, z/x/y, URL, sha256, format, size, fetch date and the content features.

    python3 logfetch.py [--cap-mb 500] [--rate 1.5] [--per-host 2] [--providers ...] [--max N]
    python3 logfetch.py --refetch KEY [KEY ...]     # fetch a logged tile again; a changed sha256 = a new tile id

Politeness: per host at most --per-host concurrent requests (OpenTopoMap: 1) and at least 1/--rate s between request
starts (OpenTopoMap: 1 s); a generic User-Agent (fetch_tiles.UA); on 429 / 5xx / network errors exponential backoff
(Retry-After honoured, 30 s doubling to 15 min); a host is stopped after --max-errors consecutive errors. 404 / 204 /
empty answers mark the tile 'missing' (outside coverage). Fetching pauses while the buffer holds more than --cap-mb or
the disk has less than --min-free-gb free. Request counts per host are kept in the hosts table.
"""
import argparse, collections, datetime, hashlib, io, os, sys, threading, time, urllib.error, urllib.request
import numpy as np
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import logdb as L
from fetch_tiles import UA
import fetch_more as FM

BUFFER = os.path.join(L.LOG_DIR, 'buffer')
HOST_SCHEMA = '''CREATE TABLE IF NOT EXISTS hosts (host TEXT PRIMARY KEY, requests INT DEFAULT 0, ok INT DEFAULT 0, missing INT DEFAULT 0,
  errors INT DEFAULT 0, backoffs INT DEFAULT 0, bytes INT DEFAULT 0, stopped INT DEFAULT 0, last_error TEXT, updated TEXT)'''
SLOW = {'tile.opentopomap.org': (1.0, 1)}      # host: (requests / s, concurrency)


def buffer_bytes():
  n = 0
  for dp, _, fs in os.walk(BUFFER):
    for f in fs:
      try: n += os.path.getsize(os.path.join(dp, f))
      except OSError: pass
  return n


def free_gb(p):
  s = os.statvfs(p); return s.f_bavail * s.f_frsize / 1e9


class Host:
  def __init__(self, name, rate, conc, max_err):
    self.name, self.interval, self.max_err = name, 1.0 / rate, max_err
    self.sem = threading.Semaphore(conc); self.lock = threading.Lock(); self.next_t = 0.0
    self.consec = 0; self.backoff = 0.0; self.stopped = False
    self.c = collections.Counter()

  def get(self, url):
    """-> (status, data, content_type). Rate-limited, backoff on 429 / 5xx / network errors."""
    while True:
      if self.stopped: return 'stopped', None, None
      with self.sem:
        with self.lock:
          wait = max(0.0, self.next_t - time.time()); self.next_t = max(time.time(), self.next_t) + self.interval
        if wait: time.sleep(wait)
        self.c['requests'] += 1
        try:
          req = urllib.request.Request(url, headers={'User-Agent': UA})
          with urllib.request.urlopen(req, timeout=40) as r:
            data, ct, code = r.read(), r.headers.get('Content-Type', ''), r.status
          if code == 204 or not data: self.c['missing'] += 1; self.consec = 0; return 'missing', None, None
          self.c['ok'] += 1; self.c['bytes'] += len(data); self.consec = 0; self.backoff = 0.0
          return 'ok', data, ct
        except urllib.error.HTTPError as e:
          if e.code in (404, 400, 410):
            self.c['missing'] += 1; self.consec = 0; return 'missing', None, None
          retry = e.headers.get('Retry-After') if e.headers else None
          err = f'HTTP {e.code}'
        except Exception as e:  # noqa: BLE001 - network errors
          retry, err = None, f'{type(e).__name__}: {e}'[:200]
      self.c['errors'] += 1; self.consec += 1; self.c['last_error'] = err
      if self.consec >= self.max_err:
        self.stopped = True; print(f'{self.name}: stopped after {self.consec} consecutive errors ({err})', file=sys.stderr, flush=True)
        return 'stopped', None, None
      self.backoff = min(900.0, max(30.0, self.backoff * 2))
      try: self.backoff = max(self.backoff, float(retry))
      except (TypeError, ValueError): pass
      self.c['backoffs'] += 1
      print(f'{self.name}: {err}, backing off {self.backoff:.0f} s', file=sys.stderr, flush=True)
      with self.lock: self.next_t = max(self.next_t, time.time() + self.backoff)


class Elev:
  """Mapterhorn elevation sources for steep-app tiles (small in-memory LRU, nothing on disk)."""
  def __init__(self, host): self.host, self.cache, self.lock = host, collections.OrderedDict(), threading.Lock()

  def get(self, z, x, y):
    k = (z, x, y)
    with self.lock:
      if k in self.cache: self.cache.move_to_end(k); return self.cache[k]
    st, data, _ = self.host.get(FM.MH.format(z=z, x=x, y=y))
    if st != 'ok': return None
    from PIL import Image
    e = np.asarray(Image.open(io.BytesIO(data)).convert('RGB')).astype(np.float64)
    elev = (e[..., 0] * 256 + e[..., 1] + e[..., 2] / 256 - 32768).astype(np.float32)
    with self.lock:
      self.cache[k] = elev
      while len(self.cache) > 48: self.cache.popitem(last=False)
    return elev

  def tile256(self, z1, i, j):
    """elevation of the 256-tile (i, j) at zoom z1 (a quadrant of a Mapterhorn 512 tile at z1 - 1)."""
    m = self.get(z1 - 1, i >> 1, j >> 1)
    if m is None: return None
    return m[(j & 1) * 256:(j & 1) * 256 + 256, (i & 1) * 256:(i & 1) * 256 + 256]


def steep_png(elev, z, x, y):
  ts = [elev.tile256(z, x + dx, y + dy) for dx, dy in ((0, 0), (-1, 0), (1, 0), (0, -1), (0, 1))]
  if any(t is None for t in ts): return None
  from PIL import Image
  rgba = FM.render_slope(ts, z, y)
  b = io.BytesIO(); Image.fromarray(rgba, 'RGBA').save(b, 'PNG'); return b.getvalue()


def store(db, dblock, r, data, url):
  """Write the bytes into the buffer and register the tile (features from the decoded image)."""
  sha = hashlib.sha256(data).hexdigest(); fmt = L.sniff(data)
  rgba = L.decode_rgba(data)                         # raises on a bad / non-256 tile
  tid = L.tile_id(r['provider'], r['z'], r['x'], r['y'], sha)
  path = os.path.join(BUFFER, r['key'].replace('/', '_') + '.' + {'jpeg': 'jpg'}.get(fmt, fmt))
  open(path, 'wb').write(data)
  row = dict(tile_id=tid, provider=r['provider'], z=r['z'], x=r['x'], y=r['y'], terrain=r['terrain'], region=r['region'], stratum=r['stratum'],
             holdout=r['holdout'], holdout_kind=r['holdout_kind'], subsets=r['subsets'], origin='stream', file=path, service=SERVICES.get(r['provider']),
             url=url, src_format=fmt, src_bytes=len(data), sha256=sha, fetch_date=L.now())
  feats = L.features(rgba)
  with dblock:
    if not db.execute('SELECT 1 FROM tiles WHERE tile_id=?', (tid,)).fetchone():
      row = dict(row, **feats, layer_class=L.C.kind(r['provider']))
      db.execute(f'INSERT INTO tiles ({",".join(row)}) VALUES ({",".join("?" * len(row))})', list(row.values()))
    else: db.execute('UPDATE tiles SET file=? WHERE tile_id=?', (path, tid))
    db.execute("UPDATE plan SET status='fetched', tile_id=?, updated=? WHERE key=?", (tid, L.now(), r['key'])); db.commit()
  return tid


SERVICES = {}


class Bucket:
  """Token bucket: `rate` tokens/s up to `cap`; take() blocks until a token is available."""
  def __init__(self, rate, cap): self.rate, self.cap, self.tokens, self.t, self.lock = rate, cap, 1.0, time.time(), threading.Lock()
  def set_rate(self, r):
    with self.lock: self._fill(); self.rate = r
  def _fill(self):
    now = time.time(); self.tokens = min(self.cap, self.tokens + (now - self.t) * self.rate); self.t = now
  def take(self, stop):
    while not stop.is_set():
      with self.lock:
        self._fill()
        if self.tokens >= 1: self.tokens -= 1; return True
        wait = (1 - self.tokens) / self.rate
      time.sleep(min(wait, 5))
    return False


def main():
  ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
  ap.add_argument('--db', default=L.DB_PATH); ap.add_argument('--cap-mb', type=float, default=500); ap.add_argument('--min-free-gb', type=float, default=3)
  ap.add_argument('--rate', type=float, default=1.5); ap.add_argument('--per-host', type=int, default=2); ap.add_argument('--max-errors', type=int, default=10)
  ap.add_argument('--providers'); ap.add_argument('--max', type=int); ap.add_argument('--refetch', nargs='*')
  ap.add_argument('--only', choices=['all', 'a', 'bc'], default='all', help="a: tiles in phase a only; bc: tiles in phase b or c")
  ap.add_argument('--match', type=float, default=1.15, help='token bucket: fetch rate = this x the logger\'s measured tile throughput (0 = off)')
  ap.add_argument('--burst', type=int, default=60, help='token bucket capacity (tiles)')
  ap.add_argument('--lead', type=int, default=150, help='at most this many fetched tiles waiting to be logged')
  ap.add_argument('--start-rate', type=float, default=1.0, help='tiles/s until the logger\'s throughput has been measured')
  a = ap.parse_args()
  os.makedirs(BUFFER, exist_ok=True); SERVICES.update(L.services())
  db = L.connect(a.db); db.execute(HOST_SCHEMA); db.commit(); dblock = threading.Lock()
  db.execute("UPDATE plan SET status='planned' WHERE status='fetching'"); db.commit()
  hosts = {}
  def host(h):
    if h not in hosts:
      rate, conc = SLOW.get(h, (a.rate, a.per_host)); hosts[h] = Host(h, rate, conc, a.max_errors)
      row = db.execute('SELECT stopped FROM hosts WHERE host=?', (h,)).fetchone()
    return hosts[h]
  elev = Elev(host('tiles.mapterhorn.com'))
  cols = ['key', 'provider', 'z', 'x', 'y', 'terrain', 'region', 'stratum', 'holdout', 'holdout_kind', 'subsets', 'url', 'host', 'status', 'tile_id']

  def flush_hosts():
    with dblock:
      for h, o in hosts.items():
        c = o.c; db.execute('INSERT OR IGNORE INTO hosts (host) VALUES (?)', (h,))
        db.execute('UPDATE hosts SET requests=requests+?, ok=ok+?, missing=missing+?, errors=errors+?, backoffs=backoffs+?, bytes=bytes+?, stopped=?, last_error=coalesce(?, last_error), updated=? WHERE host=?',
                   (c['requests'], c['ok'], c['missing'], c['errors'], c['backoffs'], c['bytes'], int(o.stopped), c.get('last_error'), L.now(), h))
        o.c = collections.Counter()
      db.commit()

  if a.refetch is not None:
    for key in a.refetch:
      r = dict(zip(cols, db.execute(f'SELECT {",".join(cols)} FROM plan WHERE key=?', (key,)).fetchone()))
      st, data, _ = (('ok', steep_png(elev, r['z'], r['x'], r['y']), None) if r['provider'] == 'steep-app' else host(r['host']).get(r['url']))
      if st != 'ok' or not data: print(key, st); continue
      sha = hashlib.sha256(data).hexdigest(); new = L.tile_id(r['provider'], r['z'], r['x'], r['y'], sha)
      if r['tile_id'] and new != r['tile_id']:
        db.execute('INSERT INTO refetch VALUES (?,?,?,?)', (key, r['tile_id'], new, L.now())); print(key, 'CHANGED', r['tile_id'], '->', new)
      else: print(key, 'unchanged')
      store(db, dblock, r, data, r['url'])
    flush_hosts(); return

  q = collections.deque(); qlock = threading.Lock(); stop = threading.Event(); n_done = collections.Counter()
  where = "status='planned'" + {'all': '', 'a': " AND subsets='a'", 'bc': " AND subsets!='a'"}[a.only] + (" AND provider IN (%s)" % ','.join(f"'{p}'" for p in a.providers.split(',')) if a.providers else '')
  # phase b/c tiles first (progressive logging: their runner is the priority and they are only ~9% of the plan, so in plain
  # seq order they arrive slower than it consumes them); the per-group lead still keeps the phase-a runner fed
  todo = [dict(zip(cols, r)) for r in db.execute(f'SELECT {",".join(cols)} FROM plan WHERE {where} ORDER BY subsets=\'a\', seq')]
  if a.max: todo = todo[:a.max]
  print(f'{len(todo)} tiles to fetch; buffer {buffer_bytes() / 1e6:.0f} MB, free {free_gb(BUFFER):.1f} GB', file=sys.stderr, flush=True)
  per_host = collections.defaultdict(collections.deque)
  for r in todo: per_host['tiles.mapterhorn.com' if r['provider'] == 'steep-app' else r['host']].append(r)

  # Token bucket in front of every host: tiles are fetched no faster than the logger consumes them (its measured throughput
  # x --match, over the last --window s), so requests to the map servers are spread over the whole run instead of front-loaded.
  GROUPS = {'a': ("'a'",), 'bc': ("'a,b'", "'a,b,c'")}
  group = lambda subsets: 'a' if subsets == 'a' else 'bc'
  def waiting(g): return db.execute("SELECT count(*) FROM plan WHERE status='fetched' AND subsets IN (%s)" % ','.join(GROUPS[g])).fetchone()[0]
  bucket = Bucket(a.start_rate, a.burst) if a.match > 0 else None
  def pace():
    done = lambda: db.execute("SELECT count(*) FROM plan WHERE status IN ('done', 'missing', 'failed')").fetchone()[0]
    hist = collections.deque()
    while not stop.is_set():
      with dblock: hist.append((time.time(), done()))
      while hist[-1][0] - hist[0][0] > 300: hist.popleft()
      if hist[-1][0] - hist[0][0] >= 60:
        r = max(0.02, a.match * (hist[-1][1] - hist[0][1]) / (hist[-1][0] - hist[0][0]))
        with dblock: low = min(waiting(g) for g in GROUPS)
        bucket.set_rate(max(r, a.start_rate) if low < a.lead // 4 else r)   # a starved runner (one group nearly empty) is never held back
      time.sleep(20)
  if bucket: threading.Thread(target=pace, daemon=True).start()

  def room(g):
    # the --lead limit applies per runner group (phase-a-only tiles vs phase b/c tiles), so one runner's backlog never starves the other
    while not stop.is_set():
      with dblock: w = waiting(g)
      if buffer_bytes() < a.cap_mb * 1e6 and free_gb(BUFFER) > a.min_free_gb and w < a.lead:
        if not bucket or bucket.take(stop): return True
      else: return None   # this group is full: caller tries another tile
    return False

  def worker(hname):
    hq, h = per_host[hname], host(hname)
    while not stop.is_set():
      with dblock: full = {g for g in GROUPS if waiting(g) >= a.lead}
      with qlock:
        if not hq or h.stopped: return
        # the first queued tile whose runner group still has room (a full group's tiles keep their place, so the other
        # group is never stuck behind thousands of them)
        i = next((k for k, x in enumerate(hq) if group(x['subsets']) not in full), None)
        if i is None: r = None
        else: r = hq[i]; del hq[i]
      if r is None: time.sleep(2); continue
      ok = room(group(r['subsets']))
      if ok is None:                       # its group filled up meanwhile: put it back in front, try again shortly
        with qlock: hq.appendleft(r)
        time.sleep(2); continue
      if not ok: return
      try:
        if r['provider'] == 'steep-app': st, data = ('ok', steep_png(elev, r['z'], r['x'], r['y'])); st = st if data else 'missing'
        else: st, data, _ = h.get(r['url'])
        if st == 'ok': store(db, dblock, r, data, r['url'])
        elif st == 'missing':
          with dblock: db.execute("UPDATE plan SET status='missing', updated=? WHERE key=?", (L.now(), r['key'])); db.commit()
        else:
          with qlock: hq.appendleft(r)
          return
        n_done[st] += 1
      except Exception as e:  # noqa: BLE001 - bad image etc.
        n_done['failed'] += 1
        with dblock: db.execute("UPDATE plan SET status='failed', error=?, attempts=attempts+1, updated=? WHERE key=?", (str(e)[:200], L.now(), r['key'])); db.commit()

  threads = []
  for hname in per_host:
    conc = SLOW.get(hname, (a.rate, a.per_host))[1] if hname != 'tiles.mapterhorn.com' else 1
    for _ in range(conc):
      t = threading.Thread(target=worker, args=(hname,), daemon=True); t.start(); threads.append(t)
  t0 = time.time()
  try:
    while any(t.is_alive() for t in threads):
      time.sleep(30); flush_hosts()
      print(f'{time.strftime("%H:%M:%S")} fetched {dict(n_done)}; bucket {bucket.rate if bucket else 0:.2f} tiles/s; buffer {buffer_bytes() / 1e6:.0f} MB; free {free_gb(BUFFER):.1f} GB; {time.time() - t0:.0f} s', file=sys.stderr, flush=True)
  except KeyboardInterrupt:
    stop.set()
  flush_hosts()
  for h, rq, ok, mi, er, bo, by, sp in db.execute('SELECT host, requests, ok, missing, errors, backoffs, bytes, stopped FROM hosts ORDER BY requests DESC'):
    print(f'{h}: {rq} requests, {ok} ok, {mi} missing, {er} errors, {bo} backoffs, {by / 1e6:.1f} MB{" STOPPED" if sp else ""}', file=sys.stderr)


if __name__ == '__main__':
  main()
