#!/usr/bin/env python3
"""Evaluate a learned photo-mode rule set against today's encoder (HEURISTICS.md).

predict  From the logged toggle data (heur_labels), the per-layer outcome of the rules' tool vectors relative to today's
         encode, for every layer and tier: size at equal PSNR (tile mean and bytes-weighted, ~ logquery bd's mean curve),
         each readability metric at equal size, modelled cost; failures against the hard requirement flagged.
real     The real test: a candidate build (dev encoder with the generated rule, heur_codegen.py) logged with logrun.py next
         to today's build on the same tiles: per layer, logquery-style BD on the mean curves, readability at equal size,
         cost_mi ratio, the same acceptance rule.

Acceptance (cartography layers; aerial is reported, as a tie-breaker): per layer and tier
  size       mean ds <= max(2 SE, 0.05 %), SE from the null-toggle noise of each changed tile (x sqrt(flips)),
             both the tile mean and the bytes-weighted mean
  readability  each metric's mean delta at equal size <= max(2 SE, tiny floor), same noise model
  cost       mean cost_mi change <= +0.5 %

    python3 heur_eval.py predict --rules rules_bal.json [--tier bal]
    python3 heur_eval.py oracle --tier bal,best,fast                   # headroom per layer: whole mode and per tool
    python3 heur_eval.py real --a 'bal|' --b 'cand-bal|hr=1'          # build|settings as in logquery.py
"""
import argparse, json, math, os, sys
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import common as C, logdb as L, heur_labels as HL

SIZE_FLOOR = 0.0005
READ_FLOOR = dict(text_ssim=1e-5, glyph_flip=0.005, line_de=0.001, edge_ret=1e-5, ringing=0.0005, stray=0.0002)
COST_TOL = 0.005


def layer_rows(Lb, V, mask=None):
  """Per layer: outcome of tool vectors V (n, 8) vs today, with tolerances and failures (tiles in mask only)."""
  D = Lb.D; o = HL.outcomes(Lb, V)
  changed = (V != HL.today_vectors(D)).any(1)
  wb = np.array([D.lad['default'][i]['bytes'].mean() if D.lad['default'][i] is not None else D.lad['map'][i]['bytes'].mean() for i in range(D.n)])
  rows = []
  for p in D.layers():
    m = D.provider == p
    if mask is not None: m = m & mask
    n = int(m.sum()); e = Lb.noise[p]
    if not n: continue
    nf = np.maximum(o['nflip'][m], 1) * changed[m]
    sig = e['ds'] * np.sqrt(nf)
    w = wb[m] / wb[m].sum()
    r = dict(layer=p, kind=C.kind(p), n=n, changed=int(changed[m].sum()))
    r['ds'] = float(np.nanmean(o['ds'][m])); r['ds_w'] = float(np.nansum(w * o['ds'][m]))
    r['ds_tol'] = max(2 * math.sqrt((sig ** 2).sum()) / n, SIZE_FLOOR); r['ds_w_tol'] = max(2 * math.sqrt(((w * sig) ** 2).sum()), SIZE_FLOOR)
    for k in HL.READ:
      r[k] = float(np.nanmean(o['dr'][k][m]))
      sk = e[k] if not math.isnan(e[k]) else 0.0
      r[k + '_tol'] = max(2 * math.sqrt(((sk * np.sqrt(nf)) ** 2).sum()) / n, READ_FLOOR[k])
    r['dc'] = float(np.nanmean(o['dc'][m]))
    fails = []
    if r['ds'] > r['ds_tol']: fails.append('size')
    if r['ds_w'] > r['ds_w_tol']: fails.append('size_w')
    fails += [k for k in HL.READ if r[k] > r[k + '_tol']]
    if r['dc'] > COST_TOL: fails.append('cost')
    r['fails'] = fails
    rows.append(r)
  return rows


