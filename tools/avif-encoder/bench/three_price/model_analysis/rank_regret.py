"""Ranking regret of the installed model at tile, 64x64 and 32x32 level on per-32x32 forced-encode data.
usage: rank_regret.py three_price_tables.inc QB_DATA.jsonl[.gz] ...
For each unit and price the model picks among its own options (R_o = R0 (1 + dr_o.f/area), W_o likewise,
argmin R_o + mu W_o; no coupling, dither or loop corrections). Reported: realised cost of that pick over
the oracle within the same options (ranking regret), and the oracle within the options over all 131
configurations (set regret)."""
import gzip, json, re, sys, collections
import numpy as np
K = {35: 0.085, 45: 0.085, 55: 0.078, 65: 0.073, 75: 0.071, 85: 0.076, 95: 0.080}
QS = [35, 45, 55, 65, 75, 85, 95]; REF = 128; NC = 131; NF = 10
PRICES = [8, 4, 2, 1, 0.5, 0.25, 0.125]
txt = re.sub(r'//[^\n]*', '', open(sys.argv[1]).read())
head = re.search(r'calibration\{(\d+), (\d+), (\d+), (\d+), \{([\d, ]+)\}', txt)
opts = [int(v) for v in head.group(5).split(',')]; NO = len(opts)
nums = [int(v) for v in re.findall(r'-?\d+', txt[head.end():])]
per = 2 * NF + 2 * 16 * NF
model = {}
for i, q in enumerate(QS):
  a = np.array(nums[i * per:(i + 1) * per], float) / 2 ** 24
  model[q] = dict(r0=a[:NF], w0=a[NF:2 * NF], dr=a[2 * NF:2 * NF + 16 * NF].reshape(16, NF)[:NO],
                  dw=a[2 * NF + 16 * NF:].reshape(16, NF)[:NO])
op = lambda p: gzip.open(p, 'rt') if p.endswith('.gz') else open(p)
cells = collections.defaultdict(dict); feats = {}
for path in sys.argv[2:]:
  for line in op(path):
    r = json.loads(line); qb = r['qb']
    cells[(r['id'], r['q'])][r['c']] = np.array([b[:3] for b in qb], float)
    if r['c'] == 0: feats[r['id']] = np.array([b[3:3 + NF] for b in qb], float)
def groups(kind):
  if kind == 'tile': return [list(range(64))]
  if kind == 'sb': return [[(2 * sy + dy) * 8 + 2 * sx + dx for dy in (0, 1) for dx in (0, 1)] for sy in range(4) for sx in range(4)]
  return [[i] for i in range(64)]
print('mean %% over cells; per level: ranking regret (model pick vs best of its options) / set regret (best of options vs all 131)')
print('level  ' + ' '.join(f'{"p=" + str(p):>13s}' for p in PRICES))
for kind in ('tile', 'sb', 'qb'):
  G = groups(kind); rk = np.zeros(len(PRICES)); st = np.zeros(len(PRICES)); n = 0
  for (tid, q), cs in cells.items():
    if len(cs) < NC: continue
    m = model[q]
    D = np.stack([cs[c] for c in range(NC)])          # [NC, 64, 3] work, bits, sse
    W = np.stack([D[:, g, 0].sum(1) for g in G], 1); B = np.stack([D[:, g, 1].sum(1) for g in G], 1)
    S = np.stack([D[:, g, 2].sum(1) for g in G], 1)
    npx = 3 * 1024 * np.array([len(g) for g in G])
    psnr = 10 * np.log10(255.0 ** 2 * npx / np.maximum(S, 1)); R = B * np.exp(-K[q] * (psnr - psnr[REF]))
    F = np.stack([feats[tid][g].sum(0) for g in G])   # [units, NF]
    R0 = np.maximum(F @ m['r0'], 0) * 8; W0 = np.maximum(F @ m['w0'], 0)
    P = F / np.maximum(F[:, :1], 1)
    Rm = R0[None] * (1 + m['dr'] @ P.T); Wm = W0[None] * (1 + m['dw'] @ P.T)   # [NO, units]
    mu0 = B[REF].sum() / max(W[REF].sum(), 1)
    for j, p in enumerate(PRICES):
      mu = p * mu0
      C = R + mu * W
      pick = np.argmin(Rm + mu * Wm, 0)
      got = C[[opts[k] for k in pick], np.arange(C.shape[1])].sum()
      best_o = C[opts].min(0).sum(); best = C.min(0).sum()
      rk[j] += got / best_o - 1; st[j] += best_o / best - 1
    n += 1
  print(f'{kind:5s}  ' + ' '.join(f'{100 * a / n:6.2f}/{100 * b / n:5.2f}' for a, b in zip(rk, st)))
