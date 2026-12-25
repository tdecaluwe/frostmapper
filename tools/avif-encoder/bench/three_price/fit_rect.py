#!/usr/bin/env python3
"""fit_rect.py [--check] GROUP LOG... [-- GROUP LOG...]   rewrites tiny/src/rect_forecast.inc: which blocks try a rectangle.
LOG: stderr of a -DTP_RECT_LOG=1 -include stdio.h build, one per picture (GROUP is a name, such as tiles or film): "TPR" lines with
level, price of work, bytes of the node, the inputs of RectInputs (wide shapes, then what differs for tall ones), and for each
shape bytes saved, units and outcome, last whether the node was part of the superblock as coded.
Per node size two Poisson regressions with log link: saving = bytes x exp(a.x), units = pixels x exp(b.x), where x also says whether
the shape is a quarter: no other slope of theirs is worth its bytes. A saving counts only where the node lasted. Every group counts the same, however many blocks it has.
--check: also the value on pictures the fit has not seen: bytes saved minus price x units, in % of the bytes of all lasting nodes, by group."""
import os; os.environ.setdefault('OPENBLAS_NUM_THREADS', '1')
import re, sys, multiprocessing, numpy as np
from scipy.optimize import minimize
INC = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'tiny', 'src', 'rect_forecast.inc')
NODE, INPUTS = map(int, re.search(r'RECT_NODE = (\d+), RECT_INPUTS = (\d+)', open(os.path.join(os.path.dirname(INC), 'rect.inc')).read()).groups())
SHAPES = 3 + INPUTS - 1 + INPUTS - NODE

def rows(path):
  found = []
  for l in open(path, errors='replace'):
    p = l.split()
    if len(p) == SHAPES + 14 and p[0] == 'TPR':
      try: found.append([float(v) for v in p[1:]])
      except ValueError: pass
  return np.array(found, np.float32).reshape(-1, SHAPES + 13)

def regress(x, base, y, weight, ridge=1e-3):   # log2 of y / base, linear in x; the first column of x is 1
  mean, sd = x.mean(0), x.std(0) + 1e-6; mean[0], sd[0] = 0, 1
  z = ((x - mean) / sd).astype(np.float32); base = base * weight; y = y * weight; total = base.sum(); penalty = ridge * y.sum() / total
  def loss(t):
    e = np.clip(z @ t.astype(np.float32), -20, 20).astype(float); m = base * np.exp(e)
    return 1e3 * ((m.sum() - (y * e).sum()) / total + penalty * t[1:] @ t[1:]), 1e3 * ((z.T @ ((m - y) / total).astype(np.float32)).astype(float) + 2 * penalty * np.r_[0, t[1:]])
  start = np.zeros(z.shape[1]); start[0] = np.log(y.sum() / total)
  t = minimize(loss, start, jac=True, method='L-BFGS-B', options=dict(maxiter=150)).x
  c = t / sd / np.log(2); c[0] = t[0] / np.log(2) - (c[1:] * mean[1:]).sum()
  return c

