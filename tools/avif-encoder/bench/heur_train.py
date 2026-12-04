#!/usr/bin/env python3
"""Learned photo-mode rules (HEURISTICS.md): a cost-sensitive shallow decision tree per tool per tier, or one joint tree
whose leaves hold a whole 8-tool vector. numpy only.

Loss (per tile, relative to today's encode; larger utility = better; see utility()):
  size      ds (ln size at equal PSNR), soft-thresholded by the tile's noise band z * max(se_tile, sd_null(layer));
            a loss (ds > 0) on cartography costs W_LOSS (default 15) x a gain of the same size
  read      each readability metric (text_ssim, glyph_flip, line_de, edge_ret, ringing, stray) at equal size: a regression
            beyond z noise sd costs READ_PCT (0.5 %) of size per sd, weighted as a loss
  cost      cost_mi ratio above +COST_TOL (0.5 %) is a loss (1 % cost = 1 % size), savings earn COST_GAIN x
  classes   aerial tiles: everything x AERIAL_W (0.1, tie-breaker), losses not amplified;
  layers    weighted equally (each layer's tiles sum to 1)
Search: candidate thresholds = up to N_THR quantiles per feature; depth <= 2 exact (every root split x the best split
of each child), depth 3 = exact depth 2 + the best extra split per leaf. Min leaf size MIN_LEAF tiles.
The candidate set always includes today's rule (a split on today's 'photo' decision), so the tree can only beat it on
the training data; model selection is leave-one-layer-out CV (+ the holdout tiles) with the hard requirement
(heur_eval.accept) on held-out predictions, per layer. A tool whose CV result fails or does not beat today keeps today's rule.

    python3 heur_train.py --tier bal --out rules_bal.json          # per-tool trees, CV report per layer
    python3 heur_train.py --tier bal --joint --out joint_bal.json  # joint tree (per-leaf tool vectors)
"""
import argparse, json, math, os, sys, time
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import common as C, logdb as L, heur_features as F, heur_labels as HL

TOOLS = HL.TOOLS
SPLIT_FEATURES = F.FEATURES + ['photo', 'gphoto', 'aphoto']
CFG = dict(W_LOSS=15.0, W_GAIN=1.0, AERIAL_W=0.1, Z=1.0, READ_PCT=0.005, COST_TOL=0.005, COST_GAIN=0.0,
           N_THR=24, MIN_LEAF=8, MIN_GAIN=1e-4)


# ---------------------------------------------------------------- utility of outcomes
def noise_arrays(Lb, se=None):
  D = Lb.D
  sd = np.array([Lb.noise[p]['ds'] for p in D.provider])
  rsd = {k: np.array([Lb.noise[p][k] for p in D.provider]) for k in HL.READ}
  thr = sd if se is None else np.fmax(np.nan_to_num(se, nan=0.0), sd)
  return thr, rsd


def utility(Lb, o, se=None, cfg=CFG):
  """o: outcome dict (heur_labels.outcomes, or one single-flip delta set as arrays). Returns (n,) utility; 0 = today."""
  D = Lb.D
  thr, rsd = noise_arrays(Lb, se)
  carto = D.kind == 'carto'
  wl = np.where(carto, cfg['W_LOSS'], 1.0)
  ds = np.nan_to_num(o['ds'])
  ds_eff = np.sign(ds) * np.maximum(np.abs(ds) - cfg['Z'] * thr, 0)
  u = np.where(ds_eff > 0, -wl * ds_eff, -cfg['W_GAIN'] * ds_eff)
  for k in HL.READ:
    s = np.where(rsd[k] > 0, rsd[k], np.nan)
    x = np.nan_to_num(np.asarray(o['dr'][k]) / s - cfg['Z'], nan=0.0)
    u -= wl * cfg['READ_PCT'] * np.maximum(x, 0)
  dc = np.nan_to_num(o['dc'])
  u -= wl * np.maximum(dc - cfg['COST_TOL'], 0)
  u += cfg['COST_GAIN'] * np.maximum(-dc, 0)
  u = np.where(carto, u, cfg['AERIAL_W'] * u)
  return u


def layer_weights(D, mask=None):
  w = np.zeros(D.n)
  m = np.ones(D.n, bool) if mask is None else mask
  for p in set(D.provider[m]):
    s = m & (D.provider == p); w[s] = 1.0 / s.sum()
  return w


