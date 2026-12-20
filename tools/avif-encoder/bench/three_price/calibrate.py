"""Fit the three-price block model and write tiny/src/three_price_tables.inc.
usage: calibrate.py SCORED_CALIBRATION.jsonl FEATURES.jsonl [OUT.inc]

Inputs
  calibration rows (bench_driver TP_CONFIGS from a -DTINY_WK_PROFILE build, scored by score.py):
    id, q, c (joint configuration forced on every block), bytes, psnr, wk (kernel counters)
  feature rows (bench_driver TP_FEATURES): id, f (the tile's sums of the encoder's unit features)

Rate of a configuration on a tile is in equivalent bytes at the reference configuration's PSNR,
    R_eq = R * exp(-k (PSNR - PSNR_ref)),  k = d ln R / d PSNR   (per-encode BD-rate)
with k the median local slope of the reference between neighbouring quality-grid points. Work is the
fitted counter sum (three_price_work.inc), exactly what the encoder counts.

Model. The encoder prices every block with features f (sums over its 8x8 units) by
    R_0(f) = r0.f,  W_0(f) = w0.f                         (reference option, linear in additive features)
    R_o = R_0 (1 + dr_o.f / area),  W_o = W_0 (1 + dw_o.f / area)   (relative change, per-pixel features)
The reference is linear in additive features, so the forced whole-tile encodes identify the block
coefficients directly (a tile's total is the same linear function of its feature sums). The relative
changes are fitted on per-pixel features: held-out, they order the options better than absolute deltas.
Each vector is a ridge fit on standardised features (TP_RIDGE, chosen by the held-out regret below);
at tile level the area feature is constant, so it carries the intercept.

Options. Up to 16 joint configurations: the reference (configuration 128, the cheapest search) plus those
that most often lie on a tile's own lower convex hull of (work, R_eq), over all tiles and qualities.
Every option, the cheap search included, is priced per block by the same mu: there is no fallback.

Validation (printed): fit on half the tiles, then on the other half choose one option per tile by the
model at a sweep of prices and compare the realised R_eq + price * W with the per-tile oracle.
"""
import sys, json, math, os, re, zlib, collections, statistics
import numpy as np

QUALITIES = [35, 45, 55, 65, 75, 85, 95]
REF, MAX_OPTIONS = 128, 16   # the reference is the cheapest search (configuration 128)
FEATURES = ['area', 'grad_y', 'grad_c', 'edges', 'flat', 'colours', 'context', 'mono', 'palette', 'mixed']
RIDGE = float(os.environ.get("TP_RIDGE", "1e-3"))          # reference rate and work
REL_RIDGE = float(os.environ.get("TP_REL_RIDGE", "0.1"))   # relative option changes

here = os.path.dirname(os.path.abspath(__file__))
src = os.path.join(here, '..', '..', 'tiny', 'src')
cal_path, feat_path = sys.argv[1], sys.argv[2]
out = sys.argv[3] if len(sys.argv) > 3 else os.path.join(src, 'three_price_tables.inc')
weights = np.array([int(v) for v in re.findall(r'WKW\(\w+, (\d+)\)', open(os.path.join(src, 'three_price_work.inc')).read())], dtype=np.int64)

feat = {r['id']: np.array(r['f'], float) for r in map(json.loads, open(feat_path))}
by = collections.defaultdict(dict)   # (id, q) -> c -> (R, psnr, W)
for r in map(json.loads, open(cal_path)):
  if r.get('mask') or r['id'] not in feat: continue
  assert len(r['wk']) == len(weights), 'three_price_work.inc does not match the profiled counters'
  # exactly the encoder's integer sum (Q12), alpha plane included
  by[(r['id'], r['q'])][r['c']] = (r['bytes'], r['psnr'], int(sum(int(w) * int(x) for w, x in zip(weights, r['wk']))) / 4096)
configs = sorted({c for cs in by.values() for c in cs})
complete = {k: cs for k, cs in by.items() if len(cs) == len(configs)}
print(f'{len(complete)} complete (tile, quality) cells, {len(configs)} configurations')