def cv_score(Lb, V, cfg):
  """Layer-weighted mean utility of V (vs today = 0) and the failing carto layers."""
  import heur_train as T
  D = Lb.D; o = HL.outcomes(Lb, V)
  u = T.utility(Lb, o, None, cfg)
  sc = float((u * T.layer_weights(D)).sum() / len(D.layers()))
  fails = [f'{r["layer"]}:{"+".join(r["fails"])}' for r in layer_rows(Lb, V) if r['kind'] == 'carto' and r['fails']]
  return dict(utility=sc, fails=fails)


def pct(x): return 100 * (math.exp(x) - 1)


def print_layers(Lb, V, cfg=None, out=None, mask=None):
  rows = layer_rows(Lb, V, mask)
  hdr = f'{"layer":11s} {"cls":6s} {"n":>3s} {"chg":>3s} {"size%":>7s} {"(tol)":>6s} {"bytesw%":>7s} ' + ' '.join(f'{k[:9]:>9s}' for k in HL.READ) + f' {"cost%":>6s}  flags'
  print(hdr, file=out)
  for r in rows:
    flag = ('FAIL ' + ','.join(r['fails'])) if r['fails'] and r['kind'] == 'carto' else ('(aerial: ' + ','.join(r['fails']) + ')' if r['fails'] else '')
    print(f'{r["layer"]:11s} {r["kind"]:6s} {r["n"]:3d} {r["changed"]:3d} {pct(r["ds"]):+7.2f} {100 * r["ds_tol"]:6.2f} {pct(r["ds_w"]):+7.2f} '
          + ' '.join(f'{r[k]:+9.4f}' for k in HL.READ) + f' {pct(r["dc"]):+6.2f}  {flag}', file=out)
  for k in ('carto', 'aerial'):
    s = [r for r in rows if r['kind'] == k]
    if s: print(f'{"mean " + k:22s} {np.mean([pct(r["ds"]) for r in s]):+7.2f} {"":6s} {np.mean([pct(r["ds_w"]) for r in s]):+7.2f}   (layers weighted equally); '
                f'carto layers failing: {sum(1 for r in s if r["fails"])}' if k == 'carto' else '', file=out)
  return rows


# ---------------------------------------------------------------- rule sets -> tool vectors
def rule_vectors(rules, D):
  """rules (heur_train output for this tier) -> (n, 8) tool vectors."""
  import heur_train as T
  V = HL.today_vectors(D).copy()
  if 'joint' in rules and rules['joint'].get('selected', 'today') != 'today':
    p = T.predict(rules['joint']['tree'], D.feat, D.n)
    return np.array([V[i] if isinstance(x, str) else list(x) for i, x in enumerate(p)], np.int64)
  for t, r in rules.get('tools', {}).items():
    ti = HL.TOOLS.index(t); V[:, ti] = T.tool_states(r['tree'], D, ti)
  return V


# ---------------------------------------------------------------- real encodes
def pad_tiles(a, logged):
  """--pad DB: the bench tiles of DB that were not encoded in the real run, counted per layer as zero change. Allowed
  only for tiles the rule leaves on today's vector (checked with the Python mirror of the generated C; such tiles encode
  byte-identically, test_heur_hook.py), so a validation run need only encode the tiles the rule changes (plus a few
  controls) and still report whole-layer means. BD on mean curves is not padded (shown as nan)."""
  import json, heur_features as HF, heur_codegen as G, logrun as R
  rules = json.load(open(a.rules[0])); base = R.baselines(rules['tier'])
  pdb = HL.connect_ro(a.pad)
  rows = pdb.execute("SELECT tile_id, provider FROM tiles WHERE origin='bench'").fetchall()
  feat = HF.table(pdb, [t for t, _ in rows if t not in logged]); out = {}; bad = 0
  for t, p in rows:
    if t in logged or t not in feat: continue
    f = feat[t]
    if G.py_rule(rules, f) != G.vec_bits(base['photo'] if f['photo'] else base['map']): bad += 1; continue
    out[p] = out.get(p, 0) + 1
  if bad: print(f'warning: {bad} unlogged tiles are changed by the rule and are left out of the padding')
  print(f'padding: {sum(out.values())} unlogged tiles the rule leaves unchanged, counted as zero change')
  return out


