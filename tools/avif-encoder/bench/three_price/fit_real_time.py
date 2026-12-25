#!/usr/bin/env python3
"""Check, and refit, the prices of the three-price encoder's work against real WASM time.
usage: fit_real_time.py ENCODER_DIR MODULE.wasm TILES [--rounds 4] [--settings 1,.95,.9,.8,.65,.5,.25,0] [--qualities 10,20,35,60,90] [--write]

MODULE.wasm: the three-price module built from ENCODER_DIR (its tiny/build.sh).
TILES: lines "id path [WxH]", raw RGBA. Take every layer, and film crops, smooth ones and larger ones than 256x256 among them:
without those the prices of a frame's pixels and of large blocks cannot be told apart. At least 80 pictures.
Every picture is timed at every setting and quality, in 4:4:4 and in 4:2:0, in rounds that visit all jobs in a scattered order;
its fastest round counts. The same encodes in an instrumented native build give the counts: those of WK (av1_head.inc) and those
charged outside it (EXTRA below; what else is charged counts as one kind). The fit is least squares on relative error; each price stays between half and twice today's and
is drawn towards it, as many counts rise and fall together: a free fit gives prices that hold for these encodes only.
Printed: how far counted work is off by setting, quality and kind of picture, today and with the new prices, each picture
predicted by a fit that has not seen its fifth of the pictures; then the new prices. One unit stays the same time (NS), so
settings and prices keep their meaning. --write changes three_price_work.inc and rank.inc; the other charges are printed, to be
edited by hand. Run it alone on the machine. After a change of prices the forecasts of work follow: fit_split.py, fit_trial_work.py,
the units of the leaf, rectangle and further trials, then settings_curve.py.
"""
import argparse, collections, json, os, re, shutil, subprocess, sys, tempfile, zlib
from concurrent.futures import ThreadPoolExecutor
import numpy as np
from scipy.optimize import lsq_linear
NS = 10.57   # of a unit, on the machine the prices were first fitted on: only its ratio to this machine matters, see SCALE
a = argparse.ArgumentParser(); a.add_argument('dir'); a.add_argument('wasm'); a.add_argument('tiles'); a.add_argument('--rounds', type=int, default=4); a.add_argument('--write', action='store_true')
a.add_argument('--settings', default='1,.95,.9,.8,.65,.5,.25,0'); a.add_argument('--qualities', default='10,20,35,60,90'); a.add_argument('--tmp'); a = a.parse_args()
here = os.path.dirname(os.path.abspath(__file__)); root = os.path.abspath(a.dir); src = root + '/tiny/src/'
settings, qualities = a.settings.split(','), a.qualities.split(','); tmp = tempfile.mkdtemp(prefix='realtime', dir=a.tmp)

# Charged outside WK: name, file, a pattern (the statement that charges), what to count there.
EXTRA = [('rank_call', 'rank.inc', r'  tp_work \+= uint64_t\(small[^\n]*', '1'), ('rank_px', 'rank.inc', None, 'small ? 0 : w * h'), ('rank_small', 'rank.inc', None, 'small ? w * h : 0'),
  ('rect_try', 'rect_tx.inc', r'    rect_work\(\d+ \+ \(b\.w \* b\.h[^\n]*', '1'), ('rect_try_px', 'rect_tx.inc', None, 'b.w * b.h'),
  ('rect_pal', 'rect.inc', r'  rect_work\([^\n]*40 \+ b\.w \* b\.h[^\n]*', '40 + b.w * b.h')]
