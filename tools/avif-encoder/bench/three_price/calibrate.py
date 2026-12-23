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

Quality. The fits per grid point carry noise of their own. Each coefficient is therefore a curve over quality, linear
between KNOTS, fitted to all grid points at once. Every grid point has the same tiles and ridge, so for the options'
changes the joint ridge fit equals the least squares curve through the fits per point, which is how it is computed.

Validation (printed): fit on half the tiles, then on the other half choose one option per tile by the
model at a sweep of prices and compare the realised R_eq + price * W with the per-tile oracle.
"""
import sys, json, math, os, re, zlib, collections, statistics
import numpy as np

QUALITIES = [35, 45, 55, 65, 75, 85, 95]
KNOTS = [35, 65, 95]   # three_price.hpp knot_quality: each coefficient is linear in quality between these
REF, MAX_OPTIONS = 128, int(os.environ.get("TP_OPTIONS", "16"))  # the reference is the cheapest search (configuration 128)
FEATURES = ['area', 'grad_y', 'grad_c', 'edges', 'flat', 'colours', 'context', 'mono', 'palette', 'mixed']
RIDGE = float(os.environ.get("TP_RIDGE", "1e-3"))          # reference rate and work
REL_RIDGE = float(os.environ.get("TP_REL_RIDGE", "0.1"))   # relative option changes

here = os.path.dirname(os.path.abspath(__file__))
src = os.path.join(here, '..', '..', 'tiny', 'src')
cal_path, feat_path = sys.argv[1], sys.argv[2]
out = sys.argv[3] if len(sys.argv) > 3 else os.path.join(src, 'three_price_tables.inc')
weights = np.array([int(v) for v in re.findall(r'WKW\(\w+, (\d+)\)', open(os.path.join(src, 'three_price_work.inc')).read())], dtype=np.int64)

feat = {r['id']: np.array(r['f'], float) for r in map(json.loads, open(feat_path))}
# Feature rows: the 10 additive features, then the nonlinear terms of three_price.hpp (per-pixel value x area).
# The reference rate and work are fitted on the additive features only (a tile's total is their linear
# function); the options' relative changes use all of them.
NB = len(FEATURES); NF = len(next(iter(feat.values())))
assert all(len(v) == NF for v in feat.values()), 'feature rows of different lengths'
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
if os.environ.get("TP_OPTION_LIST"):   # explicit options after the reference, then hull order to fill MAX_OPTIONS
  forced = [int(c) for c in os.environ["TP_OPTION_LIST"].split(",")]
  options = [REF] + forced + [c for c, _ in freq.most_common() if c != REF and c not in forced]
  options = options[:MAX_OPTIONS]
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
  pad = lambda v: np.concatenate([v, np.zeros(NF - NB)])
  m = {'r0': pad(ridge(F[:, :NB], r_ref, 1 / r_ref)), 'w0': pad(ridge(F[:, :NB], w_ref, 1 / w_ref)), 'dr': [], 'dw': []}
  for o, j in enumerate(col):
    if o == 0: m['dr'].append(np.zeros(NF)); m['dw'].append(np.zeros(NF)); continue
    m['dr'].append(relative(F, R[:, j] / r_ref - 1, REL_RIDGE))
    m['dw'].append(relative(F, W[:, j] / w_ref - 1, REL_RIDGE))
  return refine(m, F, R, W) if REGRET > 0 else m

REGRET = float(os.environ.get("TP_REGRET", "0"))            # strength of the decision-regret refinement (0: off)
REGRET_PRICES = np.array([3, 1, 0.3, 0.1, 0.03, 0.01])

def refine(m, F, R, W, tau=0.003, iters=300):
  """Decision-regret refinement of the option rate changes. The ridge fit minimises each option's own
  prediction error, but a block only needs the options ranked right at its price: a 1 % error that
  swaps two neighbouring options costs more than a 5 % error shared by all. With softmin choices over
  the model's Lagrangian at prices spanning fast to slow, minimise the expected realised R_eq + price W
  over each tile's oracle, plus REGRET-weighted distance from the ridge coefficients (in units of each
  feature's spread). Only dr moves; the fitted work changes and reference rate stay as they are."""
  from scipy.optimize import minimize
  P = F / F[:, :1]                                     # per-pixel features, n x k
  r = np.maximum(F @ m['r0'], 1); w = np.maximum(F @ m['w0'], 1)
  O = len(col); n, kf = P.shape
  D0 = np.array(m['dr']); DW = np.array(m['dw'])
  sd = P.std(0); sd[0] = 1; sd[sd == 0] = 1
  scale = np.median(R[:, col[0]] / W[:, col[0]])
  Rc, Wc = R[:, col], W[:, col]
  dwp = P @ DW.T                                       # n x O modelled relative work changes
  def loss(x):
    D = D0.copy(); D[1:] = x.reshape(O - 1, kf) / sd
    drp = P @ D.T                                      # n x O
    total = 0.0; grad = np.zeros_like(D)
    for mu in scale * REGRET_PRICES:
      C = Rc + mu * Wc
      oracle = C.min(1, keepdims=True)
      Cn = C / oracle
      model = (r[:, None] * drp + mu * w[:, None] * dwp) / oracle
      s = -model / tau; s -= s.max(1, keepdims=True)
      pi = np.exp(s); pi /= pi.sum(1, keepdims=True)
      E = (pi * Cn).sum(1)
      total += (E - 1).sum()
      g = -pi * (Cn - E[:, None]) / tau                # dE/dmodel
      grad += (g * (r[:, None] / oracle)).T @ P        # O x k
    X = (D[1:] - D0[1:]) * sd
    total = total / n + REGRET * (X ** 2).sum()
    gx = grad[1:] / n / sd + 2 * REGRET * X            # chain rule through D = x / sd
    return total, gx.ravel()
  x0 = (D0[1:] * sd).ravel()
  res = minimize(loss, x0, jac=True, method='L-BFGS-B', options={'maxiter': iters})
  D = D0.copy(); D[1:] = res.x.reshape(O - 1, kf) / sd
  m['dr'] = list(D)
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