def slope(tid, qi):
  lo, hi = QUALITIES[max(qi - 1, 0)], QUALITIES[min(qi + 1, len(QUALITIES) - 1)]
  a, b = complete.get((tid, lo), {}).get(REF), complete.get((tid, hi), {}).get(REF)
  if not a or not b or abs(b[1] - a[1]) < 0.05: return None
  return (math.log(b[0]) - math.log(a[0])) / (b[1] - a[1])

data = {}   # q -> tiles, F[t], R[t, c], W[t, c]
for qi, q in enumerate(QUALITIES):
  tiles = sorted(t for (t, qq) in complete if qq == q)
  ks = [k for k in (slope(t, qi) for t in tiles) if k is not None and k > 0]
  k = statistics.median(ks)
  R = np.zeros((len(tiles), len(configs))); W = np.zeros_like(R)
  for i, t in enumerate(tiles):
    cs = complete[(t, q)]
    ref = cs[REF][1]
    for j, c in enumerate(configs):
      b, p, w = cs[c]
      R[i, j] = b * math.exp(-k * (p - ref)); W[i, j] = w
  data[q] = (tiles, np.array([feat[t] for t in tiles]), R, W, k)

def lower_hull(points):
  pts = sorted(points, key=lambda p: (p[1], p[2]))
  front = []
  for p in pts:
    if not front or p[2] < front[-1][2]: front.append(p)
  h = []
  for p in front:
    while len(h) >= 2 and (h[-1][2] - h[-2][2]) * (p[1] - h[-2][1]) >= (p[2] - h[-2][2]) * (h[-1][1] - h[-2][1]): h.pop()
    h.append(p)
  return [c for c, _, _ in h]

freq = collections.Counter()
for q, (tiles, F, R, W, k) in data.items():
  for i in range(len(tiles)):
    for c in lower_hull([(c, W[i, j], R[i, j]) for j, c in enumerate(configs)]): freq[c] += 1
options = [REF] + [c for c, _ in freq.most_common() if c != REF][:MAX_OPTIONS - 1]
col = [configs.index(c) for c in options]
print('options (configuration: hull frequency):', ', '.join(f'{c}:{freq[c]}' for c in options))

def ridge(F, y, wts):
  """Weighted ridge on standardised non-area features; the area column (constant per tile) is the intercept."""
  w2 = wts ** 2
  X = F[:, 1:]
  mu = np.average(X, axis=0, weights=w2)
  sd = np.sqrt(np.average((X - mu) ** 2, axis=0, weights=w2)); sd[sd == 0] = 1
  Z = (X - mu) / sd
  ym = np.average(y, weights=w2)
  A = (Z * w2[:, None]).T @ Z + RIDGE * w2.sum() * np.eye(Z.shape[1])
  b = np.linalg.solve(A, (Z * w2[:, None]).T @ (y - ym)) / sd
  return np.concatenate([[(ym - mu @ b) / F[:, 0].mean()], b])

def relative(F, y, lam):
  """Ridge fit of a relative change y on per-pixel features; returns coefficients on the block sums / area."""
  X = (F / F[:, :1])[:, 1:]
  mu, sd = X.mean(0), X.std(0); sd[sd == 0] = 1
  Z = (X - mu) / sd
  b = np.linalg.solve(Z.T @ Z + lam * len(y) * np.eye(Z.shape[1]), Z.T @ (y - y.mean())) / sd
  return np.concatenate([[y.mean() - mu @ b], b])   # the area coefficient: per-pixel area feature is 1

def fit(F, R, W):
  r_ref, w_ref = R[:, col[0]], W[:, col[0]]
  m = {'r0': ridge(F, r_ref, 1 / r_ref), 'w0': ridge(F, w_ref, 1 / w_ref), 'dr': [], 'dw': []}
  for o, j in enumerate(col):
    if o == 0: m['dr'].append(np.zeros(len(FEATURES))); m['dw'].append(np.zeros(len(FEATURES))); continue
    m['dr'].append(relative(F, R[:, j] / r_ref - 1, REL_RIDGE))
    m['dw'].append(relative(F, W[:, j] / w_ref - 1, REL_RIDGE))
  return m

def choose(m, f, price):
  p = f / f[0]
  r, w = max(f @ m['r0'], 0), max(f @ m['w0'], 0)
  return int(np.argmin([r * (m['dr'][o] @ p) + price * w * (m['dw'][o] @ p) for o in range(len(col))]))