def flip_outcome(Lb, t):
  """Single flip of tool t from today's baseline, per tile: arrays ds, se, dc, dr."""
  D = Lb.D
  ds = np.zeros(D.n); se = np.zeros(D.n); dc = np.zeros(D.n); dr = {k: np.zeros(D.n) for k in HL.READ}
  for i in range(D.n):
    d = Lb.flip['photo' if D.today[i] else 'map'][t][i]
    if d is None: ds[i] = np.nan; continue
    ds[i], se[i], dc[i] = d['ds'], d['se'], d['dc']
    for k in HL.READ: dr[k][i] = d['dr'][k]
  return dict(ds=ds, se=se, dc=dc, dr=dr)


TODAY = 2          # per-tool leaf value: keep today's state of the tool (photo decision -> map / photo state)


def tool_gain_matrix(Lb, t, cfg=CFG):
  """(n, 3): utility per tile of tool state 0, state 1 and TODAY (0 for today's state; column TODAY is all 0)."""
  D = Lb.D; ti = TOOLS.index(t)
  today_state = HL.today_vectors(D)[:, ti]
  o = flip_outcome(Lb, t); u = utility(Lb, o, o['se'], cfg)
  G = np.zeros((D.n, 3))
  G[np.arange(D.n), 1 - today_state] = u
  return G


def tool_states(tree, D, ti):
  """Per-tool tree -> state per tile (TODAY leaves resolved)."""
  p = predict(tree, D.feat, D.n)
  return np.where(p == TODAY, HL.today_vectors(D)[:, ti], p).astype(np.int64)


def joint_gain_matrix(Lb, vectors, cfg=CFG):
  """(n, K): utility of each tool vector per tile (additive estimate from the nearest baseline, heur_labels.outcomes).
  A vector None = today's vector (utility 0)."""
  D = Lb.D; G = np.zeros((D.n, len(vectors)))
  Vt = HL.today_vectors(D)
  for k, v in enumerate(vectors):
    if v is None: continue
    o = HL.outcomes(Lb, np.tile(np.array(v), (D.n, 1)))
    lab = 'f' + ''.join(map(str, v))
    if lab in D.lad:                            # phase c: measured outcome of the whole vector (from today's baseline ladder)
      for i, B in enumerate(D.lad[lab]):
        if B is None or (Vt[i] == np.array(v)).all(): continue
        d = HL.delta(D.lad['photo' if D.today[i] else 'map'][i], B)
        o['ds'][i], o['dc'][i] = d['ds'], (0 if math.isnan(d['dc']) else d['dc']); o['unknown'][i] = False
        for kk in HL.READ: o['dr'][kk][i] = d['dr'][kk]
    G[:, k] = utility(Lb, o, None, cfg)
    G[o['unknown'], k] = -1.0                   # unmeasured combination: strongly avoided
  return G


def joint_candidates(D):
  vm, vp = D.base['map'], D.base['photo']
  out = [None, tuple(vm), tuple(vp)]          # None = today's vector
  if D.factorial:                             # phase c logged: all 256 vectors (measured where logged, additive elsewhere)
    return out + [v for v in (tuple(int(b) for b in lab[1:]) for lab in sorted(D.factorial)) if v not in out]
  for b in (vm, vp):
    for i in range(8):
      v = list(b); v[i] = 1 - v[i]
      if tuple(v) not in out: out.append(tuple(v))
  return out


