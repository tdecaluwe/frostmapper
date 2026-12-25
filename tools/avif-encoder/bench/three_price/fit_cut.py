#!/usr/bin/env python3
"""fit_cut.py GROUP LOG... [-- GROUP LOG...]   rewrites tiny/src/cut_forecast.inc: which 32x32 and 64x64 blocks try four luma transforms.
LOG: stderr of a -DTP_CUT_LOG=1 -include stdio.h build, one per picture. "TPC" lines: level, qindex, price of work, bytes of the node, the
inputs of CutInputs, whether the block's mode was known, then bytes and units of the first mode with cosine transforms, with all types,
of the next three modes with all types, and of chroma; units of ranking; last whether the node was part of the superblock as coded.
The later steps are fitted first (their saving by how close the one before came), then what a trial of all saves and takes, as in fit_rect.py.
Prints the value on pictures the fit has not seen: bytes saved minus price x units, in % of the bytes of the nodes that lasted."""
import os; os.environ.setdefault('OPENBLAS_NUM_THREADS', '1')
import sys, numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fit_rect import regress
INC = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'tiny', 'src', 'cut_forecast.inc')
INPUTS, KEEP, FLOOR = 10, 1.2, 1e-4   # as in cut.inc

def rows(path):
  n = 4 + INPUTS - 1 + 15
  return np.array([l.split()[1:] for l in open(path) if l.startswith('TPC') and len(l.split()) == n + 1], np.float32).reshape(-1, n)

