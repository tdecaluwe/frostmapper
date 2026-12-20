"""Option-set selection at the granularity the encoder decides at.
usage: select_options.py QB_DATA.jsonl[.gz] [...]

QB data: forced encodes of every joint configuration (TP_CONFIGS=131) from the per-32x32 stats build
(model_analysis/qb_stats.diff): per 32x32 block its work, bits and colour SSE; features once per tile.

A unit is a whole tile (today's criterion is close to this: how often a configuration is on a tile's
hull), a 64x64 superblock, or a 32x32 block. Every configuration's unit cost at price mu is
    R_eq + mu W,   R_eq = bits x exp(-k (PSNR_unit - PSNR_unit,ref)),
mu = p x (the tile's reference bits per reference work), p on a log grid from fast to slow. An option set
S (always holding the reference, configuration 128) costs  sum over units of min over S  -  the oracle in
which every unit takes its best member of S. Greedy forward selection adds the configuration that
lowers the mean relative regret over the 131-configuration oracle most; each (tile, quality) counts once.
The oracle assumes perfect per-unit ranking: it bounds what a set can give, it does not price the model.
"""
import gzip, json, math, sys, collections
import numpy as np

K = {35: 0.085, 45: 0.085, 55: 0.078, 65: 0.073, 75: 0.071, 85: 0.076, 95: 0.080}
REF, NOPT, NC = 128, 16, 131
PRICES = [8, 4, 2, 1, 0.5, 0.25, 0.125]

def opener(p): return gzip.open(p, 'rt') if p.endswith('.gz') else open(p)

cells = collections.defaultdict(dict)   # (id, q) -> c -> (work[64], bits[64], sse[64])
for path in sys.argv[1:]:
  for line in opener(path):
    r = json.loads(line)
    qb = r['qb']
    cells[(r['id'], r['q'])][r['c']] = (np.array([b[0] for b in qb], float), np.array([b[1] for b in qb], float),
                                        np.array([b[2] for b in qb], float))
keys = [k for k, v in cells.items() if len(v) == NC]
print(f'{len(keys)} complete (tile, quality) cells of {len(cells)}', flush=True)

# unit groupings of the 64 blocks (row-major 8x8 grid of 32x32 blocks)
def groups(kind):
  if kind == 'tile': return [list(range(64))]
  if kind == 'sb': return [[(2 * sy + dy) * 8 + 2 * sx + dx for dy in (0, 1) for dx in (0, 1)] for sy in range(4) for sx in range(4)]
  return [[i] for i in range(64)]

def name(c):
  if c == 128: return 'cheap'
  if c > 128: return f'lb{c - 129}'
  return f'{c // 32}{c // 8 % 4}{c // 2 % 4}{"+" if c % 2 else "-"}'

def unit_costs(kind):
  """(C [NC, prices, units] of R_eq + mu W over all cells, start index of each cell's units, per-cell oracle [prices, cells])"""
  G = groups(kind)
  parts = []
  for key in keys:
    q = key[1]; cs = cells[key]
    W = np.array([[cs[c][0][g].sum() for g in G] for c in range(NC)])
    B = np.array([[cs[c][1][g].sum() for g in G] for c in range(NC)])
    S = np.array([[cs[c][2][g].sum() for g in G] for c in range(NC)])
    npx = 3 * 1024 * np.array([len(g) for g in G])
    psnr = 10 * np.log10(255.0 ** 2 * npx / np.maximum(S, 1))
    R = B * np.exp(-K[q] * (psnr - psnr[REF]))
    mu0 = B[REF].sum() / max(W[REF].sum(), 1)
    parts.append(np.stack([R + p * mu0 * W for p in PRICES], 1))
  C = np.concatenate(parts, 2)
  starts = np.cumsum([0] + [x.shape[2] for x in parts[:-1]])
  oracle = np.add.reduceat(C.min(0), starts, axis=1)
  return C, starts, oracle

def regret_of(Cs, M):
  C, starts, oracle = Cs
  return 100 * (np.add.reduceat(M, starts, axis=1) / oracle - 1).mean(1)

def regret(Cs, S):
  return regret_of(Cs, Cs[0][list(S)].min(0))

def greedy(Cs, n=NOPT):
  C = Cs[0]
  S = [REF]; M = C[REF].copy()
  while len(S) < n:
    best = None
    for c in range(NC):
      if c in S: continue
      r = regret_of(Cs, np.minimum(M, C[c])).mean()
      if best is None or r < best[0]: best = (r, c)
    S.append(best[1]); M = np.minimum(M, C[best[1]])
    print(f'    +{best[1]:3d} {name(best[1])}  regret {best[0]:.3f} %', flush=True)
  return S

def swap(Cs, S):
  """1-exchange local search: replace any member but the reference by any other configuration while it helps"""
  C = Cs[0]; S = list(S)
  cur = regret(Cs, S).mean()
  improved = True
  while improved:
    improved = False
    for i in range(1, len(S)):
      M = C[[c for j, c in enumerate(S) if j != i]].min(0)
      best = (cur, None)
      for c in range(NC):
        if c in S: continue
        r = regret_of(Cs, np.minimum(M, C[c])).mean()
        if r < best[0] - 1e-9: best = (r, c)
      if best[1] is not None:
        print(f'    swap {name(S[i])} -> {name(best[1])}  regret {cur:.3f} -> {best[0]:.3f} %', flush=True)
        S[i] = best[1]; cur = best[0]; improved = True
  return S

current = [128, 0, 1, 9, 96, 32, 98, 25, 2, 127, 102, 8, 64, 6, 31, 130]
costs = {k: unit_costs(k) for k in ('tile', 'sb', 'qb')}
sets = {'current (hull frequency)': current}
for k in ('tile', 'sb', 'qb'):
  print(f'greedy at {k} level:', flush=True)
  sets[f'greedy {k}'] = greedy(costs[k])
  print(f'swap refinement at {k} level:', flush=True)
  sets[f'greedy+swap {k}'] = swap(costs[k], sets[f'greedy {k}'])
print('\noracle regret % of each 16-option set, mean over prices (fast .. slow per level below)')
print(f'{"set":28s} {"tile":>8s} {"sb":>8s} {"32x32":>8s}')
for s, S in sets.items():
  print(f'{s:28s} ' + ' '.join(f'{regret(costs[k], S).mean():8.3f}' for k in ('tile', 'sb', 'qb')))
for s, S in sets.items():
  print(f'{s:28s} ' + ','.join(map(str, S)))
  print(f'{"":28s} ' + ' '.join(name(c) for c in S))
  for k in ('tile', 'sb', 'qb'):
    print(f'{"":28s}   {k:4s} by price ' + ' '.join(f'{v:6.2f}' for v in regret(costs[k], S)))
