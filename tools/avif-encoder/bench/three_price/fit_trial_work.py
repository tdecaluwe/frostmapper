#!/usr/bin/env python3
"""Refit what the three-price search knows about the work of its trials, after new trials or new work weights.
usage: BQ_HOME=... fit_trial_work.py ENCODER_DIR TILES [--time-tiles TILES] [--write] [--who NAME] [--tmp DIR] [--env K=V ...]

TILES are of 256x256. ENCODER_DIR holds tiny/ and bench/three_price/. A copy is instrumented and run through the benchmark queue (bq.py);
the source itself only changes with --write (then run tiny/build_av1.sh).
1. charge (skipped without --time-tiles): modelled time (time_model.json, callgrind) per counted unit of each shape's
   search against that of additional work on everything else (from effort .9 to .4). Their ratio becomes `rect_extra`
   (rect.inc), so that a unit costs the same time wherever it is spent.
2. trial_share (three_price.hpp): real over modelled work by octaves of price x work / bytes, at fixed prices (effort 1
   to 0, q30/60/85). Second row: the same without the work of rectangles, for a lossy alpha frame. Error: with each
   eighth of the tiles left out. --write only takes the second row: colour's comes from fit_image_work.py.
The second step depends on the first: with --write, step 2 runs with the new factor.
"""
import argparse, collections, glob, json, os, re, shutil, subprocess, sys, tempfile
import numpy as np
a = argparse.ArgumentParser(); a.add_argument('dir'); a.add_argument('tiles'); a.add_argument('--time-tiles'); a.add_argument('--write', action='store_true')
a.add_argument('--who', default='refit'); a.add_argument('--tmp'); a.add_argument('--env', nargs='*', default=[]); a = a.parse_args()
a.dir = os.path.abspath(a.dir); here = os.path.join(a.dir, 'bench/three_price'); src = os.path.join(a.dir, 'tiny/src')
if not os.environ.get('BQ_HOME'): sys.exit('BQ_HOME is not set')
tmp = tempfile.mkdtemp(prefix='trialwork', dir=a.tmp)
extra = dict(e.split('=', 1) for e in a.env)
QUALITIES, SETTINGS, PARTS = '30,60,85', '1,0.8,0.65,0.5,0.35,0.2,0', 8
DONE = '      tp_blocks.active = false;\n    }\n#else\n'   # after a superblock's coding

def edit(path, pairs):
  s = open(path).read()
  for old, new in pairs:
    if s.count(old) != 1: sys.exit(f'{path}: expected once, found {s.count(old)} times: {old[:80]}')
    s = s.replace(old, new)
  open(path, 'w').write(s)

def copy(name):
  d = os.path.join(tmp, name); shutil.copytree(a.dir, d, ignore=shutil.ignore_patterns('*.wasm', '*.o', '__pycache__', 'results')); return d

def compile_(d):
  t = d + '/tiny/src/'; s = open(t + 'body1.inc').read()
  if '#include <stdio.h>' not in s: open(t + 'body1.inc', 'w').write('#include <stdio.h>\n' + s)
  subprocess.run(['sh', d + '/tiny/build_av1.sh'], check=True, stdout=subprocess.DEVNULL)
  subprocess.run(['clang++', '-O2', '-g1', '-std=gnu++17', '-Wno-everything', '-fno-exceptions', '-fno-rtti', '-DTINY_BENCH', '-DTINY_THREE_PRICE', '-DTINY_TP_SB_STATS', '-I', t, '-x', 'c++', t + 'av1.c', t + 'tavif.c', os.path.join(here, 'bench_driver.cpp'), '-lm', '-o', d + '/driver'], check=True)

def build(name):
  """The encoder with a log: work per superblock and, inside it, of the rectangle searches."""
  d = copy(name); t = d + '/tiny/src/'
  has = False
  if os.path.exists(t + 'rect.inc'):
    s = open(t + 'rect.inc').read(); m = re.search(r'^static float decide_rect\(([^)]*)\) \{', s, re.M)
    if m:
      has = True; names = ', '.join(p.split()[-1] for p in m[1].split(','))
      s = s[:m.start()] + f'static float decide_rect_({m[1]});\nstatic uint64_t rect_spent;\n__attribute__((noinline)) static float decide_rect({m[1]}) {{ const uint64_t w = tp_work; const float c = decide_rect_({names}); rect_spent += tp_work - w; return c; }}\n' + s[m.start():].replace('static float decide_rect(', '__attribute__((noinline)) static float decide_rect_(', 1)
      open(t + 'rect.inc', 'w').write(s)
  spent = 'rect_spent' if has else 'uint64_t(0)'
  edit(t + 'body5.inc', [(DONE, f'''      if (tp_ctl.superblocks <= tp::Controller::groups) {{   // each superblock has its own cells; its options' work and rate
        int64_t w = 0, r = 0;
        for (int c = tp_ctl.base + 4 * index, end = c + 4; c < end; ++c) if (tp_ctl.pixels[c]) {{
          const unsigned o = tp_ctl.option(c, tp_ctl.price); const int64_t px = tp_ctl.pixels[c], full = tp::Controller::cell * tp::Controller::cell;
          w += ((tp_ctl.w0[c] + tp_ctl.dw[c][o]) >> 16) * px / full; r += ((tp_ctl.r0[c] + tp_ctl.dr[c][o]) >> 16) * px / full;
        }}
        fprintf(stderr, "TPW %lld %lld %lld %lld %lld\\n", (long long)tp_ctl.price, (long long)(int64_t(tp_work >> 12) - tp_sb_start), (long long)({spent} >> 12), (long long)(w >> 16), (long long)(r >> 16));
      }}{' rect_spent = 0;' if has else ''}
''' + DONE)])
  compile_(d)
  return d, has

