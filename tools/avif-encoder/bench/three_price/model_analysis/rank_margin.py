"""Winner's-curse margins: realised regret of the model's picks when each option's predicted relative rate
change is shifted by its measured bias plus kappa x its spread (per quality grid point), fitted on one half
of the tiles and scored on the other.
usage: rank_margin.py TABLES.inc LEVEL QB_DATA.jsonl[.gz] ...   (LEVEL sb or qb)
Prints, per kappa, the held-out realised regret over the 131-configuration oracle by price, and writes the
margins fitted on all tiles for the best kappa to margins_<LEVEL>.json (option -> quality -> margin)."""
import gzip, json, re, sys, collections, zlib
import numpy as np

K = {35: 0.085, 45: 0.085, 55: 0.078, 65: 0.073, 75: 0.071, 85: 0.076, 95: 0.080}
QS = [35, 45, 55, 65, 75, 85, 95]; REF = 128; NC = 131; NF = 10
PRICES = [8, 4, 2, 1, 0.5, 0.25, 0.125]
KAPPAS = [None, 0, 0.25, 0.5, 0.75, 1.0, 1.5, 2.0]   # None: no margin at all; 0: bias only

txt = re.sub(r'//[^\n]*', '', open(sys.argv[1]).read())
h = re.search(r'calibration\{(\d+), (\d+), (\d+), (\d+), \{([\d, ]+)\}', txt)
opts = [int(v) for v in h.group(5).split(',')]; NO = len(opts)
nums = [int(v) for v in re.findall(r'-?\d+', txt[h.end():])]
MAXO = (len(nums) // 7 - 2 * NF) // (2 * NF)
per = 2 * NF + 2 * MAXO * NF
model = {}
for i, q in enumerate(QS):
  a = np.array(nums[i * per:(i + 1) * per], float) / 2 ** 24
  model[q] = dict(r0=a[:NF], w0=a[NF:2 * NF], dr=a[2 * NF:2 * NF + MAXO * NF].reshape(MAXO, NF)[:NO],
                  dw=a[2 * NF + MAXO * NF:].reshape(MAXO, NF)[:NO])
level = sys.argv[2]
op = lambda p: gzip.open(p, 'rt') if p.endswith('.gz') else open(p)
cells = collections.defaultdict(dict); feats = {}
for path in sys.argv[3:]:
  for line in op(path):
    r = json.loads(line); qb = r['qb']
    cells[(r['id'], r['q'])][r['c']] = np.array([b[:3] for b in qb], float)
    if r['c'] == 0: feats[r['id']] = np.array([b[3:3 + NF] for b in qb], float)
G = ([[(2 * sy + dy) * 8 + 2 * sx + dx for dy in (0, 1) for dx in (0, 1)] for sy in range(4) for sx in range(4)]
     if level == 'sb' else [[i] for i in range(64)])

data = []   # per cell: q, half, C [NO,P,U], Rm [NO,U], Wm [NO,U], R0 [U], mu0, oracle [P], residual (actual - predicted relative rate change) [NO,U], weight [U]
for (tid, q), cs in cells.items():
  if len(cs) < NC: continue
  m = model[q]
  D = np.stack([cs[c] for c in range(NC)])
  W = np.stack([D[:, g, 0].sum(1) for g in G], 1); B = np.stack([D[:, g, 1].sum(1) for g in G], 1)
  S = np.stack([D[:, g, 2].sum(1) for g in G], 1)
  npx = 3 * 1024 * np.array([len(g) for g in G])
  psnr = 10 * np.log10(255.0 ** 2 * npx / np.maximum(S, 1)); R = B * np.exp(-K[q] * (psnr - psnr[REF]))
  F = np.stack([feats[tid][g].sum(0) for g in G])
  R0 = np.maximum(F @ m['r0'], 0) * 8; W0 = np.maximum(F @ m['w0'], 0)
  P = F / np.maximum(F[:, :1], 1)
  pr = m['dr'] @ P.T                                   # predicted relative rate change [NO, U]
  Rm = R0[None] * (1 + pr); Wm = W0[None] * (1 + m['dw'] @ P.T)
  ok = R[REF] > 0
  res = np.where(ok[None], R[opts] / np.maximum(R[REF], 1e-9)[None] - 1 - pr, 0)
  mu0 = B[REF].sum() / max(W[REF].sum(), 1)
  C = np.stack([(R + p * mu0 * W)[opts] for p in PRICES], 1)
  orc = np.array([(R + p * mu0 * W).min(0).sum() for p in PRICES])
  data.append(dict(q=q, half=zlib.crc32(tid.encode()) & 1, C=C, Rm=Rm, Wm=Wm, R0=R0, mu0=mu0, orc=orc, res=res,
                   wt=np.where(ok, R[REF], 0)))
print(f'{len(data)} cells, {NO} options, level {level}', flush=True)

def margins(cells_, kappa):
  """per q: [NO] relative-rate margin = weighted bias + kappa x weighted sd of the residual"""
  out = {}
  for q in QS:
    rs = [d['res'] for d in cells_ if d['q'] == q]; ws = [d['wt'] for d in cells_ if d['q'] == q]
    r = np.concatenate(rs, 1); w = np.concatenate(ws)[None]
    mu = (r * w).sum(1) / w.sum(); sd = np.sqrt(((r - mu[:, None]) ** 2 * w).sum(1) / w.sum())
    mg = mu + (kappa or 0) * sd
    mg[opts.index(REF)] = 0
    out[q] = mg if kappa is not None else np.zeros(NO)
  return out

def score(cells_, mg):
  tot = np.zeros(len(PRICES))
  for d in cells_:
    for j, p in enumerate(PRICES):
      mu = p * d['mu0']
      pick = np.argmin(d['Rm'] + d['R0'][None] * mg[d['q']][:, None] + mu * d['Wm'], 0)
      tot[j] += d['C'][pick, j, np.arange(d['C'].shape[2])].sum() / d['orc'][j] - 1
  return 100 * tot / len(cells_)

train = [d for d in data if d['half'] == 0]; test = [d for d in data if d['half'] == 1]
best = None
for kappa in KAPPAS:
  s = (score(test, margins(train, kappa)) + score(train, margins(test, kappa))) / 2
  label = 'no margin' if kappa is None else f'kappa {kappa}'
  print(f'  {label:10s} held-out regret {s.mean():6.3f} %  by price ' + ' '.join(f'{v:5.2f}' for v in s), flush=True)
  if kappa is not None and (best is None or s.mean() < best[0]): best = (s.mean(), kappa)
mg = margins(data, best[1])
json.dump({'kappa': best[1], 'options': opts, 'margin': {str(q): mg[q].tolist() for q in QS}},
          open(f'margins_{level}.json', 'w'))
print('best kappa', best[1])