def fit(job):
  level, groups, check = job
  parts = []
  for g, paths in enumerate(groups):
    pictures = [rows(p) for p in paths]
    a, picture = np.concatenate(pictures), np.concatenate([np.full(len(p), i) for i, p in enumerate(pictures)])
    k = a[:, 0] == level   # (every level holds every node once: the bytes of the lasting ones weigh the group)
    parts.append((a[k], picture[k] % 4, np.full(k.sum(), g), np.full(k.sum(), 1e5 / (a[:, 2] * a[:, -1]).sum())))
  a, fold, group, weight = (np.concatenate([p[i] for p in parts]) for i in range(4))
  shapes, pixels, n = 4 if level in (2, 3) else 2, 16. * 4 ** level, len(a)
  price, cost, lasts = a[:, 1], np.maximum(a[:, 2], 1e-3), a[:, -1]
  one, node = np.ones((n, 1)), a[:, 3:3 + NODE - 1] / 16
  x = [np.hstack([one, node, a[:, at:at + INPUTS - NODE] / 16]) for at in (3 + NODE - 1, 3 + INPUTS - 1)]
  trial = a[:, SHAPES:SHAPES + 12].reshape(n, 4, 3)[:, :shapes]; saved, units, outcome = (trial[:, :, i] * 1. for i in range(3))
  gain, work = np.zeros((n, shapes)), np.ones((n, shapes))
  for f in range(5):   # the last: on everything
    train, test = fold != f, fold == f
    if f < 4 and not (check and test.any()): continue
    of = lambda v: np.concatenate([v[train, s] for s in range(shapes)])
    xs = np.concatenate([np.hstack([x[s & 1][train], np.full((train.sum(), 1), s > 1, np.float32)]) for s in range(shapes)])
    w, y, v = np.tile(weight[train], shapes), of(saved * lasts[:, None]), of(units)
    tables = regress(xs, np.tile(cost[train], shapes), np.minimum(y, np.percentile(y, 99.99)), w), regress(xs, np.full(len(v), pixels), v, w)
    for s in range(shapes):
      k = test if f < 4 else np.full(n, not check)
      e, u = (x[s & 1][k] @ t[:-1] + t[-1] * (s > 1) for t in tables)
      gain[k, s] = cost[k] * np.exp2(np.clip(e, -30, 30)); work[k, s] = pixels * np.exp2(u)
  # What is left to another shape once the best has been tried: by its relation and the outcome.
  rate, at = gain / work, np.arange(n); first = rate.argmax(1); got = saved[at, first]; state = outcome[at, first]
  after = np.ones((3, 3))
  for relation in range(1, shapes):
    for z in range(3):
      k = (state == z) & (rate[at, first] > price); o = first ^ relation
      after[relation - 1, z] = (np.maximum(saved[at, o] - got, 0) * lasts * weight)[k].sum() / max((gain[at, o] * weight)[k].sum(), 1e-9)
  text = ''
  if check:
    best, spent, going = np.zeros(n), np.zeros(n), np.ones(n, bool)
    for _ in range(shapes):
      s = rate.argmax(1); going &= rate[at, s] > price; won = saved[at, s] > best; z = np.where(won, 2, np.minimum(outcome[at, s], 1)).astype(int)
      best = np.where(going & won, saved[at, s], best); spent += np.where(going, units[at, s], 0); rate[at, s] = 0
      for relation in range(1, shapes): rate[at, s ^ relation] *= after[relation - 1][z]
    net, most = best * lasts - spent * price, np.maximum((saved * lasts[:, None] - units * price[:, None]).max(1), 0)
    text = '%2d: ' % (4 << level) + ', '.join('group %d %.3f %% of at most %.3f' % (g, (net * weight)[group == g].sum() / 1e3, (most * weight)[group == g].sum() / 1e3) for g in range(len(groups)))
  return tables, after, text

def main():
  args = sys.argv[1:]; check = args[0] == '--check'; groups = [[]]
  for a in args[check:]:
    if a == '--': groups.append([])
    else: groups[-1].append(a)
  names, groups = [g[0] for g in groups], [g[1:] for g in groups]
  with multiprocessing.Pool(3) as pool: found = pool.map(fit, [(l, groups, check) for l in (1, 2, 3, 4)], 1)
  if check: print('groups:', ', '.join(names)); print('\n'.join(f[2] for f in found))
  row = lambda v: '{0, ' + ', '.join(str(int(np.clip(round(c * 64), -127, 127))) for c in v[1:-1]) + '}'
  table = lambda i: ',\n  '.join(row(f[0][i]) for f in found)
  constant = ', '.join('{' + ', '.join(str(round(16 * (f[0][i][0] + thin * f[0][i][-1]))) for thin, f in [(0, f) for f in found[:3]] + [(1, f) for f in found[1:3]] + [(0, found[3])]) + '}' for i in (0, 1))
  after = ', '.join('{' + ', '.join('{' + ', '.join(str(min(255, round(v * 32))) for v in r) + '}' for r in f[1]) + '}' for f in found)
  open(INC, 'w').write(f'''// Generated by fit_rect.py: log2 of what a rectangle saves per byte of its node, and of the units it takes per pixel, by the inputs
// of RectInputs, in 64ths: 8x8 to 64x64 nodes. The constants, in sixteenths: halves of 8x8 to 32x32, quarters of 16x16 and 32x32, halves of 64x64.
static constexpr int8_t rect_yield[4][RECT_INPUTS] = {{
  {table(0)}}};
static constexpr int8_t rect_units[4][RECT_INPUTS] = {{
  {table(1)}}};
static constexpr int16_t rect_constant[2][6] = {{{constant}}};
// What is left to another shape once one has lost before its last part, at the end, or won: same thickness, other thickness,
// other thickness and direction. In 32nds.
static constexpr uint8_t rect_after[4][3][3] = {{{after}}};
''')
if __name__ == '__main__': main()
