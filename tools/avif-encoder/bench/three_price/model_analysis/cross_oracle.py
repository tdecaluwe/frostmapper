"""Is the per-block headroom real or noise? Per-block choices made from one quality's measured outcomes,
applied at a neighbouring quality, at matched measured work (mu solved per tile, rank_budget.solve).
usage: cross_oracle.py LEVEL QB_DATA.jsonl[.gz] ...
Rows (% R_eq over the per-unit oracle of the scored quality): the per-unit oracle (0 by construction),
choices transferred from the neighbouring quality, the hindsight best single configuration per tile."""
import gzip, json, sys, collections
import numpy as np
sys.path.insert(0, __import__('os').path.dirname(__file__))
from rank_budget import solve, K, REF, NC, BUDGETS
level = sys.argv[1]
op = lambda p: gzip.open(p, 'rt') if p.endswith('.gz') else open(p)
cells = collections.defaultdict(dict)
for path in sys.argv[2:]:
  for line in op(path):
    r = json.loads(line)
    cells[(r['id'], r['q'])][r['c']] = np.array([b[:3] for b in r['qb']], float)
G = ([[(2 * sy + dy) * 8 + 2 * sx + dx for dy in (0, 1) for dx in (0, 1)] for sy in range(4) for sx in range(4)]
     if level == 'sb' else [[i] for i in range(64)])
def units(key):
  cs = cells[key]; q = key[1]
  D = np.stack([cs[c] for c in range(NC)])
  W = np.stack([D[:, g, 0].sum(1) for g in G], 1); B = np.stack([D[:, g, 1].sum(1) for g in G], 1)
  S = np.stack([D[:, g, 2].sum(1) for g in G], 1)
  npx = 3 * 1024 * np.array([len(g) for g in G])
  psnr = 10 * np.log10(255.0 ** 2 * npx / np.maximum(S, 1))
  return W, B * np.exp(-K[q] * (psnr - psnr[REF]))
pairs = [(45, 55), (55, 45), (55, 65), (65, 55), (65, 75), (75, 65), (75, 85), (85, 75)]
tr = np.zeros(len(BUDGETS)); un = np.zeros(len(BUDGETS)); n = 0
for (tid, q), cs in list(cells.items()):
  for qa, qb in pairs:
    if q != qb or (tid, qa) not in cells or len(cs) < NC or len(cells[(tid, qa)]) < NC: continue
    W, R = units((tid, qb)); Wa, Ra = units((tid, qa)); idx = np.arange(W.shape[1])
    # transferred: scores from quality qa (rate scaled to qb's reference so mu means the same), work measured at qb
    Ra = Ra * (R[REF].sum() / max(Ra[REF].sum(), 1e-9)); Wa = Wa * (W[REF].sum() / max(Wa[REF].sum(), 1e-9))
    Wt, Rt = W.sum(1, keepdims=True), R.sum(1, keepdims=True)
    for j, b in enumerate(BUDGETS):
      target = b * W[REF].sum()
      o, _ = solve(R, W, W, target, lambda p: R[p, idx].sum())
      t, _ = solve(Ra, Wa, W, target, lambda p: R[p, idx].sum())
      u, _ = solve(Rt, Wt, Wt, target, lambda p: Rt[p, 0].sum())
      tr[j] += t / o - 1; un[j] += u / o - 1
    n += 1
print(f'{n} (tile, quality) cells, level {level}; % R_eq over the per-unit oracle at matched work')
print('budget x                 ' + ' '.join(f'{b:7}' for b in BUDGETS))
print('transferred per-unit     ' + ' '.join(f'{100 * v / n:7.2f}' for v in tr))
print('best single config/tile  ' + ' '.join(f'{100 * v / n:7.2f}' for v in un))