names = [e[0] for e in EXTRA] + ['restore']
def instrument():
  d = tmp + '/tree'; shutil.copytree(root, d, ignore=shutil.ignore_patterns('*.wasm', '__pycache__', 'results')); t = d + '/tiny/src/'
  def edit(f, change):
    s = open(t + f).read(); n = change(s)
    if n == s: sys.exit(f + ': pattern not found')
    open(t + f, 'w').write(n)
  edit('av1_head.inc', lambda s: s.replace('static uint64_t tiny_wk_prof[WKP_N];', f'static uint64_t tiny_wk_prof[2 * WKP_N + {len(names)}]; static int in_exact;').replace('tiny_wk_prof[WKP_##f] +=', 'tiny_wk_prof[WKP_##f + in_exact * WKP_N] +='))
  edit('body1.inc', lambda s: s.replace('return WKP_N;', f'return 2 * WKP_N + {len(names)};'))
  edit('body5.inc', lambda s: s.replace('  alpha_exact = true;\n', '  in_exact = alpha && tiny_exact(quality);\n  alpha_exact = true;\n', 1))
  add = collections.OrderedDict()
  for i, (_, f, pattern, count) in enumerate(EXTRA):
    if pattern: last = pattern; add[f, pattern] = []
    add[f, last].append((i, count))
  for (f, pattern), counts in add.items():
    def put(m): return m[0].split('//')[0] + ' ' + ' '.join(f'tiny_wk_prof[2 * WKP_N + {i}] += uint64_t({c});' for i, c in counts)
    edit(f, lambda s: re.sub(pattern, put, s))
  edit('restore.inc', lambda s: re.sub(r'(void spend\(int units\) \{)', rf'\1 tiny_wk_prof[2 * WKP_N + {len(names) - 1}] += uint64_t(units);', s))
  p = d + '/bench/three_price/bench_driver.cpp'; s = open(p).read(); before, after = '      if (tiny_bench_cold_start) tiny_bench_cold_start();\n', '    printf(",\\"work\\":%.1f", tiny_tp_last_work());'
  if s.count(before) != 1 or s.count(after) != 1: sys.exit('bench_driver.cpp has changed')
  s = s.replace(before, before + '      memset(tiny_wk_profile(), 0, sizeof(uint64_t) * tiny_wk_profile_count());\n')
  open(p, 'w').write(s.replace(after, '    printf(",\\"wk\\":["); for (int i = 0; i < tiny_wk_profile_count(); ++i) printf("%s%lld", i ? "," : "", (long long)tiny_wk_profile()[i]); printf("]");\n' + after))
  subprocess.run(['sh', d + '/tiny/build_av1.sh'], check=True, stdout=subprocess.DEVNULL)
  subprocess.run(['clang++', '-O2', '-std=gnu++17', '-Wno-everything', '-fno-exceptions', '-fno-rtti', '-DTINY_BENCH', '-DTINY_THREE_PRICE', '-DTINY_WK_PROFILE', '-I', t, '-x', 'c++', t + 'av1.c', t + 'tavif.c', p, '-lm', '-o', tmp + '/driver'], check=True)

def count(job):
  s, m = job; r = subprocess.run([tmp + '/driver', a.tiles, ','.join(qualities), s, '1', tmp + '/out', '100'], capture_output=True, text=True, env={**os.environ, 'TP_WITH_EFFORT': s, 'TP_SUBSAMPLE': ('444', '420')[m]})
  if r.returncode: sys.exit('the instrumented driver failed: ' + r.stderr[-300:])
  return [((x['id'], x['q'], float(x['s']), m), x['wk'], x['work']) for x in map(json.loads, (l for l in r.stdout.splitlines() if l[0] == '{'))]
TIMER = '''import {readFileSync, writeFileSync} from 'node:fs'
const [, , qs, wasm, list, rounds, out] = process.argv, {encode} = await import(qs), jobs = JSON.parse(readFileSync(list, 'utf8')), files = {}
const x = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(wasm)), {}).exports, ms = jobs.map(() => 1e9)
let step = 7919; while (jobs.length % step === 0) step += 2
for (let r = -1; r < +rounds; ++r) for (let k = 0; k < jobs.length; ++k) {
  const j = (k * step + 13 * (r + 2)) % jobs.length, [path, w, h, q, s, m] = jobs[j], n = w * h * 4
  if (r < 0 && s < .5) continue   // the first round only warms up
  const input = x.fm_alloc(n); new Uint8Array(x.memory.buffer, input, n).set(files[path] ??= readFileSync(path))
  x.fm_grey_mono(1); x.fm_effort(s, 0); x.fm_subsample(m ? 2 : 0)
  const t = process.hrtime.bigint(); if (encode(x, input, w, h, q, 100, s) <= 0) throw new Error('failed')
  if (r >= 0) ms[j] = Math.min(ms[j], Number(process.hrtime.bigint() - t) / 1e6); x.fm_dealloc(input); x.fm_release()
}
writeFileSync(out, JSON.stringify(ms))'''

os.makedirs(tmp + '/out'); instrument()
with ThreadPoolExecutor() as pool: rows = [r for part in pool.map(count, [(s, m) for s in settings for m in (0, 1)]) for r in part]
pictures = {}
for l in open(a.tiles):
  i, path, *z = l.split(); pictures[i] = [os.path.abspath(path), *(map(int, z[0].split('x')) if z else (256, 256))]
json.dump([[*pictures[k[0]], k[1], k[2], k[3]] for k, _, _ in rows], open(tmp + '/jobs', 'w')); open(tmp + '/timer.mjs', 'w').write(TIMER)
subprocess.run(['node', tmp + '/timer.mjs', root + '/bench/quality_scale.mjs', os.path.abspath(a.wasm), tmp + '/jobs', str(a.rounds), tmp + '/ms'], check=True)