# ---- validation: held-out decision regret ----
print('held-out regret % (model / best fixed option) of realised R_eq + price W over the per-tile oracle,'
      ' at prices from fast to slow')
for q, (tiles, F, R, W, k) in data.items():
  half = np.array([zlib.crc32(t.encode()) & 1 for t in tiles])
  m = fit(F[half == 0], R[half == 0], W[half == 0])
  test = np.nonzero(half == 1)[0]
  scale = np.median(R[:, col[0]] / W[:, col[0]])
  row = []
  for price in scale * np.array([3, 1, 0.3, 0.1, 0.03]):
    cost = lambda i, j: R[i, j] + price * W[i, j]
    model = sum(cost(i, col[choose(m, F[i], price)]) for i in test)
    oracle = sum(min(cost(i, j) for j in col) for i in test)
    fixed = min(sum(cost(i, j) for i in test) for j in col)
    row.append(f'{100 * (model / oracle - 1):5.2f}/{100 * (fixed / oracle - 1):5.2f}')
  r_err = np.median(abs(F[test] @ m['r0'] / R[test, col[0]] - 1))
  print(f'  q{q} (k={k:.3f}, ref rate median err {100 * r_err:.1f}%): ' + '  '.join(row))

# ---- final fit on every tile, budgets ----
models = {q: fit(F, R, W) for q, (tiles, F, R, W, k) in data.items()}
floor = sorted(W[i, col[0]] for (tiles, F, R, W, k) in data.values() for i in range(len(tiles)))
top = sorted(W[i, col[int(np.argmin(R[i, col]))]] for (tiles, F, R, W, k) in data.values() for i in range(len(tiles)))
# s = 1: all but the cheapest 10 % of tiles run no more than their reference search, so the fastest setting is the
# cheapest search instead of a fixed allowance that easy tiles overspend. s = 1/2 keeps the geometric mean of the
# median tile's reference search and the s = 0 budget, so the app's range keeps its effort; each half is logarithmic.
FLOOR_SHARE = float(os.environ.get("TP_FLOOR_SHARE", "0.10"))
budget_min = floor[int(FLOOR_SHARE * (len(floor) - 1))]
budget_max = top[int(0.9 * (len(top) - 1))]     # s = 0: 90 % of tiles can afford their least-bytes option
budget_mid = (floor[len(floor) // 2] * budget_max) ** 0.5

fmt = lambda v: '{' + ', '.join(str(int(x)) for x in v) + '}'
def q24(v):   # stored Q24 int32; the encoder widens to Q32 (three_price.hpp StoredModel)
  out = [round(x * 2 ** 24) for x in v]
  assert all(abs(x) < 2 ** 31 for x in out), 'coefficient does not fit Q24 int32'
  return out
for m in models.values():
  m['r0'], m['w0'] = q24(m['r0']), q24(m['w0'])
  m['dr'] = [q24(v) for v in m['dr']]; m['dw'] = [q24(v) for v in m['dw']]
lines = ['// Generated by bench/three_price/calibrate.py from ' + os.path.basename(cal_path) + ': do not edit.',
         '// Options (joint configurations) and, per quality grid point, the reference rate and work (linear in the',
         '// block features) and every option\'s relative change (linear in per-pixel features), Q24 int32.',
         f'inline constexpr Calibration calibration{{{int(budget_min)}, {int(budget_mid)}, {int(budget_max)}, {len(options)}, {{{", ".join(map(str, options))}}}, {{']
cells = []
for q in QUALITIES:
  m = models[q]
  dr = ', '.join(fmt(v) for v in m['dr']); dw = ', '.join(fmt(v) for v in m['dw'])
  cells.append(f'  {{  // q{q}\n    {fmt(m["r0"])},\n    {fmt(m["w0"])},\n    {{{dr}}},\n    {{{dw}}}}}')
lines.append(',\n'.join(cells))
lines.append('}};')
open(out, 'w').write('\n'.join(lines) + '\n')
print(f'budget_min {budget_min:.0f}  budget_mid {budget_mid:.0f}  budget_max {budget_max:.0f}  ratio {budget_max / budget_min:.2f}  -> {out}')
