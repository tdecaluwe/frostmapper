#!/usr/bin/env python3
"""Refit the controller's forecast of a picture's work: colour's row of trial_share, coarser_step and denser_step (three_price.hpp).
usage: fit_image_work.py ENCODER_DIR TILES[,FILM..] [--write]

Lists of "id path [WxH]"; ids that begin with film count for a third together. Leave out pictures with transparency. Logs, for every
picture at eight qualities and seven settings, the work the options were forecast to take, their bytes, the price and the work
spent, and fits log2(spent / forecast) = share(price x work / bytes) + coarser x steps beyond the last knot + denser x log2(16 bytes
per pixel), in absolute error, the shares smooth. Each half of the pictures is judged by a fit on the other. Run
tiny/build_av1.sh after --write; the budgets follow (fit_budgets.py).
"""
import json, os, re, shutil, subprocess, sys, tempfile, zlib
from concurrent.futures import ThreadPoolExecutor
import numpy as np
write = '--write' in sys.argv; args = [a for a in sys.argv[1:] if a != '--write']; root = os.path.abspath(args[0])
lines = [l for f in args[1].split(',') for l in open(f) if l.strip()]; tmp = tempfile.mkdtemp(prefix='imagework'); shutil.copytree(root + '/tiny', tmp + '/tiny'); src = tmp + '/tiny/src/'; os.makedirs(tmp + '/out')
def edit(f, *pairs):
  s = open(src + f).read()
  for a, b in pairs:
    if s.count(a) != 1: sys.exit(f'{f}: expected once: {a}')
    s = s.replace(a, b)
  open(src + f, 'w').write(s)
start = '  tp_ctl.start(tp_model, tp::calibration.option_count, budget - spent, keep_price);\n'; end = '  if (three_price) tp_last_work = alpha_work + measured_work(tuning::tile_work_mix);\n'
edit('body5.inc', ('// `spent`: work of an exact alpha', '#include <stdio.h>\nstatic double log_work, log_rate, log_pixels, log_price; static int log_qindex;\n// `spent`: work of an exact alpha'),
  (start, start + '''  if (!keep_price) {
    log_work = log_rate = log_pixels = 0; log_price = double(tp_ctl.price) / 4294967296; log_qindex = E.qidx;
    for (int c = 0; c < tp::Controller::frame_cells; ++c) if (tp_ctl.pixels[c]) {
      const unsigned o = tp_ctl.option(c, tp_ctl.price); const double k = tp_ctl.pixels[c] / 1024. / 4294967296;
      log_work += k * (tp_ctl.w0[c] + tp_ctl.dw[c][o]); log_rate += k * (tp_ctl.r0[c] + tp_ctl.dr[c][o]); log_pixels += tp_ctl.pixels[c];
    }
  }
'''), (end, end + '  if (three_price && !alpha) fprintf(stderr, "IW %.9g %.9g %.9g %.9g %d %.9g\\n", log_work, log_rate, log_pixels, log_price, log_qindex, tp_last_work);\n'))
subprocess.run(['sh', tmp + '/tiny/build_av1.sh'], check=True, stdout=subprocess.DEVNULL)
subprocess.run(['clang++', '-O2', '-std=gnu++17', '-Wno-everything', '-fno-exceptions', '-fno-rtti', '-DTINY_BENCH', '-DTINY_THREE_PRICE', '-I', src, '-x', 'c++', src + 'av1.c', src + 'tavif.c', root + '/bench/three_price/bench_driver.cpp', '-lm', '-o', tmp + '/driver'], check=True)
parts = os.cpu_count() or 1
def encode(job):
  s, p = job; f = f'{tmp}/l{s}_{p}'; open(f, 'w').writelines(lines[p::parts])
  r = subprocess.run([tmp + '/driver', f, '8,16,28,40,52,64,76,90', s, '1', tmp + '/out', '100'], capture_output=True, text=True, env={**os.environ, 'TP_WITH_EFFORT': s})
  if r.returncode: sys.exit(r.stderr[-300:])
  rows = [json.loads(l) for l in r.stdout.splitlines() if l[0] == '{']; logs = [l.split()[1:] for l in r.stderr.splitlines() if l[:3] == 'IW ']
  return [(j['id'], j['q'], float(s), *map(float, l)) for j, l in zip(rows, logs[len(logs) - len(rows):])]   # the first is a warm-up
with ThreadPoolExecutor(parts) as pool: R = [r for x in pool.map(encode, [(s, p) for s in ('1', '.9', '.8', '.65', '.5', '.35', '.2') for p in range(min(parts, len(lines)))]) for r in x]
R = [r for r in R if r[3] > 0 and r[4] > 0 and r[8] > 0]; name = np.array([r[0] for r in R]); q, setting, w, rate, pixels, price, qindex, spent = np.array([r[1:] for r in R]).T
s = open(root + '/tiny/src/three_price.hpp').read(); knot = int(re.search(r'knot_qindex\[\] = \{(\d+)', s)[1]); m = re.search(r'trial_share\[2\]\[14\] = \{\{(.*?)\}', s); steps = re.search(r'coarser_step = (-?\d+), denser_step = (-?\d+);', s)
x = np.clip(np.log2(price * w / rate) + 12, 0, 12.999); k = x.astype(int); M = np.zeros((len(R), 16)); at = np.arange(len(R)); M[at, k] = 1 - x + k; M[at, k + 1] = x - k
M[:, 14] = np.maximum(qindex - knot, 0) / 16; M[:, 15] = np.log2(rate / pixels) + 4; y = np.log2(spent / w)
film = np.array([n.startswith('film') for n in name]); weight = np.where(film, .5 * (~film).sum() / max(1, film.sum()), 1.); half = np.array([zlib.crc32(n.encode()) & 1 for n in name], bool)
smooth = np.c_[np.diff(np.eye(14), 2, axis=0), np.zeros((12, 2))] * 30
def fit(use):
  v = weight[use].copy()
  for _ in range(25): c = np.linalg.lstsq(np.r_[M[use] * v[:, None] ** .5, smooth], np.r_[y[use] * v ** .5, np.zeros(12)], rcond=None)[0]; v = weight[use] / np.maximum(abs(y[use] - M[use] @ c), .15)
  return c
now = np.r_[np.log2(np.array([int(v) for v in m[1].split(',')]) / 256), int(steps[1]) / 256, int(steps[2]) / 256]
held = np.zeros(len(R)); held[half] = (y - M @ fit(~half))[half]; held[~half] = (y - M @ fit(half))[~half]
for title, e in (('now', y - M @ now), ('new, held out', held)):
  for kind, use in (('tiles', ~film), ('film', film)):
    if use.any(): print('%-14s %-5s rms %.2f octaves; median by quality' % (title, kind, np.sqrt((e[use] ** 2).mean())), ' '.join('%d %+.2f' % (v, np.median(e[use & (q == v)])) for v in sorted(set(q))))
c = fit(np.ones(len(R), bool)); share = ', '.join(str(round(256 * 2 ** v)) for v in c[:14]); new = 'coarser_step = %d, denser_step = %d;' % (round(256 * c[14]), round(256 * c[15])); print('trial_share', share); print(new)
if write:
  s = s[:m.start(1)] + share + s[m.end(1):]; s = s.replace(steps[0], new); open(root + '/tiny/src/three_price.hpp', 'w').write(s); print('written')
shutil.rmtree(tmp)