# ---------------------------------------------------------------- tree search
class Searcher:
  def __init__(self, X, names, cfg=CFG, today_col=None):
    self.X, self.names, self.cfg, self.today_col = X, names, cfg, today_col
    n, nf = X.shape
    self.order = [np.argsort(X[:, f], kind='stable') for f in range(nf)]
    self.cands = []
    for f in range(nf):
      v = np.unique(X[:, f])
      if len(v) <= 1: self.cands.append(np.array([], dtype=np.int64)); continue
      if len(v) > cfg['N_THR']:
        q = np.unique(np.quantile(X[:, f], np.linspace(0, 1, cfg['N_THR'] + 2)[1:-1], method='lower').astype(np.int64))
        v = q[q < v.max()]
      else: v = v[:-1]
      self.cands.append(v)

  def stump(self, G, mask):
    """Best single split of the tiles in mask: (value, f, thr) or the leaf (value, None, None)."""
    ml = self.cfg['MIN_LEAF']
    tot = (G * mask[:, None]).sum(0); best = (tot.max(), None, None)
    if mask.sum() < 2 * ml: return best
    for f, cand in enumerate(self.cands):
      if not len(cand): continue
      o = self.order[f]; xs = self.X[o, f]; mo = mask[o]
      cs = np.cumsum(G[o] * mo[:, None], axis=0); cn = np.cumsum(mo)
      pos = np.searchsorted(xs, cand, side='right')        # tiles with x <= thr: o[:pos]
      ok = pos > 0
      if not ok.any(): continue
      left = cs[pos[ok] - 1]; nl = cn[pos[ok] - 1]
      right = tot[None] - left; nr = mask.sum() - nl
      val = left.max(1) + right.max(1)
      val[(nl < ml) | (nr < ml)] = -np.inf
      j = int(np.argmax(val))
      if val[j] > best[0] + self.cfg['MIN_GAIN']: best = (float(val[j]), f, int(cand[ok][j]))
    return best

  def leaf(self, G, mask):
    s = (G * mask[:, None]).sum(0); k = int(np.argmax(s))
    if self.today_col is not None and s[self.today_col] >= s[k] - 1e-12: k = self.today_col   # ties: keep today
    return dict(leaf=k, n=int(mask.sum()))

  def node(self, f, thr, l, r, n): return dict(f=self.names[f], t=thr, l=l, r=r, n=n)

  def fit(self, G, depth, mask=None):
    mask = np.ones(len(G), bool) if mask is None else mask
    if depth <= 0: return self.leaf(G, mask)
    if depth == 1:
      v, f, t = self.stump(G, mask)
      if f is None: return self.leaf(G, mask)
      lm = mask & (self.X[:, f] <= t); return self.node(f, t, self.leaf(G, lm), self.leaf(G, mask & ~lm), int(mask.sum()))
    # exact depth 2: every root split x the best stump of each side
    ml = self.cfg['MIN_LEAF']
    best = (self.stump(G, mask)[0], None, None)
    for f, cand in enumerate(self.cands):
      for t in cand:
        lm = mask & (self.X[:, f] <= t); rm = mask & ~lm
        if lm.sum() < ml or rm.sum() < ml: continue
        v = self.stump(G, lm)[0] + self.stump(G, rm)[0]
        if v > best[0] + self.cfg['MIN_GAIN']: best = (v, f, int(t))
    if best[1] is None: return self.fit(G, 1, mask)
    f, t = best[1], best[2]; lm = mask & (self.X[:, f] <= t)
    tree = self.node(f, t, self.fit(G, 1, lm), self.fit(G, 1, mask & ~lm), int(mask.sum()))
    if depth >= 3: tree = self.grow(G, tree, mask, depth - 2)
    return tree

  def grow(self, G, tree, mask, extra):
    """Greedy: each leaf gets its best extra split (depth beyond the exact part)."""
    if 'leaf' in tree:
      if extra <= 0: return tree
      return self.fit(G, 1, mask) if extra == 1 else self.grow(G, self.fit(G, 1, mask), mask, extra - 1)
    f = self.names.index(tree['f']); lm = mask & (self.X[:, f] <= tree['t'])
    return dict(tree, l=self.grow(G, tree['l'], lm, extra), r=self.grow(G, tree['r'], mask & ~lm, extra))


def predict(tree, feat, n=None):
  """tree over feature dict of arrays -> leaf value per tile."""
  n = n or len(next(iter(feat.values())))
  def leaves_of(t): return [t['leaf']] if 'leaf' in t else leaves_of(t['l']) + leaves_of(t['r'])
  vec = any(isinstance(x, (list, tuple, str)) for x in leaves_of(tree))      # joint tree: tool vectors / 'today'
  out = np.zeros(n, dtype=object if vec else np.int64)
  def rec(t, idx):
    if 'leaf' in t:
      for i in idx: out[i] = t['leaf']
      return
    m = feat[t['f']][idx] <= t['t']; rec(t['l'], idx[m]); rec(t['r'], idx[~m])
  rec(tree, np.arange(n))
  return out


def tree_str(t, ind='', names=None):
  if 'leaf' in t:
    lab = names[t['leaf']] if names else ('today' if t['leaf'] == TODAY else t['leaf'])
    if t.get('repaired'): lab = f'{lab} (reverted: layer requirement)'
    return f'{ind}-> {lab}  (n={t.get("n", "?")})\n'
  sc = F.SCALE.get(t['f'], 1); hint = f' ({t["t"] / sc:.4f})' if sc > 1 else ''
  return f'{ind}if {t["f"]} <= {t["t"]}{hint}:\n' + tree_str(t['l'], ind + '  ', names) + f'{ind}else:\n' + tree_str(t['r'], ind + '  ', names)


def today_tree(D, t=None): return dict(leaf=TODAY if t else 0, n=D.n)


def leaves(tree, path=()):
  if 'leaf' in tree: yield path, tree
  else:
    yield from leaves(tree['l'], path + ('l',)); yield from leaves(tree['r'], path + ('r',))


