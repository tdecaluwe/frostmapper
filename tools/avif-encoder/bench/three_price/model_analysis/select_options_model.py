"""Option-set selection by what the model achieves with the set: set regret and ranking regret together.
usage: select_options_model.py ALL_OPTIONS_TABLES.inc LEVEL QB_DATA.jsonl[.gz] ...
  ALL_OPTIONS_TABLES.inc: calibrate.py output with TP_OPTIONS=131 (every configuration fitted; each option's
  coefficients are fitted on their own, so any subset keeps the same coefficients without refitting).
  LEVEL: sb (64x64) or qb (32x32), the unit a pick is made and scored on.
A unit picks the member of S with the least modelled R + mu W (as the encoder, without coupling, dither or
loop corrections) and pays its measured R_eq + mu W. Score: mean relative cost over the 131-configuration
oracle, over (tile, quality) cells and prices. Greedy forward selection to 16 (the reference fixed),
then 1-exchange swaps until none helps. Adding an option can raise the score (a mis-ranked option steals
blocks), so this is not submodular: the swap pass matters more here than for the oracle criterion.
"""
import gzip, json, re, sys, collections
import numpy as np

K = {35: 0.085, 45: 0.085, 55: 0.078, 65: 0.073, 75: 0.071, 85: 0.076, 95: 0.080}
QS = [35, 45, 55, 65, 75, 85, 95]; REF = 128; NC = 131; NF = 10; NSET = 16
PRICES = [8, 4, 2, 1, 0.5, 0.25, 0.125]
CURRENT = [128, 0, 1, 9, 96, 32, 98, 25, 2, 127, 102, 8, 64, 6, 31, 130]

txt = re.sub(r'//[^\n]*', '', open(sys.argv[1]).read())
h = re.search(r'calibration\{(\d+), (\d+), (\d+), (\d+), \{([\d, ]+)\}', txt)
opts = [int(v) for v in h.group(5).split(',')]; NO = len(opts)
nums = [int(v) for v in re.findall(r'-?\d+', txt[h.end():])]
per = 2 * NF + 2 * NO * NF
model = {}
for i, q in enumerate(QS):
  a = np.array(nums[i * per:(i + 1) * per], float) / 2 ** 24
  model[q] = dict(r0=a[:NF], w0=a[NF:2 * NF], dr=a[2 * NF:2 * NF + NO * NF].reshape(NO, NF),
                  dw=a[2 * NF + NO * NF:].reshape(NO, NF))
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

Cs, Ms, ORs = [], [], []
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
  Rm = R0[None] * (1 + m['dr'] @ P.T); Wm = W0[None] * (1 + m['dw'] @ P.T)      # [NO, units]
  mu0 = B[REF].sum() / max(W[REF].sum(), 1)
  Cs.append(np.stack([(R + p * mu0 * W)[opts] for p in PRICES], 1).astype(np.float32))   # [NO, P, U]
  Ms.append(np.stack([Rm + p * mu0 * Wm for p in PRICES], 1).astype(np.float32))
  ORs.append(np.stack([(R + p * mu0 * W).min(0).sum() for p in PRICES]))
starts = np.cumsum([0] + [c.shape[2] for c in Cs[:-1]])
C = np.concatenate(Cs, 2); M = np.concatenate(Ms, 2); OR = np.stack(ORs, 1)   # OR [P, cells]
del Cs, Ms
print(f'{OR.shape[1]} cells, {C.shape[2]} units, {NO} fitted options', flush=True)
idx = {c: i for i, c in enumerate(opts)}

def score_from(cost):
  return 100 * (np.add.reduceat(cost, starts, axis=1) / OR - 1).mean(1)

def state(S):
  I = [idx[c] for c in S]
  k = M[I].argmin(0)
  return np.take_along_axis(M[I], k[None], 0)[0], np.take_along_axis(C[I], k[None], 0)[0]

def best_add(bm, bc, exclude):
  best = None
  for j, c in enumerate(opts):
    if c in exclude: continue
    take = M[j] < bm
    r = score_from(np.where(take, C[j], bc)).mean()
    if best is None or r < best[0]: best = (r, c)
  return best

def name(c):
  if c == 128: return 'cheap'
  if c > 128: return f'lb{c - 129}'
  return f'{c // 32}{c // 8 % 4}{c // 2 % 4}{"+" if c % 2 else "-"}'

def report(label, S):
  bm, bc = state(S)
  print(f'{label:24s} {score_from(bc).mean():6.3f} %  by price ' + ' '.join(f'{v:5.2f}' for v in score_from(bc)) +
        '  | ' + ' '.join(name(c) for c in S), flush=True)

report('current', [c for c in CURRENT if c in idx])
report('reference only', [REF])
S = [REF]
bm, bc = state(S)
while len(S) < NSET:
  r, c = best_add(bm, bc, S)
  S.append(c); bm, bc = state(S)
  print(f'  +{name(c):6s} {r:.3f} %', flush=True)
report('greedy', S)
cur = score_from(state(S)[1]).mean(); improved = True
while improved:
  improved = False
  for i in range(1, len(S)):
    rest = S[:i] + S[i + 1:]
    bm, bc = state(rest)
    r, c = best_add(bm, bc, S)
    if r < cur - 1e-6:
      print(f'  swap {name(S[i])} -> {name(c)}  {cur:.3f} -> {r:.3f} %', flush=True)
      S[i] = c; cur = r; improved = True
report('greedy+swap', S)
print(','.join(map(str, S)))