def report_real(db, a):
  """Candidate build vs today's build, actual encodes (both logged on the same tiles)."""
  import logquery as Q
  class A: pass
  qa = A(); qa.providers = a.providers; qa.holdout = 'include'; qa.origin = a.origin; qa.aq = 100
  cols = 'e.q, e.bytes, e.psnr, e.cost_mi, ' + ', '.join('e.' + k for k in HL.READ)
  ca, cb = Q.resolve(db, a.a), Q.resolve(db, a.b)
  RA, RB = Q.fetch(db, ca, qa, cols), Q.fetch(db, cb, qa, cols)
  ts = Q.paired(RA, RB); per = {}
  for t in ts: per.setdefault(RA[t]['provider'], []).append(t)
  pad = pad_tiles(a, set(ts)) if a.pad else {}
  def lad(d):
    qs = sorted(d['q']); v = np.array([d['q'][q] for q in qs], dtype=object)
    return dict(q=np.array(qs), bytes=np.array([max(x, 1) for x in v[:, 0]], float), psnr=np.minimum(np.array(v[:, 1], float), HL.CAP),
                cost=np.array([x or np.nan for x in v[:, 2]], float), read={k: np.array([np.nan if x is None else x for x in v[:, 3 + i]], float) for i, k in enumerate(HL.READ)})
  print(f'real encodes: {a.b} vs {a.a}, {len(ts)} paired tiles; size = mean-curve BD (logquery bd), readability at equal size (tile mean), cost = mean ln ratio')
  print(f'{"layer":11s} {"n":>3s} {"chg":>3s} {"BD%":>7s} {"tileBD%":>7s} ' + ' '.join(f'{k[:9]:>9s}' for k in HL.READ) + f' {"cost%":>6s}  flags')
  fails_any = []
  for p in sorted(per, key=lambda p: (C.kind(p), p)):
    lst = per[p]; qs = sorted(RA[lst[0]]['q'])
    mean = lambda R: {q: dict(bytes=float(np.mean([R[t]['q'][q][0] for t in lst])), psnr=float(np.mean([min(R[t]['q'][q][1], HL.CAP) for t in lst]))) for q in qs}
    bd = Q.bd_curves(mean(RA), mean(RB))
    ds = []; dr = {k: [] for k in HL.READ}; dc = []; chg = 0
    npad = pad.get(p, 0); ds += [0.0] * npad; dc += [0.0] * npad; [dr[k].extend([0.0] * npad) for k in HL.READ]
    for t in lst:
      la, lb = lad(RA[t]), lad(RB[t])
      if np.array_equal(la['bytes'], lb['bytes']) and np.array_equal(la['psnr'], lb['psnr']): ds.append(0.0); dc.append(np.nanmean(np.log(lb['cost'] / la['cost']))); [dr[k].append(0.0) for k in HL.READ]; continue
      chg += 1; d = HL.delta(la, lb); ds.append(d['ds']); dc.append(d['dc'])
      for k in HL.READ: dr[k].append(d['dr'][k])
    fl = []
    def worse(x, floor):                         # paired over tiles: mean above 2 SE and above the floor
      x = np.asarray(x, float); x = x[~np.isnan(x)]
      if not len(x): return False
      se = x.std(ddof=1) / math.sqrt(len(x)) if len(x) > 1 else 0.0
      return x.mean() > max(2 * se, floor)
    if worse(ds, SIZE_FLOOR) or bd > 100 * max(SIZE_FLOOR, 2 * np.std(ds, ddof=1) / math.sqrt(len(ds)) if len(ds) > 1 else 0): fl.append('size')
    fl += [k for k in HL.READ if worse(dr[k], READ_FLOOR[k])]
    if np.nanmean(dc) > COST_TOL: fl.append('cost')
    if fl and C.kind(p) == 'carto': fails_any.append(p)
    print(f'{p:11s} {len(lst) + npad:3d} {chg:3d} {bd if not npad else float("nan"):+7.2f} {pct(np.mean(ds)):+7.2f} ' + ' '.join(f'{np.mean(dr[k]):+9.4f}' for k in HL.READ) + f' {pct(np.nanmean(dc)):+6.2f}  {("FAIL " + ",".join(fl)) if fl and C.kind(p) == "carto" else ""}')
  print(f'carto layers flagged: {", ".join(fails_any) or "none"} (flag: paired mean over tiles above 2 SE and the floor; cost above +0.5 %)')


