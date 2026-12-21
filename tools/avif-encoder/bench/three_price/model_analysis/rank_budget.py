"""Ranking regret at matched work, as the encoder runs: mu is solved per (tile, quality) so the model's picks
spend a work budget (measured), and the realised R_eq is compared with the oracle's at the same work (the
oracle solves its own mu over all 131 configurations and interpolates on its lower convex hull).
usage: rank_budget.py LEVEL QB_DATA.jsonl[.gz] ... -- NAME=TABLES.inc[:c,c,...] ...
  a set after ':' restricts the options to those configurations (the tables must hold them).
Budgets are multiples of the reference option's measured work."""
import gzip, json, re, sys, collections
import numpy as np

K = {35: 0.085, 45: 0.085, 55: 0.078, 65: 0.073, 75: 0.071, 85: 0.076, 95: 0.080}
QS = [35, 45, 55, 65, 75, 85, 95]; REF = 128; NC = 131; NF = 10
BUDGETS = [1.0, 1.25, 1.5, 2.0, 3.0, 5.0]

def load_tables(path):
  txt = re.sub(r'//[^\n]*', '', open(path).read())
  h = re.search(r'calibration\{(\d+), (\d+), (\d+), (\d+), \{([\d, ]+)\}', txt)
  opts = [int(v) for v in h.group(5).split(',')]; NO = len(opts)
  nums = [int(v) for v in re.findall(r'-?\d+', txt[h.end():])]
  MAXO = (len(nums) // 7 - 2 * NF) // (2 * NF); per = 2 * NF + 2 * MAXO * NF
  model = {}
  for i, q in enumerate(QS):
    a = np.array(nums[i * per:(i + 1) * per], float) / 2 ** 24
    model[q] = dict(r0=a[:NF], w0=a[NF:2 * NF], dr=a[2 * NF:2 * NF + MAXO * NF].reshape(MAXO, NF)[:NO],
                    dw=a[2 * NF + MAXO * NF:].reshape(MAXO, NF)[:NO])
  return opts, model

def solve(score_r, score_w, W, target, picks_cost):
  """bisect mu (log) so the measured work of argmin(score_r + mu score_w) meets target; return realised R"""
  lo, hi = -30.0, 30.0
  def at(lm):
    pick = np.argmin(score_r + np.exp(lm) * score_w, 0)
    return pick, W[pick, np.arange(W.shape[1])].sum()
  p_hi, w_hi = at(hi)          # dearest work: fewest work
  if w_hi >= target: return picks_cost(p_hi), w_hi
  p_lo, w_lo = at(lo)
  if w_lo <= target: return picks_cost(p_lo), w_lo
  for _ in range(40):
    mid = (lo + hi) / 2; p, w = at(mid)
    if w > target: lo, p_lo, w_lo = mid, p, w
    else: hi, p_hi, w_hi = mid, p, w
  # interpolate between the two bracketing allocations (time sharing)
  r_lo, r_hi = picks_cost(p_lo), picks_cost(p_hi)
  t = (target - w_hi) / max(w_lo - w_hi, 1e-9)
  return r_hi + t * (r_lo - r_hi), target

if __name__ == '__main__':
  argv = sys.argv[1:]; level = argv[0]; sep = argv.index('--')
  files, specs = argv[1:sep], argv[sep + 1:]
  op = lambda p: gzip.open(p, 'rt') if p.endswith('.gz') else open(p)
  cells = collections.defaultdict(dict); feats = {}
  for path in files:
    for line in op(path):
      r = json.loads(line); qb = r['qb']
      cells[(r['id'], r['q'])][r['c']] = np.array([b[:3] for b in qb], float)
      if r['c'] == 0: feats[r['id']] = np.array([b[3:3 + NF] for b in qb], float)
  G = ([[(2 * sy + dy) * 8 + 2 * sx + dx for dy in (0, 1) for dx in (0, 1)] for sy in range(4) for sx in range(4)]
       if level == 'sb' else [[i] for i in range(64)])
  units = []
  for (tid, q), cs in cells.items():
    if len(cs) < NC: continue
    D = np.stack([cs[c] for c in range(NC)])
    W = np.stack([D[:, g, 0].sum(1) for g in G], 1); B = np.stack([D[:, g, 1].sum(1) for g in G], 1)
    S = np.stack([D[:, g, 2].sum(1) for g in G], 1)
    npx = 3 * 1024 * np.array([len(g) for g in G])
    psnr = 10 * np.log10(255.0 ** 2 * npx / np.maximum(S, 1)); R = B * np.exp(-K[q] * (psnr - psnr[REF]))
    F = np.stack([feats[tid][g].sum(0) for g in G])
    units.append((tid, q, W, R, F))
  print(f'{len(units)} cells, level {level}; % R_eq over the 131-configuration oracle at matched measured work', flush=True)
  print(f'{"set":22s} ' + ' '.join(f'{"x" + str(b):>7s}' for b in BUDGETS) + '   mean')
  oracle = {}
  for tid, q, W, R, F in units:
    idx = np.arange(W.shape[1])
    oracle[(tid, q)] = [solve(R, W, W, b * W[REF].sum(), lambda p: R[p, idx].sum())[0] for b in BUDGETS]
  # one configuration per tile: hindsight best (time sharing between two on the tile hull), and the model's pick
  tot = np.zeros(len(BUDGETS))
  for tid, q, W, R, F in units:
    Wt, Rt = W.sum(1, keepdims=True), R.sum(1, keepdims=True)
    for j, b in enumerate(BUDGETS):
      r, _ = solve(Rt, Wt, Wt, b * W[REF].sum(), lambda p: Rt[p, 0].sum())
      tot[j] += r / oracle[(tid, q)][j] - 1
  tot = 100 * tot / len(units)
  print(f'{"tile-uniform oracle":22s} ' + ' '.join(f'{v:7.2f}' for v in tot) + f'  {tot.mean():6.2f}', flush=True)
  for spec in specs:
    name, rest = spec.split('=', 1)
    path, _, subset = rest.partition(':')
    opts, model = load_tables(path)
    keep = [i for i, c in enumerate(opts) if not subset or c in set(map(int, subset.split(',')))]
    tot = np.zeros(len(BUDGETS)); n = 0
    for tid, q, W, R, F in units:
      m = model[q]; idx = np.arange(W.shape[1])
      if name.endswith('@tile'): F, W, R = F.sum(0, keepdims=True), W.sum(1, keepdims=True), R.sum(1, keepdims=True); idx = np.arange(1)
      R0 = np.maximum(F @ m['r0'], 0); W0 = np.maximum(F @ m['w0'], 0)
      P = F / np.maximum(F[:, :1], 1)
      Rm = (R0[None] * (1 + m['dr'] @ P.T))[keep]; Wm = (W0[None] * (1 + m['dw'] @ P.T))[keep]
      cols = [opts[i] for i in keep]
      Wc, Rc = W[cols], R[cols]
      for j, b in enumerate(BUDGETS):
        r, _ = solve(Rm, Wm, Wc, b * W[REF].sum(), lambda p: Rc[p, idx].sum())
        tot[j] += r / oracle[(tid, q)][j] - 1
      n += 1
    tot = 100 * tot / n
    print(f'{name:22s} ' + ' '.join(f'{v:7.2f}' for v in tot) + f'  {tot.mean():6.2f}', flush=True)