def main():
  groups = [[]]
  for a in sys.argv[1:]: groups.append([]) if a == '--' else groups[-1].append(a)
  A, G, P = [], [], []
  for g, (name, *paths) in enumerate(groups):
    for p in paths:
      a = rows(p); A.append(a); G.append(np.full(len(a), g)); P.append(np.full(len(a), len(P)))
  A, G, P = map(np.concatenate, (A, G, P))
  W = np.zeros(len(A)); lasting = A[:, 3] * A[:, -1] * (A[:, 0] == 3)   # every encode the same, and every group
  key = P * 1000 + A[:, 1].astype(int)
  for g in range(len(groups)):
    k = G == g; u, i = np.unique(key[k], return_inverse=True); W[k] = 1 / np.maximum(np.bincount(i, lasting[k]), 20)[i] / len(u) * 100
  fold = P % 4; out = []
  for level in (3, 4):
    s = A[:, 0] == level; a, w, f, g = A[s], W[s], fold[s], G[s]
    price, cost, lasts = a[:, 2].astype(float), np.maximum(a[:, 3], 1e-3).astype(float), a[:, -1]
    x = np.hstack([np.ones((len(a), 1)), a[:, 4:4 + INPUTS - 1] / 16]); size = 16. * 4 ** level; pixels = np.full(len(a), size)
    c = a[:, 4 + INPUTS - 1:].astype(float); known, J, u, ranking = c[:, 0], c[:, 1:13:2], c[:, 2:13:2], c[:, 13]
    if level == 4: u[:, 1] = 0   # one type only: the first step is all
    close = lambda J: np.where(J > 2 * cost, 8, np.clip((np.floor(16 * np.log2(np.maximum(J / cost, 1e-9))) + 24) // 4, 0, 7)).astype(int)
    saves = lambda J: np.maximum(cost - J - np.maximum(c[:, 11], 0), 0) * lasts
    pays = lambda gain, units: (gain * KEEP > price * units) & (gain * size > FLOOR / 2 * cost * units)
    def table(at, y, k):
      near = np.array([(y * w)[k & (at == z)].sum() / max((cost * w)[k & (at == z)].sum(), 1e-9) for z in range(9)]); near[8] = 0; return near
    gain, work, saved, spent = (np.zeros(len(a)) for _ in range(4))
    for v in range(5):   # the last: on everything
      train, test = (f != v, f == v) if v < 4 else (np.ones(len(a), bool),) * 2
      at = close(J[:, 0]); near = table(at, saves(J[:, 1]), train)
      more = ((u[:, 1] + np.where(J[:, 1] < cost, u[:, 5], 0)) * w)[train].sum() / (u[:, 0] * w)[train].sum()
      going = pays(cost * near[at], u[:, 0] * more); units = np.where(known > 0, 0, ranking) + u[:, 0] + np.where(going, u[:, 1], 0)
      least, further, fade, all_types = np.where(going, J[:, 1], 1e9), None, [], u[:, 0] if level == 4 else u[:, 1]
      for k in (2, 3, 4):   # the next modes: by how close the best so far came
        y = np.maximum(saves(J[:, k]) - saves(least), 0); at = close(least)
        if further is None: further = table(at, y, train & going); fade.append(1.)
        else: fade.append(min(1, (y * w)[train & going].sum() / max((cost * further[at] * w)[train & going].sum(), 1e-9)))
        extra = np.where((known > 0) & (k == 2), ranking, 0)
        going = going & pays(cost * further[at] * fade[-1], all_types + extra); units += np.where(going, u[:, k] + extra, 0); least = np.where(going, np.minimum(least, J[:, k]), least)
      units += np.where(least < cost, u[:, 5], 0); got = saves(least)
      tables = regress(x[train], cost[train], np.minimum(got, np.percentile(got, 99.99))[train], w[train]), regress(x[train], pixels[train], units[train], w[train])
      if v < 4: gain[test] = cost[test] * np.exp2(np.clip(x[test] @ tables[0], -30, 4)); work[test] = pixels[test] * np.exp2(x[test] @ tables[1]); saved[test], spent[test] = got[test], units[test]
    rate = gain / work; order = np.argsort(-rate); lost = np.cumsum((gain * w)[order]) / (gain * w).sum()
    out.append((tables, near, more, further, fade, rate[order][np.searchsorted(lost, 0.002)], (ranking * w)[ranking > 0].sum() / w[ranking > 0].sum() / size))
    go = pays(gain, work)
    for h in range(len(groups)):
      text = '%2d %-6s' % (4 << level, groups[h][0])
      for lo, hi in ((0, 3e-6), (3e-6, 1e-5), (1e-5, 3e-5), (3e-5, 1)):
        k = (g == h) & (price >= lo) & (price < hi)
        if k.any(): text += ' | price < %g: %.3f - %.3f, tried %.1f %%' % (hi, (saved * go * w)[k].sum(), (spent * go * price * w)[k].sum(), 100 * go[k].mean())
      print(text)
  row = lambda v: '{0, ' + ', '.join(str(int(np.clip(round(c * 64), -127, 127))) for c in v[1:]) + '}'
  quarter = lambda v: min(80, round(-4 * np.log2(max(v, 1e-6))))
  each = lambda of: '{' + ', '.join(of(o) for o in out) + '}'
  steps = lambda i: each(lambda o: '{' + ', '.join(str(quarter(v)) for v in o[i][:8]) + '}')
  open(INC, 'w').write(f'''// Generated by fit_cut.py: log2 of what four luma transforms save per byte of a 32x32 or a 64x64 node, and of the units they take per pixel, by
// CutInputs, in 64ths, and the constants in sixteenths.
static constexpr int8_t cut_yield[2][CUT_INPUTS] = {each(lambda o: row(o[0][0]))};
static constexpr int8_t cut_units[2][CUT_INPUTS] = {each(lambda o: row(o[0][1]))};
static constexpr int16_t cut_constant[2][2] = {{{', '.join('{' + ', '.join(str(round(16 * o[0][i][0])) for o in out) + '}' for i in (0, 1))}}};
// What the steps after the first save per byte of the node, in quarter octaves below 1, by how close the one before came to its cost (from 24
// sixteenths of an octave below it in steps of 4): every type; the next mode, of which the later ones have left 32nds.
static constexpr uint8_t cut_near[2][8] = {steps(1)};
static constexpr uint8_t cut_next_near[2][8] = {steps(3)};
static constexpr uint8_t cut_fade[2][3] = {each(lambda o: '{' + ', '.join(str(round(32 * v)) for v in o[4]) + '}')};
static constexpr uint8_t cut_more[2] = {each(lambda o: str(min(255, round(16 * o[2]))))};   // the second step's work, in sixteenths of the first's
static constexpr float cut_ranking = {np.mean([o[6] for o in out]):.2f}f;   // units per pixel
static constexpr float cut_most[2] = {each(lambda o: '%.3gf' % o[5])};   // bytes per unit: more is promised for a 500th of all that can be saved
''')
if __name__ == '__main__': main()