def report_oracle(Lb, cfg=None):
  """Headroom per layer: whole-mode oracle (per tile the better of map / photo, size only) and, per tool, the size-only
  oracle (flip from today wherever ds < 0) and the utility oracle (flip wherever the loss says so: noise band,
  readability, cost, carto x15). Mean ds % vs today over the layer's tiles."""
  import heur_train as T
  cfg = cfg or T.CFG; D = Lb.D
  print(f'oracle headroom, tier {D.tier}: mean size change % vs today per layer (negative = smaller); [tiles flipped by the utility oracle]')
  print(f'{"layer":11s} {"n":>3s} {"photo":>5s} {"mode":>6s} | ' + ' '.join(f'{t[:7]:>15s}' for t in HL.TOOLS))
  print(f'{"":11s} {"":>3s} {"today":>5s} {"orcl":>6s} | ' + ' '.join(f'{"size / util":>15s}' for t in HL.TOOLS))
  O = {t: T.flip_outcome(Lb, t) for t in HL.TOOLS}
  U = {t: T.utility(Lb, O[t], O[t]['se'], cfg) for t in HL.TOOLS}
  for p in D.layers():
    m = np.flatnonzero(D.provider == p)
    mp = np.array([np.nan if Lb.mp[i] is None else Lb.mp[i]['ds'] for i in m])
    cur = np.where(D.today[m] == 1, mp, 0.0); mo = np.nanmean(np.minimum(mp, 0.0) - cur)
    cells = []
    for t in HL.TOOLS:
      ds = np.nan_to_num(O[t]['ds'][m]); u = U[t][m]
      cells.append(f'{pct(np.mean(np.minimum(ds, 0))):+6.2f}/{pct(np.mean(np.where(u > 0, ds, 0))):+5.2f}[{int((u > 0).sum()):2d}]')
    print(f'{p:11s} {len(m):3d} {int(D.today[m].sum()):5d} {pct(mo):+6.2f} | ' + ' '.join(f'{c:>15s}' for c in cells))


def main():
  ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
  ap.add_argument('mode', choices=['predict', 'real', 'oracle'])
  ap.add_argument('--db', default=L.DB_PATH); ap.add_argument('--tier'); ap.add_argument('--origin', default='bench'); ap.add_argument('--build')
  ap.add_argument('--rules', action='append', default=[], help='heur_train.py output (one per tier)')
  ap.add_argument('--a'); ap.add_argument('--b'); ap.add_argument('--providers')
  ap.add_argument('--also', action='append', default=[], metavar='DB:ORIGIN')
  ap.add_argument('--pad', metavar='DB', help='real: count the bench tiles of DB not encoded (and unchanged by --rules) as zero change')
  a = ap.parse_args()
  db = HL.connect_ro(a.db)
  if a.mode == 'real': return report_real(db, a)
  if a.mode == 'oracle':
    for tier in (a.tier or 'bal').split(','):
      D = HL.load(a.db, tier, a.origin, a.build, a.also); report_oracle(HL.Labels(D))
    return
  for path in a.rules:
    rules = json.load(open(path)); tier = a.tier or rules['tier']
    D = HL.load(a.db, tier, a.origin, a.build, a.also); Lb = HL.Labels(D)
    V = rule_vectors(rules, D)
    print(f'\n=== {path}: tier {tier}, {D.n} tiles; predicted outcome vs today (in-sample on the logged toggles)')
    print_layers(Lb, V)
    for o in (sorted(set(D.origin)) if len(set(D.origin)) > 1 else []):
      print(f"\n  {o} tiles only:"); print_layers(Lb, V, mask=D.origin == o)


if __name__ == '__main__':
  main()