# ---- optional: option changes fitted on superblocks, the granularity the encoder decides at ----
# TP_SB_DATA: forced encodes from a TINY_TP_SB_STATS build (per-superblock work, bytes, colour SSE and
# features). A superblock's change counts against its share of the tile's reference (so frame-level work
# outside the superblocks does not dilute it), rows weighted by their reference bytes; distortion enters
# as for tiles, R_eq = bytes x exp(-k x (PSNR - PSNR_ref)). r0, w0, the options and budgets stay tile-level.
SB_PATH = os.environ.get("TP_SB_DATA")

def relative_w(F, y, wts, lam):
  X = (F / F[:, :1])[:, 1:]
  w = wts / wts.sum()
  mu = w @ X; sd = np.sqrt(w @ (X - mu) ** 2); sd[sd == 0] = 1
  Z = (X - mu) / sd; ym = w @ y
  b = np.linalg.solve((Z * w[:, None]).T @ Z + lam * np.eye(Z.shape[1]), (Z * w[:, None]).T @ (y - ym)) / sd
  return np.concatenate([[ym - mu @ b], b])

def sb_units(rows_by, tiles, k):
  """(features, R_eq, W) per superblock and option column, R and W relative to the tile reference share."""
  Fs, Rs, Ws, wt, owner = [], [], [], [], []
  for t in tiles:
    cs = rows_by.get(t)
    if not cs or any(c not in cs for c in options): continue
    ref = cs[REF]
    tile_r, tile_w = ref['bytes'], ref['work']
    sr = sum(b[1] for b in ref['sb']) or 1; sw = sum(b[0] for b in ref['sb']) or 1
    for b in range(16):
      rb = ref['sb'][b]
      if rb[1] <= 0 or rb[0] <= 0: continue
      psnr_ref = 10 * math.log10(255 ** 2 * 3 * 4096 / max(rb[2], 1))
      Rrow, Wrow = [], []
      for c in options:
        x = cs[c]['sb'][b]
        psnr = 10 * math.log10(255 ** 2 * 3 * 4096 / max(x[2], 1))
        Rrow.append(x[1] * math.exp(-k * (psnr - psnr_ref)) * tile_r / sr)
        Wrow.append(x[0] * tile_w / sw)
      Fs.append(rb[3:]); Rs.append(Rrow); Ws.append(Wrow); wt.append(rb[1]); owner.append(t)
  return np.array(Fs, float), np.array(Rs), np.array(Ws), np.array(wt, float), owner

