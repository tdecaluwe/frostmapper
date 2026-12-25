#!/usr/bin/env python3
"""Fit speed_target (three_price_settings.inc): the budgets with which speed and effort together spend the curve of work.
usage: fit_budgets.py ENCODER_DIR TILES [FASTEST_MS] [--write]

At one setting the two readings share the work: a picture pays the lower of the two prices. The prices (effort_price) are taken
as they are; each budget is moved until the average work of TILES at qualities 10, 30, 60 and 90 is FASTEST_MS x 30^(1 - setting),
in units of 10.57 ns (fit_real_time.py). The first budget stays: at setting 1 it should bind on hardly any picture, or low
qualities get time that high ones need more. The last one goes on 10 sixteenths beyond its neighbour, as little is left to try there.
"""
import json, os, re, shutil, subprocess, sys, tempfile
from concurrent.futures import ThreadPoolExecutor
import numpy as np
write = '--write' in sys.argv; args = [a for a in sys.argv[1:] if a != '--write']
root = os.path.abspath(args[0]); lines = [l for l in open(args[1]) if l.strip()]; fastest = float(args[2]) if len(args) > 2 else 9.2
tmp = tempfile.mkdtemp(prefix='budgets'); shutil.copytree(root + '/tiny', tmp + '/tiny'); src = tmp + '/tiny/src/'; os.makedirs(tmp + '/out')
path = root + '/tiny/src/three_price_settings.inc'; pattern = r'(speed_target\[curve_knots\] = \{)(.*?)(\})'
budget = [int(v) for v in re.search(pattern, open(path).read())[2].split(',')]; parts = os.cpu_count() or 1
def table(file):
  s = open(file).read(); open(file, 'w').write(re.sub(pattern, lambda m: m[1] + ', '.join(map(str, budget)) + m[3], s))
def encode(job):
  k, part = job; tiles = f'{tmp}/tiles{part}'; open(f'{tiles}_{k}', 'w').writelines(lines[part::parts]); setting = str(1 - k / 8)
  r = subprocess.run([tmp + '/driver', f'{tiles}_{k}', '10,30,60,90', setting, '1', tmp + '/out', '100'], capture_output=True, text=True, env={**os.environ, 'TP_WITH_EFFORT': setting})
  if r.returncode: sys.exit(r.stderr[-300:])
  return k, [json.loads(l)['work'] for l in r.stdout.splitlines() if l[0] == '{']
for turn in range(5):
  table(src + 'three_price_settings.inc'); subprocess.run(['sh', tmp + '/tiny/build_av1.sh'], check=True, stdout=subprocess.DEVNULL)
  subprocess.run(['clang++', '-O2', '-std=gnu++17', '-Wno-everything', '-fno-exceptions', '-fno-rtti', '-DTINY_BENCH', '-DTINY_THREE_PRICE', '-I', src, '-x', 'c++', src + 'av1.c', src + 'tavif.c', root + '/bench/three_price/bench_driver.cpp', '-lm', '-o', tmp + '/driver'], check=True)
  work = [[] for _ in range(8)]
  with ThreadPoolExecutor(parts) as pool:
    for k, w in pool.map(encode, [(k, p) for k in range(8) for p in range(min(parts, len(lines)))]): work[k] += w
  miss = np.array([np.mean(w) for w in work]) * 10.57e-6 / (fastest * 30 ** (np.arange(8) / 8)); print(budget, 'spent over the curve', ' '.join('%.2f' % m for m in miss), flush=True)
  if turn == 4 or abs(np.log(miss[1:])).max() < .02: break
  for k in range(1, 8): budget[k] = max(budget[0], round(budget[k] - 16 * np.log2(miss[k]) * 1.4))
  budget[8] = budget[7] + 10
if write: table(path); print('written; run tiny/build_av1.sh')
shutil.rmtree(tmp)
