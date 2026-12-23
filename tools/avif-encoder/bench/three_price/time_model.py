"""WASM milliseconds of an encode from counts that do not depend on the machine's load.
usage: time_model.py fit   ROWS.jsonl=MODULE.wasm ... TILES       writes time_model.json
       time_model.py check ROWS.jsonl MODULE.wasm TILES REFERENCE.json

ms = a * instructions + b * code cache misses + c * data cache misses + d * mispredicted branches, counted by callgrind on the
native build of the WASM SIMD paths (the "ir" rows of bq.py --ir). Instructions alone put our encoder 12 % too low against
1b314b1; with the misses the two agree within 1 %.
check: times a sample of the encodes and as many of the reference encoder in one interleaved run, so load and clock cancel.
The error is the encoder's measured over modelled time against the reference's. Its interval comes from both the spread of
the repeats and that of the tiles; the model needs a refit when the interval excludes 0 by more than TOLERANCE.
REFERENCE.json: {"rows": ROWS.jsonl, "wasm": MODULE.wasm, "tiles": TILES}.
"""
import collections, json, math, os, re, subprocess, sys, tempfile
HERE = os.path.dirname(os.path.abspath(__file__))
TERMS = 'ir', 'code', 'data', 'branch'
MODEL = os.path.join(HERE, 'time_model.json')
SAMPLE, ROUNDS, TOLERANCE = 16, 9, 0.02

def counts(dump):
  events = re.search(r'^events: (.*)', dump, re.M)[1].split(); values = [int(v) for v in re.search(r'^(?:summary|totals): (.*)', dump, re.M)[1].split()]
  c = collections.Counter(dict(zip(events, values)))
  return dict(ir=c['Ir'], code=c['I1mr'], data=c['D1mr'] + c['D1mw'], branch=c['Bcm'] + c['Bim'])
def ms(row, model=None):
  model = model or json.load(open(MODEL)); return sum(model['ns'][t] * row[t] for t in TERMS) / 1e6
def tiles_of(path): return dict(l.split()[:2] for l in open(path) if l.strip())
def measure(encodes, rounds=ROUNDS):   # [(wasm, path, q, s)]
  with tempfile.NamedTemporaryFile('w', suffix='.json') as f:
    json.dump([dict(wasm=os.path.abspath(w), path=p, q=q, s=s, effort='TP_EFFORT' in os.environ, both=float(os.environ['TP_WITH_EFFORT']) if 'TP_WITH_EFFORT' in os.environ else None) for w, p, q, s in encodes], f); f.flush()
    return json.loads(subprocess.run(['node', os.path.join(HERE, 'time_encodes.mjs'), f.name, str(rounds)], check=True, capture_output=True, text=True).stdout)

def fit(sets, tiles):
  import numpy as np
  from scipy.optimize import nnls
  rows = [(k, r) for k, (p, _) in enumerate(sets) for r in map(json.loads, open(p))]
  t = np.array([min(v) for v in measure([(sets[k][1], tiles[r['id']], r['q'], r['s']) for k, r in rows])])
  X = np.array([[r[n] / 1e6 for n in TERMS] for _, r in rows]); who = np.array([k for k, _ in rows]); ids = np.array([r['id'] for _, r in rows])
  solve = lambda m: nnls(X[m] / t[m, None], np.ones(m.sum()))[0]
  out = np.zeros(len(t))
  for i in set(ids): m = ids != i; out[~m] = np.log(t[~m] / (X[~m] @ solve(m)))
  ns = solve(np.ones(len(t), bool)); print(f'{len(t)} encodes, error of tiles left out {100 * out.std():.1f} %,', 'mean per encoder', [f'{100 * out[who == k].mean():+.1f} %' for k in range(len(sets))])
  json.dump(dict(ns={n: round(float(v), 4) for n, v in zip(TERMS, ns)}, fitted_on=len(t), error=round(float(out.std()), 3)), open(MODEL, 'w'), indent=1); print(open(MODEL).read())

def check(rows, wasm, tiles, reference):
  import numpy as np
  if not os.path.exists(reference): print('time model not checked: no', reference); return
  ref = json.load(open(reference)); rng = np.random.default_rng(1)
  def pick(path):
    r = [json.loads(l) for l in open(path)]; return [r[i] for i in sorted(rng.permutation(len(r))[:SAMPLE])]
  mine, theirs, their_tiles = pick(rows), pick(ref['rows']), tiles_of(ref['tiles'])
  times = measure([(wasm, tiles[r['id']], r['q'], r['s']) for r in mine] + [(ref['wasm'], their_tiles[r['id']], r['q'], r['s']) for r in theirs])
  log = np.array([np.log(np.array(t) / ms(r)) for t, r in zip(times, mine + theirs)]); a, b = log[:len(mine)], log[len(mine):]
  def error(a, b): return np.median(a, 1).mean() - np.median(b, 1).mean()
  def draw(x): return x[rng.integers(len(x), size=len(x))][:, rng.integers(x.shape[1], size=x.shape[1])]
  low, high = np.percentile([error(draw(a), draw(b)) for _ in range(2000)], [2.5, 97.5]); e = error(a, b)
  off = low > TOLERANCE or high < -TOLERANCE
  print(f'time model: measured {100 * e:+.1f} % against modelled (95 % interval {100 * low:+.1f} to {100 * high:+.1f} %, {len(mine)} encodes)' +
        ('  WARNING: outside the noise, refit time_model.json' if off else '  ok'))
  return off

if __name__ == '__main__':
  mode, a = (sys.argv + [''])[1], sys.argv[2:]
  if mode == 'fit' and len(a) > 1: fit([x.split('=') for x in a[:-1]], tiles_of(a[-1]))
  elif mode == 'check' and len(a) == 4: sys.exit(bool(check(a[0], a[1], tiles_of(a[2]), a[3])))
  else: sys.exit(__doc__)