text = open(src + 'three_price_work.inc').read(); price = {m[1]: int(m[2]) / 4096 for m in re.finditer(r'WKW\((\w+), (\d+)\)', text)}
fields = re.search(r'#define WK_ALL_FIELDS ((?:.*\\\n)*.*)', open(src + 'av1_head.inc').read())[1]; fields = re.findall(r'X\((\w+)\)', fields); n = len(fields)
rank = [int(v) / 4096 for v in re.search(r'RANK_PIXEL = (\d+), RANK_SMALL_PIXEL = (\d+), RANK_CALL = (\d+)', open(src + 'rank.inc').read()).groups()]
t = re.search(r'rect_work\((\d+) \+ \(b\.w \* b\.h \* (\d+) >> 5\)\)', open(src + 'rect_tx.inc').read()); pal = re.search(r'rect_work\(\(40 \+ b\.w \* b\.h\) \* (\d+) >> 5\)', open(src + 'rect.inc').read())
now = np.array([price.get(f, 0) for f in fields] + [rank[2], rank[0], rank[1], int(t[1]), int(t[2]) / 32, int(pal[1]) / 32, 1, 1, 1])   # the last: restoration, the exact alpha frame and the rest
kinds = fields + names + ['exact alpha', 'the rest']; A = np.array([r[1] for r in rows], float)
X = np.c_[A[:, :n], A[:, 2 * n:], A[:, n:2 * n] @ now[:n]]   # the exact alpha frame as one kind, by today's prices
X = np.c_[X, np.array([r[2] for r in rows]) - X @ now[:-1]]   # what the other charges and corrections add up to (whole64.inc)
y = np.array(json.load(open(tmp + '/ms'))) * 1e6; ok = X @ now > 0; X, y = X[ok], y[ok]; key = [r[0] for r, o in zip(rows, ok) if o]
SCALE = np.exp(np.median(np.log(y / (X @ now)))); y = y / SCALE; print('%d encodes; this machine takes %.2f ns per unit (first: %.2f)' % (len(y), SCALE, NS))
fold = np.array([zlib.crc32(k[0].encode()) % 5 for k in key]); used = (now > 0) & (X.sum(0) > 0)
def fit(m):
  B = X[m][:, used] / y[m, None] * now[used]; r = 0.3 * np.sqrt(m.sum()) * np.maximum(B.mean(0), 2e-3)
  w = np.array(now); w[used] *= lsq_linear(np.vstack([B, np.diag(r)]), np.r_[np.ones(m.sum()), r], bounds=(0.5, 2)).x; return w
def report(name, e):
  by = lambda i: ' '.join('%s %+.0f' % (v, 100 * np.median(e[[k[i] == v for k in key]])) for v in sorted({k[i] for k in key}, reverse=i == 2))
  fast = np.array([k[2] == max(map(float, settings)) for k in key]); group = np.array([k[0].split('__')[0] for k in key])
  print('%s: spread %.1f %%; off by setting: %s | quality: %s | 4:4:4, 4:2:0: %s | fastest: %s' % (name, 100 * e.std(), by(2), by(1), by(3), ' '.join('%s %+.0f' % (g, 100 * np.median(e[fast & (group == g)])) for g in sorted(set(group)))))
report('today', np.log(X @ now / y)); held = np.zeros(len(y))
for j in range(5):
  if (fold == j).any(): held[fold == j] = np.log(X[fold == j] @ fit(fold != j) / y[fold == j])
report('new', held); new = fit(np.ones(len(y), bool)); share = (X * new).sum(0) / (X @ new).sum()
for i in np.argsort(-share):
  if used[i]: print('%-16s %10.4g -> %10.4g  (x %.2f, %4.1f %% of the work)' % (kinds[i], now[i], new[i], new[i] / now[i], 100 * share[i]))
if a.write:
  p = dict(zip(kinds, new)); open(src + 'three_price_work.inc', 'w').write(re.sub(r'WKW\((\w+), \d+\)', lambda m: 'WKW(%s, %d)' % (m[1], round(4096 * p.get(m[1], 0))), text)); s = open(src + 'rank.inc').read()
  open(src + 'rank.inc', 'w').write(re.sub(r'RANK_PIXEL = \d+, RANK_SMALL_PIXEL = \d+, RANK_CALL = \d+', 'RANK_PIXEL = %d, RANK_SMALL_PIXEL = %d, RANK_CALL = %d' % tuple(round(4096 * p[k]) for k in ('rank_px', 'rank_small', 'rank_call')), s))
shutil.rmtree(tmp)
