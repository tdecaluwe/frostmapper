#!/usr/bin/env python3
"""Forecast of the halves of a 64x64 block (halves64_saving in whole64.inc, the last row of rect_units in rect.inc) from forced trials.
usage: fit_halves64.py ENCODER_DIR LISTS.. [--settings .8,.5,.2] [--qualities 20,40,60,80] [--tmp DIR]

Builds a copy that tries the halves of every 64x64 node and prints what they saved, what they took and the block's features, runs it on
the lists of pictures (as for bench_driver) and fits a Poisson regression with the block's bytes as exposure: the form of split_log2().
Prints the coefficients, the mean work by class, and what trials bought by the forecast bring (saving less price x work, in % of all
bytes), each fifth of the pictures scored by a fit without it. Films: research only, keep lists and logs out of the repository."""
import argparse, os, re, shutil, subprocess, tempfile
from concurrent.futures import ThreadPoolExecutor
import numpy as np
a = argparse.ArgumentParser(); a.add_argument('dir'); a.add_argument('lists', nargs='+'); a.add_argument('--settings', default='.8,.5,.2')
a.add_argument('--qualities', default='20,40,60,80'); a.add_argument('--ridge', type=float, default=300); a.add_argument('--tmp'); a = a.parse_args()
tmp = tempfile.mkdtemp(prefix='halves', dir=a.tmp); src = tmp + '/src'; shutil.copytree(a.dir + '/tiny/src', src)
s = open(src + '/rect.inc').read()
def one(old, new):
  global s
  assert s.count(old) == 1, old; s = s.replace(old, new)
one('    const auto pays = [&] { return trial.pays(', '    const auto pays = [&] { return lvl == 4 || trial.pays(')
one('    trial.learn(gain() * rect_lesson, (whole', '''    if (lvl == 4) {
      int32_t f[tuning::three_price::feature_count]; tp_features->block(sb_x(x), sb_y(y), n, f);
      fprintf(stderr, "HL %.9g %d %d %.2f %.2f %llu", double(tp_blocks.trial_price) / 4294967296.0, E.qidx, density, bytes, (whole - cost) / (8 * E.lambda), (unsigned long long)((tp_work - start) >> 12));
      for (int32_t v : f) fprintf(stderr, " %d", v);
      fprintf(stderr, "\\n");
    }
    trial.learn(gain() * rect_lesson, (whole''')
open(src + '/rect.inc', 'w').write('#include <stdio.h>\n' + s)
subprocess.run(['clang++', '-O2', '-std=gnu++20', '-w', '-fno-exceptions', '-fno-rtti', '-DTINY_BENCH', '-DTINY_THREE_PRICE', '-I', src, '-x', 'c++', src + '/av1.c', src + '/tavif.c',
                a.dir + '/bench/three_price/bench_driver.cpp', '-lm', '-o', tmp + '/bench'], check=True)
pictures = [l for f in a.lists for l in open(f) if l.strip()]
def run(job):
  i, line, setting = job; d = f'{tmp}/{i}_{setting}'; os.makedirs(d); open(d + '/l', 'w').write(line)
  log = subprocess.run([tmp + '/bench', d + '/l', a.qualities, setting, '1', d, '100'], stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, env={**os.environ, 'TP_WITH_EFFORT': setting}).stderr.decode(errors='replace')
  shutil.rmtree(d); return [[i, float(setting)] + [float(v) for v in l.split()[1:]] for l in log.split('\n') if l.startswith('HL ')]
with ThreadPoolExecutor(os.cpu_count()) as e: D = np.array([r for o in e.map(run, [(i, l, s) for s in a.settings.split(',') for i, l in enumerate(pictures)]) for r in o])
shutil.rmtree(tmp); picture, setting, price, q, density, size, gain, units = D[:, :8].T; F = D[:, 8:]; gain = np.maximum(gain, 0)
X = np.hstack([np.ones((len(D), 1)), np.log2(1 + 16 * np.maximum(F[:, 1:], 0) / F[:, :1]), q[:, None], np.log2(np.maximum(size, 2**-16) / F[:, 0])[:, None]])
def fit(i):
  mean, dev = X[i].mean(0), np.maximum(X[i].std(0), 1e-6); mean[0], dev[0] = 0, 1; Z, y, m = (X[i] - mean) / dev, gain[i], size[i]
  b = np.zeros(Z.shape[1]); b[0] = np.log(y.sum() / m.sum())
  for _ in range(40):
    e = np.clip(Z @ b, -14, 2); M = m * np.exp(e); w = M / np.maximum(m, 3); z = e + (y - M) / np.maximum(M, 1e-9)
    b = np.linalg.solve((Z * w[:, None]).T @ Z + a.ridge * w.mean() * np.diag([0] + [1] * (len(b) - 1)), (Z * w[:, None]).T @ z)
  c = b / dev; c[0] -= (b[1:] * mean[1:] / dev[1:]).sum(); return c / np.log(2)
classes = [max(1, units[density == k].mean()) if (density == k).any() else units.mean() for k in range(8)]
c = fit(np.ones(len(D), bool)); print(len(D), 'trials'); print('halves64_saving{%d, {%s}, 0, %d, %d}' % (round(16 * c[0]), ', '.join(str(round(65536 * v)) for v in c[1:-2]), round(16 * 65536 * c[-2]), round(65536 * c[-1])))
print('rect_units, last row:', ', '.join(str(round(v / 64)) for v in classes))
forecast = np.zeros(len(D))
for k in range(5): i = (picture * 7919) % 5 == k; forecast[i] = size[i] * 2 ** np.minimum(X[i] @ fit(~i), -1)
keep = 0.65   # rect_keep
buy = keep * forecast > price * np.array(classes)[density.astype(int)]; best = keep * gain > price * units
for s in np.unique(setting)[::-1]:
  i = setting == s; value = (keep * gain - price * units)[i]; print('setting %g: bought %.0f %%, value %.3f %%; with hindsight %.3f %%' % (s, 100 * buy[i].mean(), 100 * value[buy[i]].sum() / size[i].sum(), 100 * value[best[i]].sum() / size[i].sum()))
