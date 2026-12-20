"""Fit the three-price work weights and write tiny/src/three_price_work.inc.
usage: fit_work.py PROFILED_CALIBRATION.jsonl [OUT.inc]
       TP_FIT_TARGET=ir fit_work.py ...   fits instruction counts (an "ir" field, from ir_bench.sh on a
       TINY_WK_PROFILE build) instead of CPU time: deterministic, and what the field benchmark compares.

Input: bench_driver calibration lines from a -DTINY_WK_PROFILE build: ms (min CPU time of the encode) and wk
(every kernel counter of WK_ALL_FIELDS for that encode, alpha plane included).

Model: ms = sum_f w_f * count_f with w_f >= 0 (non-negative least squares on relative error, each row divided
by its ms, plus paired rows: an option's time over the reference option's on the same tile; see fit()). The 'frames' counter carries the fixed cost per coded plane. Time is only the yardstick of this
offline fit: the encoder adds w_f * count_f as it goes and never reads a clock, so its work, budgets and
decisions stay deterministic and identical on every machine and under any load. The weights are rescaled so
that the mean work of the calibration encodes equals the mean of the previous hand mix (tile_work_mix), which
keeps the remaining constants in those units meaningful; the scale is reported as ns per unit.
Validation: fit on half the tiles (by id hash), report the relative error on the other half, per joint
configuration too (a configuration the old mix misprices shows up as a biased ratio), then refit on all.
"""
import sys, json, os, zlib, collections
import numpy as np
from scipy.optimize import nnls

FIELDS = ('frames leaf leaf_px ll_px pred pred_px pred_dir_px edge_px cp cp_px tx_px fdct_lee fmm_ops rdoq_coef itx_px '
          'cfl_px sad_px pal_prep_px pal_build_ops pal_fill_px pal_map_px txb_cost txb_coef rc_sym br cp4').split()
TARGET = os.environ.get('TP_FIT_TARGET', 'time')
assert TARGET in ('time', 'ir'), TARGET
rows = [r for r in map(json.loads, open(sys.argv[1])) if 'wk' in r and r['ms'] > 0 and (TARGET == 'time' or 'ir' in r)]
for r in rows:
  if TARGET == 'ir': r['ms'] = r['ir'] / 1e6   # millions of instructions in place of milliseconds
out = sys.argv[2] if len(sys.argv) > 2 else os.path.join(os.path.dirname(__file__), '..', '..', 'tiny', 'src', 'three_price_work.inc')
X = np.array([r['wk'] for r in rows], float)
y = np.array([r['ms'] for r in rows])
old = np.array([r['work'] for r in rows])
half = np.array([zlib.crc32(r['id'].encode()) & 1 for r in rows])
cfg = np.array([r['c'] for r in rows])

PAIR_WEIGHT = float(os.environ.get('TP_PAIR_WEIGHT', '0.5'))
REF = 128   # the block model's reference option: decisions depend on work relative to it
cell = collections.defaultdict(dict)
for i, r in enumerate(rows): cell[(r['id'], r['q'])][r['c']] = i

def fit(mask):
  """NNLS on relative error, robust to load. Two kinds of rows:
    absolute:  sum_f w_f x_f / t = 1                         (the scale of work, for budgets and beta)
    paired:    sum_f w_f (x_f - x_f,ref) / t_ref = (t - t_ref) / t_ref   (PAIR_WEIGHT; same tile and quality)
  The paired rows fit what the block decisions use, the work of an option relative to the reference on
  the same content, and they cancel what the tile alone explains. Time on a shared machine is the encode's
  own cost plus interference, which only adds: rows measured well above the fit (actual / predicted past
  the median by three robust spreads) are dropped and the fit repeated."""
  keep = mask.copy()
  for _ in range(4):
    A, b = [X[keep] / y[keep, None]], [np.ones(keep.sum())]
    if PAIR_WEIGHT > 0:
      P, Q = [], []
      for cs in cell.values():
        j = cs.get(REF)
        if j is None or not keep[j]: continue
        for c, i in cs.items():
          if c != REF and keep[i]: P.append((X[i] - X[j]) / y[j]); Q.append((y[i] - y[j]) / y[j])
      if P: A.append(PAIR_WEIGHT * np.array(P)); b.append(PAIR_WEIGHT * np.array(Q))
    A, b = np.vstack(A), np.concatenate(b)
    scale = np.abs(A).max(axis=0); scale[scale == 0] = 1
    w, _ = nnls(A / scale, b, maxiter=50 * X.shape[1])
    w = w / scale
    r = y / np.maximum(X @ w, 1e-9)
    med = np.median(r[mask]); spread = np.median(abs(r[mask] - med))
    keep = mask & (r <= med + 3 * 1.4826 * spread)
  fit.dropped = 1 - keep.sum() / mask.sum()
  return w