def queue(jobs):
  """[(command, output, environment, seconds)]: all through bq.py, their output into files."""
  running = [subprocess.Popen(['python3', os.path.join(here, 'bq.py'), 'exec', '--est', str(sec), '--who', a.who, '--', 'sh', '-c', f'{cmd} > {out} 2>&1'], env={**os.environ, **extra, **env}) for cmd, out, env, sec in jobs]
  if any([p.wait() for p in running]): sys.exit('a run failed; see ' + tmp)

def split(tiles, n, name):
  rows = [l for l in open(tiles) if l.strip()]; out = []
  for i in range(min(n, len(rows))): out.append(f'{tmp}/{name}{i}.txt'); open(out[-1], 'w').writelines(rows[i::n])
  return out

def charge():
  if not os.path.exists(src + '/rect.inc') or 'rect_extra[' not in open(src + '/rect.inc').read(): return print('charge: no rect_extra in this source')
  extra = [int(x) for x in re.search(r'rect_extra\[RECT_KINDS\] = \{(.*?)\}', open(src + '/rect.inc').read())[1].split(',')]; kinds = len(extra)
  d = copy('charge'); t = d + '/tiny/src/'
  edit(t + 'rect.inc', [('J += eval_rect(RectBlock(', 'J += (*evals[kind])(RectBlock('), ('static float decide_rect(', f'''static uint64_t kind_units[{kinds}];
template <int K> __attribute__((noinline)) static float evalk(const RectBlock &b, float l) {{ const uint64_t w = tp_work; const float c = eval_rect(b, l); kind_units[K] += tp_work - w; asm volatile("" ::: "memory"); return c; }}
static float (*const evals[{kinds}])(const RectBlock &, float) = {{{', '.join(f'evalk<{k}>' for k in range(kinds))}}};
static float decide_rect(''')])
  a_ = '  if (three_price) tp_last_work ='
  edit(t + 'body5.inc', [(a_, f'''  if (!alpha) {{ fprintf(stderr, "KU"); for (uint64_t &u : kind_units) {{ fprintf(stderr, " %llu", (unsigned long long)(u >> 12)); u = 0; }} fprintf(stderr, "\\n"); }}\n''' + a_)])
  compile_(d); W = json.load(open(os.path.join(here, 'time_model.json')))['ns']; jobs = []
  for i, l in enumerate(split(a.time_tiles, 99, 'time')):
    for s in ('0.9', '0.7', '0.4'):
      o = f'{tmp}/cg{i}_{s}'; os.makedirs(o)
      jobs.append((f'valgrind --tool=callgrind --cache-sim=yes --branch-sim=yes --collect-atstart=no --toggle-collect=tavif_encode_tuned --dump-after=tavif_encode_tuned --callgrind-out-file={o}/cg.%p {d}/driver {l} 30,75 {s} 1 {o} 100', o + '/log', {'TP_EFFORT': '1'}, 40))
  queue(jobs); shape = np.zeros((kinds, 2)); rest = collections.defaultdict(lambda: np.zeros(2))
  for cmd, log, _, _ in jobs:
    o = os.path.dirname(log); s = o.rsplit('_', 1)[1]; lines = open(log, errors='replace').read().split('\n')
    units = [[int(x) for x in l.split()[1:]] for l in lines if l.startswith('KU')][-2:]; work = [json.loads(l)['work'] for l in lines if l.startswith('{')]
    dumps = sorted(glob.glob(o + '/cg.*.*'), key=lambda p: int(p.rsplit('.', 1)[1]))[1:]   # the first is the warm-up's
    if not len(units) == len(work) == 2 or len(dumps) < 2: sys.exit('incomplete run: ' + log)
    for u, w, p in zip(units, work, dumps):
      names, events, inner, call, total, own = {}, [], '', False, 0.0, np.zeros(kinds)
      for l in open(p):
        if l.startswith('events:'): events = l.split()[1:]
        elif (m := re.match(r'c?fn=\((\d+)\)(?: (.*))?', l)):
          if m[2]: names[m[1]] = m[2].strip()
          if l[0] == 'c': inner = names[m[1]]
        elif l.startswith('calls='): call = True
        elif re.match(r'[+\-*\d]', l):
          v = dict(zip(events, map(int, l.split()[1:])))
          c = W['ir'] * v.get('Ir', 0) + W['data'] * (v.get('D1mr', 0) + v.get('D1mw', 0)) + W['branch'] * (v.get('Bcm', 0) + v.get('Bim', 0))
          if call:
            m = re.search(r'evalk<(\d+)>', inner)
            if m: own[int(m[1])] += c
            call = False
          else: total += c
      u = np.array(u, float); shape += np.array([own, u]).T; rest[s] += (total - own.sum(), w - (u * (1 + np.array(extra) / 32)).sum())
  more = rest['0.4'] - rest['0.9']; margin = more[0] / more[1]; each = shape[:, 0] / np.maximum(shape[:, 1], 1)
  new = [max(0, round(32 * (e / margin - 1))) if n > 0 else x for e, n, x in zip(each, shape[:, 1], extra)]
  print(f'charge: ns per unit by shape {" ".join("%.2f" % e for e in each)}; more work elsewhere {margin:.2f}'); print('rect_extra, now:     ', extra); print('rect_extra, proposed:', new)
  if a.write:
    s = open(src + '/rect.inc').read(); s = re.sub(r'(rect_extra\[RECT_KINDS\] = \{).*?\}', lambda m: m[1] + ', '.join(map(str, new)) + '}', s); open(src + '/rect.inc', 'w').write(s)