if SB_PATH:
  sb_by = collections.defaultdict(dict)   # q -> id -> c -> row
  for r in map(json.loads, open(SB_PATH)):
    if r.get('mask') or 'sb' not in r: continue
    sb_by[r['q']].setdefault(r['id'], {})[r['c']] = r
  def fit_sb(Fs, Rs, Ws, wt):
    dr, dw = [np.zeros(NF)], [np.zeros(NF)]
    for o in range(1, len(options)):
      dr.append(relative_w(Fs, Rs[:, o] / Rs[:, 0] - 1, wt, REL_RIDGE))
      dw.append(relative_w(Fs, Ws[:, o] / Ws[:, 0] - 1, wt, REL_RIDGE))
    return dr, dw
  print('superblock-level option changes; held-out superblock decision regret % (tile fit / superblock fit) over the oracle:')
  for q, (tiles, F, R, W, k) in data.items():
    Fs, Rs, Ws, wt, owner = sb_units(sb_by[q], tiles, k)
    half = np.array([zlib.crc32(t.encode()) & 1 for t in owner])
    tr, te = half == 0, half == 1
    m_tile = fit(*(lambda idx: (F[idx], R[idx], W[idx]))(np.array([zlib.crc32(t.encode()) & 1 == 0 for t in tiles])))
    dr, dw = fit_sb(Fs[tr], Rs[tr], Ws[tr], wt[tr])
    row = []
    for price in (4.0, 1.0, 0.25):   # x the tile's bytes per work: fast to slow
      def cost_sb(i, o, mu): return Rs[i, o] + mu * Ws[i, o]
      res = []
      for (pdr, pdw) in ((m_tile['dr'], m_tile['dw']), (dr, dw)):
        tot = orc = 0
        for i in np.nonzero(te)[0]:
          mu = price * Rs[i, 0] / Ws[i, 0]
          p = Fs[i] / Fs[i, 0]
          o = int(np.argmin([Rs[i, 0] * (pdr[j] @ p) + mu * Ws[i, 0] * (pdw[j] @ p) for j in range(len(options))]))
          tot += cost_sb(i, o, mu); orc += min(cost_sb(i, j, mu) for j in range(len(options)))
        res.append(100 * (tot / orc - 1))
      row.append('%5.2f/%5.2f' % tuple(res))
    print(f'  q{q} ({len(Fs)} superblocks): ' + '  '.join(row))
  for q, (tiles, F, R, W, k) in data.items():
    Fs, Rs, Ws, wt, owner = sb_units(sb_by[q], tiles, k)
    models[q]['dr'], models[q]['dw'] = fit_sb(Fs, Rs, Ws, wt)
basis = np.linalg.pinv(np.stack([np.interp(QUALITIES, KNOTS, e) for e in np.eye(len(KNOTS))], 1))   # knots x grid points
models = {k: {part: np.tensordot(row, np.array([models[q][part] for q in QUALITIES]), 1) for part in ('r0', 'w0', 'dr', 'dw')}
          for k, row in zip(KNOTS, basis)}
F_all = np.concatenate([F for tiles, F, R, W, k in data.values()])
typical = [round(65536 * v) for v in np.sqrt(((F_all / F_all[:, :1]) ** 2).mean(0))]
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
def q24(v):   # Q24 int32; three_price.hpp rounds it for the encoder at compile time (pack_models)
  out = [round(x * 2 ** 24) for x in v]
  assert all(abs(x) < 2 ** 31 for x in out), 'coefficient does not fit Q24 int32'
  return out
for m in models.values():
  m['r0'], m['w0'] = q24(m['r0']), q24(m['w0'])
  m['dr'] = [q24(v) for v in m['dr']]; m['dw'] = [q24(v) for v in m['dw']]
lines = ['// Generated by bench/three_price/calibrate.py from ' + os.path.basename(cal_path) + ': do not edit.',
         '// Options (joint configurations) and, per quality knot, the reference rate and work (linear in the',
         '// block features) and every option\'s relative change (linear in per-pixel features), Q24 int32.',
         f'inline constexpr Calibration calibration{{{int(budget_min)}, {int(budget_mid)}, {int(budget_max)}, {len(options)}, {{{", ".join(map(str, options))}}}, {fmt(typical)}, {{']
cells = []
for q in KNOTS:
  m = models[q]
  dr = ', '.join(fmt(v) for v in m['dr']); dw = ', '.join(fmt(v) for v in m['dw'])
  cells.append(f'  {{  // q{q}\n    {fmt(m["r0"])},\n    {fmt(m["w0"])},\n    {{{dr}}},\n    {{{dw}}}}}')
lines.append(',\n'.join(cells))
lines.append('}};')
open(out, 'w').write('\n'.join(lines) + '\n')
print(f'budget_min {budget_min:.0f}  budget_mid {budget_mid:.0f}  budget_max {budget_max:.0f}  ratio {budget_max / budget_min:.2f}  -> {out}')