def excess(rows):
  """Total relative excess over the tolerances of the failing cartography layers (0 = acceptable)."""
  x = 0.0
  for r in rows:
    if r['kind'] != 'carto': continue
    for f in r['fails']:
      if f == 'cost': x += (r['dc'] - 0.005) / 0.005
      elif f in ('size', 'size_w'): k = 'ds' if f == 'size' else 'ds_w'; x += (r[k] - r[k + '_tol']) / r[k + '_tol']
      else: x += (r[f] - r[f + '_tol']) / r[f + '_tol']
  return x


def repair(Lb, tree, to_V, today_leaf, mask):
  """Revert leaves to 'today' (greedy, largest reduction of the excess first) while the tree's in-sample outcome fails
  the hard requirement on a cartography layer of the training tiles (the per-tile loss cannot see layer aggregates)."""
  import heur_eval as E
  while True:
    ex = excess(E.layer_rows(Lb, to_V(tree), mask))
    if ex <= 0: return tree
    best = None
    for path, lf in leaves(tree):
      if lf['leaf'] == today_leaf: continue
      lf0 = lf['leaf']; lf['leaf'] = today_leaf
      e = excess(E.layer_rows(Lb, to_V(tree), mask)); lf['leaf'] = lf0
      if best is None or e < best[0]: best = (e, lf)
    if best is None: return tree
    best[1]['leaf'] = today_leaf; best[1]['repaired'] = True


def matrix(D):
  return np.stack([D.feat[k] for k in SPLIT_FEATURES], 1)


# ---------------------------------------------------------------- training + CV
def folds(D):
  """Leave-one-layer-out folds, plus the holdout split if the data has holdout tiles (train on the rest)."""
  out = [(p, D.provider == p) for p in D.layers()]
  if D.holdout.any(): out.append(('holdout', D.holdout == 1))
  return out


def fit_tool(Lb, t, depth, cfg=CFG, train=None):
  D = Lb.D; X = matrix(D); ti = TOOLS.index(t)
  train = np.ones(D.n, bool) if train is None else train
  G = tool_gain_matrix(Lb, t, cfg) * layer_weights(D, train)[:, None]
  tree = Searcher(X, SPLIT_FEATURES, cfg, today_col=TODAY).fit(G, depth, train)
  Vt = HL.today_vectors(D)
  def to_V(tr):
    V = Vt.copy(); V[:, ti] = tool_states(tr, D, ti); return V
  return repair(Lb, tree, to_V, TODAY, train)


def cv_tool(Lb, t, depth, cfg=CFG):
  """Held-out state per tile under LOLO CV (each tile predicted by the tree trained without its layer)."""
  D = Lb.D; pred = np.zeros(D.n, np.int64); hold = None
  for name, te in folds(D):
    tree = fit_tool(Lb, t, depth, cfg, ~te)
    p = tool_states(tree, D, TOOLS.index(t))
    if name == 'holdout': hold = p
    else: pred[te] = p[te]
  return pred, hold


def joint_V(tree, D, vectors):
  """Joint tree (leaves = candidate indices) -> (n, 8) vectors."""
  p = predict(tree, D.feat, D.n); Vt = HL.today_vectors(D)
  return np.array([Vt[i] if vectors[k] is None else vectors[k] for i, k in enumerate(p)], np.int64)


def fit_joint(Lb, depth, vectors, cfg=CFG, train=None, G=None):
  D = Lb.D; X = matrix(D)
  train = np.ones(D.n, bool) if train is None else train
  G = (joint_gain_matrix(Lb, vectors, cfg) if G is None else G)
  tree = Searcher(X, SPLIT_FEATURES, cfg, today_col=0).fit(G * layer_weights(D, train)[:, None], depth, train)
  return repair(Lb, tree, lambda tr: joint_V(tr, D, vectors), 0, train), G


def vec_tree(tree, vectors):
  if 'leaf' in tree: return dict(tree, leaf='today' if vectors[tree['leaf']] is None else list(vectors[tree['leaf']]))
  return dict(tree, l=vec_tree(tree['l'], vectors), r=vec_tree(tree['r'], vectors))