def share():
  d, _ = build('share'); lists = split(a.tiles, PARTS, 'fit'); os.makedirs(tmp + '/out')
  jobs = [(f'{d}/driver {l} {QUALITIES} {SETTINGS} 1 {tmp}/out 100 2>&1 | grep -a "^TPW\\|^{{"', f'{tmp}/share{i}', {'TP_EFFORT': '1'}, 100) for i, l in enumerate(lists)]
  queue(jobs); R = []
  for i, (_, log, _, _) in enumerate(jobs):
    batch = []
    for l in open(log, errors='replace'):
      if l.startswith('TPW') and len(l.split()) == 6: batch.append([i] + [float(x) for x in l.split()[1:]])
      elif l.startswith('{'): R += batch[-16:]; batch = []
  if not R: sys.exit('no log lines; see ' + tmp)
  part, price, work, rect, base, rate = np.array(R).T
  s = open(src + '/three_price.hpp').read(); m = re.search(r'trial_share\[2\]\[14\] = \{\{(.*?)\},\s*\{(.*?)\}\};', s, re.S)
  ok = (base > 0) & (rate > 0) & (price > 0); x = np.full(len(part), 99.)
  def at(t, v): v = np.clip(v + 12, 0, 12.999); k = v.astype(int); return t[k] * (1 - v + k) + t[k + 1] * (v - k)
  x[ok] = np.log2(price[ok] / 2**32 * base[ok] / np.maximum(rate[ok], 8))
  def table(w, use):
    t = np.zeros(14); prev = None
    for k in range(13, -1, -1):
      i = use & (x >= k - 12.5) & (x < k - 11.5)
      t[k] = prev = w[i].sum() / base[i].sum() if i.sum() >= 40 else prev if prev else 0.5
    return t
  rows = [table(work, ok), table(work - rect, ok)]
  err = []
  for p in np.unique(part):
    i = ok & (part == p); err.append((np.log(work[i].sum() / (base[i] * at(table(work, ok & (part != p)), x[i])).sum())))
  print('trial_share: work of left-out tiles against the forecast, rms %.1f %% per eighth' % (100 * np.sqrt(np.mean(np.square(err)))))
  text = ['{' + ', '.join(str(round(256 * v)) for v in t) + '}' for t in rows]
  print('trial_share, now:     ', '{' + ' '.join(m[1].split()) + '}' if m else 'none'); print('trial_share, proposed:', text[0]); print('           alpha row:', text[1])
  if a.write and m:
    s = s[:m.start()] + 'trial_share[2][14] = {{' + m[1] + '},\n                                                 ' + text[1] + '};' + s[m.end():]
    open(src + '/three_price.hpp', 'w').write(s); print('written; run tiny/build_av1.sh')

if a.time_tiles: charge()
share()
shutil.rmtree(tmp)