def report(name, pred, mask):
  r = pred[mask] / y[mask]
  return f'{name}: relative error rms {100 * np.sqrt(np.mean((r - 1) ** 2)):.1f}%  p95 |err| {100 * np.percentile(abs(r - 1), 95):.1f}%'

w_half = fit(half == 0)
held = half == 1
# The old mix, given its best single scale (it has no notion of ns), for comparison.
k_old = np.sum(old[half == 0] / y[half == 0]) / np.sum((old[half == 0] / y[half == 0]) ** 2)
print(f'robust fit dropped {100 * fit.dropped:.1f}% of the training rows as load-inflated')
print(report('fitted weights, held-out tiles', X @ w_half, held))
clean = held & (y / (X @ w_half) <= np.median(y[held] / (X @ w_half)[held]) * 1.25)
print(report('fitted weights, held-out tiles without load bursts (actual <= 1.25 x median ratio)', X @ w_half, clean))
print(report('old hand mix,   held-out tiles', k_old * old, held))
print('per configuration (held-out): mean predicted/actual time, fitted vs old mix')
ratio = collections.defaultdict(lambda: [[], []])
for i in np.nonzero(held)[0]:
  ratio[cfg[i]][0].append((X[i] @ w_half) / y[i]); ratio[cfg[i]][1].append(k_old * old[i] / y[i])
worst = sorted(ratio, key=lambda c: -abs(np.mean(ratio[c][1]) - 1))[:8]
for c in sorted(set(worst) | {0, 128}):
  print(f'  config {c:3d}: fitted {np.mean(ratio[c][0]):.3f}   old {np.mean(ratio[c][1]):.3f}')
pair = []
for cs in cell.values():
  j = cs.get(REF)
  if j is None or not held[j]: continue
  pair += [np.log((X[i] @ w_half) / (X[j] @ w_half) * y[j] / y[i]) for c, i in cs.items() if c != REF]
print(f'held-out work of an option relative to configuration {REF}, predicted / actual time ratio: '
      f'median {100 * (np.exp(np.median(pair)) - 1):+.1f}%  (paired weight {PAIR_WEIGHT})')
spread = lambda k: max(np.mean(v[k]) for v in ratio.values()) / min(np.mean(v[k]) for v in ratio.values())
print(f'max/min config bias: fitted {spread(0):.3f}  old {spread(1):.3f}')

w = fit(np.ones(len(y), bool))
units = old.mean() / (X @ w).mean()          # work units per ms
w_units = w * units
lines = ['// Generated by bench/three_price/fit_work.py from ' + os.path.basename(sys.argv[1]) + ': do not edit.',
         '// Three-price work per kernel counter (see WK_ALL_FIELDS in av1_head.inc), Q12 (4096 = 1 work unit):',
         ('// non-negative least squares of reference CPU time on the counters. One work unit is' if TARGET == 'time' else
          '// non-negative least squares of reference instruction counts on the counters. One work unit is'),
         (f'// {1e6 / units:.3f} ns on the reference machine; the encoder only counts, in integers, so work is the'
          if TARGET == 'time' else
          f'// {1e6 / units:.1f} instructions (x86-64, clang -O2); the encoder only counts, in integers, so work is the'),
         '// same on every machine, in every build and under any load.',
         '#define WKW(f, w) static constexpr uint32_t wkw_##f = w;']
for f, v in zip(FIELDS, w_units):
  lines.append(f'WKW({f}, {int(round(v * 4096))})')
lines.append('#undef WKW')
open(out, 'w').write('\n'.join(lines) + '\n')
print('weights (work units per count):', ', '.join(f'{f}={v:.3g}' for f, v in zip(FIELDS, w_units) if v))
print(f'1 unit = {1e6 / units:.3f} ' + ('ns' if TARGET == 'time' else 'instructions'))