def main():
  import heur_eval as E
  ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
  ap.add_argument('--db', default=L.DB_PATH); ap.add_argument('--tier', default='bal'); ap.add_argument('--origin', default='bench')
  ap.add_argument('--build'); ap.add_argument('--depths', default='1,2,3'); ap.add_argument('--tools', default=','.join(TOOLS))
  ap.add_argument('--joint', action='store_true'); ap.add_argument('--out')
  ap.add_argument('--also', action='append', default=[], metavar='DB:ORIGIN', help='more label sources (e.g. dev.sqlite:bench next to the main log\'s stream)')
  ap.add_argument('--cfg', action='append', default=[], help='KEY=value overrides of the loss / search config')
  a = ap.parse_args()
  cfg = dict(CFG)
  for kv in a.cfg: k, v = kv.split('='); cfg[k] = float(v)
  db = HL.connect_ro(a.db)
  t0 = time.time()
  D = HL.load(a.db, a.tier, a.origin, a.build, a.also); Lb = HL.Labels(D)
  print(f'tier {a.tier}: {D.n} tiles ({", ".join(f"{o} {int((D.origin == o).sum())}" for o in sorted(set(D.origin)))}), {len(D.layers())} layers, holdout tiles {int(D.holdout.sum())}; labels {time.time() - t0:.0f} s', file=sys.stderr)
  depths = [int(x) for x in a.depths.split(',')]
  res = dict(tier=a.tier, origin=a.origin, cfg=cfg, n=D.n, tools={})
  V_today = HL.today_vectors(D)
  if not a.joint:
    V_sel = V_today.copy()
    for t in a.tools.split(','):
      ti = TOOLS.index(t)
      print(f'\n=== {a.tier} / {t}  (today: map state {D.base["map"][ti]}, photo state {D.base["photo"][ti]})')
      best = ('today', today_tree(D, t), None, E.cv_score(Lb, V_today, cfg))   # leaf TODAY: today's rule
      print(f'  today: CV utility {best[3]["utility"]:+.5f}')
      cands = []
      for d in depths:
        pred, hold = cv_tool(Lb, t, d, cfg)
        V = V_today.copy(); V[:, ti] = pred
        sc = E.cv_score(Lb, V, cfg)
        fails = sc['fails']
        print(f'  depth {d}: CV utility {sc["utility"]:+.5f}, tiles changed {int((pred != V_today[:, ti]).sum())}, '
              f'held-out failures: {", ".join(fails) if fails else "none"}')
        cands.append((f'depth{d}', d, sc))
        if not fails and sc['utility'] > best[3]['utility'] + 1e-6: best = (f'depth{d}', None, d, sc)
      tree = best[1] if best[0] == 'today' else fit_tool(Lb, t, best[2], cfg)
      print(f'  selected: {best[0]}\n' + tree_str(tree, '    '))
      res['tools'][t] = dict(selected=best[0], tree=tree, cv={c[0]: dict(utility=c[2]['utility'], fails=c[2]['fails']) for c in cands},
                             today_cv=E.cv_score(Lb, V_today, cfg)['utility'])
      if best[0] != 'today':
        pred, _ = cv_tool(Lb, t, best[2], cfg); V_sel[:, ti] = pred
    print('\n=== all selected per-tool rules together, held-out (LOLO CV) predictions vs today, per layer')
    E.print_layers(Lb, V_sel, cfg)
  else:
    vecs = joint_candidates(D)
    print(f'joint tree over {len(vecs)} candidates: today\'s vector, both baselines, ' + ('all phase-c vectors (measured where logged, additive estimate elsewhere)' if D.factorial else 'their single flips (measured)'))
    best = None; Gj = joint_gain_matrix(Lb, vecs, cfg)
    for d in depths:
      pred = V_today.copy()
      for name, te in folds(D):
        if name == 'holdout': continue
        tree, _ = fit_joint(Lb, d, vecs, cfg, ~te, Gj)
        pred[te] = joint_V(tree, D, vecs)[te]
      sc = E.cv_score(Lb, pred, cfg)
      print(f'  depth {d}: CV utility {sc["utility"]:+.5f}, held-out failures: {", ".join(sc["fails"]) or "none"}')
      if not sc['fails'] and (best is None or sc['utility'] > best[1]['utility']): best = (d, sc, pred)
    sc0 = E.cv_score(Lb, V_today, cfg); print(f'  today: utility {sc0["utility"]:+.5f}')
    if best and best[1]['utility'] > sc0['utility'] + 1e-6:
      tree, _ = fit_joint(Lb, best[0], vecs, cfg, None, Gj)
      res['joint'] = dict(selected=f'depth{best[0]}', tree=vec_tree(tree, vecs))
      print(f'  selected depth {best[0]}:\n' + tree_str(tree, '    ', ['today' if v is None else ''.join(map(str, v)) for v in vecs]))
      E.print_layers(Lb, best[2], cfg)
    else:
      res['joint'] = dict(selected='today'); print('  selected: today')
  if a.out: json.dump(res, open(a.out, 'w'), indent=1, default=int); print(f'-> {a.out}', file=sys.stderr)


if __name__ == '__main__':
  main()
