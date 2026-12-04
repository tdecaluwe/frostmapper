#!/usr/bin/env python3
"""Per-tile toggle labels for the learned photo-mode heuristics (HEURISTICS.md), from the encode log.

For every tile x tier, each phase-b configuration (map / photo baseline and each single-tool flip, logrun.phase_configs)
gives a quality ladder (q 55..85). From two ladders A (baseline) -> B (flip) of one tile:

  ds   size of B at A's PSNR: mean over A's ladder points of ln(size_B(psnr_A) / size_A), log-size interpolated
       along B's ladder (frontier.size_at; PSNR capped at 60, as logquery bd). Additive in log space, so the outcome of
       several flips is estimated as a sum. Positive = bigger = worse. (100 * (exp(ds) - 1) = logquery's per-tile BD %.)
  se   standard error of ds from the spread of the per-point log ratios (ladder jitter)
  dr   readability deltas at equal size: each metric of B interpolated (in ln bytes) at A's sizes, minus A's value,
       over A's points inside B's size range; signed so that positive = worse (text_ssim, edge_ret: higher is better)
  dc   modelled cost: mean over q of ln(cost_mi_B / cost_mi_A). Positive = slower.

Noise ("no preference" band): (1) per tile, se above; (2) per layer, the spread of ds / dr between the default
encode and null toggles (lam x 1.005 / x 0.995: no real effect, so their ds is pure ladder jitter) when logged;
(3) the residual of a quadratic ln(bytes)-vs-PSNR fit of each ladder (1 dof of 4 points).

    python3 heur_labels.py --tier bal                      # per-layer label summary + noise
    python3 heur_labels.py --tier bal --csv labels.csv     # one row per tile x tool x baseline
"""
import argparse, json, math, os, sys, warnings
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import common as C, logdb as L, logrun as R, heur_features as F
from frontier import size_at

CAP = 60.0
READ = ['text_ssim', 'glyph_flip', 'line_de', 'edge_ret', 'ringing', 'stray']
SIGN = dict(text_ssim=-1, glyph_flip=1, line_de=1, edge_ret=-1, ringing=1, stray=1)   # +1: higher is worse
NULLS = {'null+': 'lam=0.0603', 'null-': 'lam=0.0597'}
TOOLS = R.TOOLS


def connect_ro(path=None):
  """Read-only connection (never takes a write lock on the shared log)."""
  import sqlite3
  return sqlite3.connect(f'file:{path or L.DB_PATH}?mode=ro', uri=True, timeout=60)


def build_id(db, tier, build=None):
  """The tier's stats build: the given id prefix / name, else the one with the most phase-b rows."""
  rows = db.execute('SELECT build_id, name, tier FROM builds').fetchall()
  if build: return next(r[0] for r in rows if r[0].startswith(build) or r[1] == build)
  cand = [r[0] for r in rows if r[2] == tier]
  cnt = lambda b: db.execute("SELECT COUNT(*) FROM encodes WHERE build_id=? AND phase='b'", (b,)).fetchone()[0]
  return max(cand, key=cnt)


def grid(tier, factorial_tier='bal'):
  """label -> canonical settings for the phase-b grid of a tier, plus 'default', the null toggles and (at the factorial
  tier) the phase-c vectors f<8 bits>. Several labels can share one settings string (a phase-c vector = a baseline)."""
  g = {lab: L.canon_settings(s)[0] for lab, s in R.phase_configs('b', tier)}
  g['default'] = ''
  g.update({k: L.canon_settings(v)[0] for k, v in NULLS.items()})
  g.update({lab: L.canon_settings(s)[0] for lab, s in R.phase_configs('c', tier, factorial_tier)})
  return g


class Data:
  """Ladders of one tier: tiles (ids, provider, kind, holdout, features) and, per config label, per tile:
  arrays over the q ladder of bytes, psnr, readability metrics, cost_mi."""

  def __init__(self, db, tier, origin='bench', build=None, aq=100, providers=None, min_q=4):
    self.tier = tier; self.bid = build_id(db, tier, build); self.grid = grid(tier)
    known = set(self.grid.values())
    cols = 'e.tile_id, e.settings, e.q, e.bytes, e.psnr, e.cost_mi, e.s_photo, ' + ', '.join('e.' + k for k in READ)
    w = 'e.build_id=? AND e.aq=? AND e.decode_ok=1 AND t.origin=?'
    p = [self.bid, aq, origin]
    raw = {}
    for r in db.execute(f'SELECT {cols} FROM encodes e JOIN tiles t USING(tile_id) WHERE {w}', p):
      if r[1] not in known: continue
      raw.setdefault(r[0], {}).setdefault(r[1], {})[r[2]] = r[3:]
    need = ['map', 'photo'] + [f'{m}^{t}' for m in ('map', 'photo') for t in TOOLS]
    meta = {r[0]: r[1:] for r in db.execute('SELECT tile_id, provider, layer_class, holdout, file, terrain, z FROM tiles')}
    ids = []
    for t, d in raw.items():
      if not all(len(d.get(self.grid[k], {})) >= min_q for k in need): continue
      if providers and meta[t][0] not in providers: continue
      if C.kind(meta[t][0]) == 'data': continue
      ids.append(t)
    feats = F.table(db, ids)
    self.no_features = [t for t in ids if t not in feats]
    if self.no_features: print(f'{len(self.no_features)} tiles without features left out (see HEURISTICS.md: stream tile bytes)', file=sys.stderr)
    ids = [t for t in ids if t in feats]
    ids.sort(key=lambda t: (meta[t][0], t))
    self.ids = ids; self.n = len(ids)
    self.provider = np.array([meta[t][0] for t in ids]); self.kind = np.array([C.kind(p) for p in self.provider])
    self.holdout = np.array([int(meta[t][2] or 0) for t in ids]); self.terrain = np.array([meta[t][4] for t in ids])
    self.feat = {}
    if ids:
      ff = [feats[t] for t in ids]
      for k in F.FEATURES + F.DERIVED: self.feat[k] = np.array([f[k] for f in ff], dtype=np.int64)
    self.lad = {}
    for lab, st in self.grid.items():
      self.lad[lab] = [self._ladder(raw[t].get(st)) for t in ids]
    self.factorial = [lab for lab in self.grid if lab.startswith('f') and any(x is not None for x in self.lad[lab])]
    # today's mode: the encoder's own decision in the default encodes, else the rule from the features
    self.today = np.array([self._today(raw[t], i) for i, t in enumerate(ids)], dtype=np.int64)
    self.base = R.baselines(tier)
    self.origin = np.array([origin] * self.n)

  @classmethod
  def concat(cls, parts):
    """One Data from several (e.g. bench dev labels in a side log + streamed tiles in the main log). Tiles present in
    more than one part keep the first."""
    D = parts[0]
    if len(parts) == 1: return D
    out = cls.__new__(cls); out.tier, out.bid, out.grid, out.base = D.tier, D.bid, D.grid, D.base
    seen = set(); keep = []
    for P in parts:
      idx = [i for i, t in enumerate(P.ids) if t not in seen]; seen.update(P.ids[i] for i in idx); keep.append((P, idx))
    def cat(f): return np.concatenate([np.asarray(f(P))[idx] for P, idx in keep if idx])
    out.ids = [P.ids[i] for P, idx in keep for i in idx]; out.n = len(out.ids)
    for k in ('provider', 'kind', 'holdout', 'terrain', 'today', 'origin'): setattr(out, k, cat(lambda P: getattr(P, k)))
    out.feat = {k: cat(lambda P: P.feat[k]) for k in D.feat}
    out.lad = {lab: [P.lad[lab][i] if lab in P.lad else None for P, idx in keep for i in idx] for lab in D.lad}
    out.factorial = sorted(set(l for P in parts for l in P.factorial))
    out.no_features = [t for P in parts for t in P.no_features]
    order = sorted(range(out.n), key=lambda i: (out.provider[i], out.ids[i]))
    out.ids = [out.ids[i] for i in order]
    for k in ('provider', 'kind', 'holdout', 'terrain', 'today', 'origin'): setattr(out, k, getattr(out, k)[order])
    out.feat = {k: v[order] for k, v in out.feat.items()}; out.lad = {lab: [v[i] for i in order] for lab, v in out.lad.items()}
    return out


  @staticmethod
  def _ladder(d):
    if not d: return None
    qs = sorted(d)
    a = np.array([d[q] for q in qs], dtype=object)
    return dict(q=np.array(qs), bytes=np.array([max(x, 1) for x in a[:, 0]], float), psnr=np.minimum(np.array(a[:, 1], float), CAP),
                cost=np.array([x if x else np.nan for x in a[:, 2]], float), photo=a[0, 3],
                read={k: np.array([np.nan if x is None else x for x in a[:, 4 + i]], float) for i, k in enumerate(READ)})

  def _today(self, d, i):
    dl = d.get('')
    if dl:
      v = next(iter(dl.values()))[3]
      if v is not None: return int(v)
    return int(self.feat['photo'][i]) if self.feat else 0

  def layers(self): return sorted(set(self.provider), key=lambda p: (C.kind(p), p))

  def config_vector(self, lab):
    if lab in ('map', 'photo'): return self.base[lab]
    m, t = lab.split('^'); v = list(self.base[m]); i = TOOLS.index(t); v[i] = 1 - v[i]; return tuple(v)


def load(db_path, tier, origin='bench', build=None, also=()):
  """Data from --db / --origin plus any --also DB:ORIGIN sources (read-only connections)."""
  parts = [Data(connect_ro(db_path), tier, origin, build)]
  for x in also:
    pth, _, org = x.rpartition(':')
    parts.append(Data(connect_ro(pth or L.DB_PATH), tier, org or 'stream', build))
  return Data.concat([P for P in parts if P.n] or parts[:1])


# ---------------------------------------------------------------- deltas of one ladder pair
def delta(A, B):
  """A -> B for one tile: dict(ds, se, dr{metric}, dc, pts). See the module docstring."""
  if A is None or B is None: return None
  ca = {q: dict(pct=b, psnr=p) for q, b, p in zip(A['q'], A['bytes'], A['psnr'])}
  cb = {q: dict(pct=b, psnr=p) for q, b, p in zip(B['q'], B['bytes'], B['psnr'])}
  lo, hi = B['psnr'].min(), B['psnr'].max()
  pts = [r for r in ca.values() if lo <= r['psnr'] <= hi]
  if pts and hi - lo > 1e-6:
    lr = np.array([math.log(size_at(cb, r['psnr']) / r['pct']) for r in pts])
  else:                                           # no PSNR overlap (e.g. both capped): size ratio at equal q
    qs = [q for q in A['q'] if q in set(B['q'])]
    lr = np.array([math.log(B['bytes'][list(B['q']).index(q)] / A['bytes'][list(A['q']).index(q)]) for q in qs])
  ds = float(lr.mean()); se = float(lr.std(ddof=1) / math.sqrt(len(lr))) if len(lr) > 1 else float('nan')
  # readability at equal size
  la, lb = np.log(A['bytes']), np.log(B['bytes']); ob = np.argsort(lb)
  inside = (la >= lb.min()) & (la <= lb.max())
  dr = {}
  for k in READ:
    ya, yb = A['read'][k], B['read'][k]
    ok = inside & ~np.isnan(ya)
    if ok.sum() and not np.isnan(yb).any():
      dr[k] = float(SIGN[k] * np.mean(np.interp(la[ok], lb[ob], yb[ob]) - ya[ok]))
    else:                                         # no size overlap: equal quality setting
      v = [yb[i] - ya[i] for i in range(min(len(ya), len(yb))) if not (np.isnan(ya[i]) or np.isnan(yb[i]))]
      dr[k] = float(SIGN[k] * np.mean(v)) if v else 0.0
  cr = [math.log(b / a) for a, b in zip(A['cost'], B['cost']) if a > 0 and b > 0]
  dc = float(np.mean(cr)) if cr else float('nan')
  return dict(ds=ds, se=se, dr=dr, dc=dc, pts=len(lr))


def ladder_residual(A):
  """Residual RMS (ln bytes) of a quadratic ln(bytes)-vs-PSNR fit of one 4-point ladder (1 dof)."""
  if A is None or len(A['q']) < 4 or np.ptp(A['psnr']) < 1e-6: return float('nan')
  x, y = A['psnr'], np.log(A['bytes'])
  with warnings.catch_warnings():
    warnings.simplefilter('ignore'); c = np.polyfit(x - x.mean(), y, 2)
  r = y - np.polyval(c, x - x.mean())
  return float(math.sqrt((r ** 2).sum() / 1))


# ---------------------------------------------------------------- label tables
class Labels:
  """Per tile: single-flip deltas from both baselines, the map -> photo delta, and the deltas of today's encode.
  Arrays (n,): ds[m][t], se[m][t], dc[m][t], dr[m][t][k]; mode deltas ds_mp (photo vs map) etc.; noise per layer."""

  def __init__(self, D):
    self.D = D; n = D.n
    self.flip = {m: {t: [delta(D.lad[m][i], D.lad[f'{m}^{t}'][i]) for i in range(n)] for t in TOOLS} for m in ('map', 'photo')}
    self.mp = [delta(D.lad['map'][i], D.lad['photo'][i]) for i in range(n)]
    self.nulls = {k: [delta(D.lad['default'][i], D.lad[k][i]) for i in range(n)] for k in NULLS}
    self.resid = np.array([np.nanmean([ladder_residual(D.lad[c][i]) for c in ('map', 'photo')]) for i in range(n)])
    self.noise = self._noise()

  def arr(self, lst, key, sub=None):
    return np.array([np.nan if d is None else (d[key][sub] if sub else d[key]) for d in lst], float)

  def _noise(self):
    """Per layer: sd of ds (and each readability metric) under the null toggles (robust: 1.4826 x MAD about 0),
    falling back to the pooled value over all layers, then to the ladder-fit residual."""
    D = self.D; out = {}
    nd = [d for k in NULLS for d in self.nulls[k]]
    prov = np.concatenate([D.provider for _ in NULLS])
    have = np.array([d is not None for d in nd])
    def rsd(x): x = x[~np.isnan(x)]; return float(1.4826 * np.median(np.abs(x))) if len(x) >= 5 else float('nan')
    pooled = {}
    if have.sum() >= 10:
      pooled['ds'] = rsd(self.arr(nd, 'ds'))
      for k in READ: pooled[k] = rsd(self.arr(nd, 'dr', k))
    for p in D.layers():
      m = (prov == p) & have
      e = dict(n_null=int(m.sum()))
      sel = [d for d, mm in zip(nd, m) if mm]
      e['ds'] = rsd(self.arr(sel, 'ds')) if len(sel) >= 5 else pooled.get('ds', float('nan'))
      for k in READ: e[k] = rsd(self.arr(sel, 'dr', k)) if len(sel) >= 5 else pooled.get(k, float('nan'))
      e['resid'] = float(np.nanmedian(self.resid[D.provider == p]))
      if math.isnan(e['ds']): e['ds'] = e['resid'] / 2      # fallback: ladder-fit residual (ln bytes) / sqrt(4)
      for k in READ:                                         # fallback without nulls: readability deltas of the layer's
        if math.isnan(e[k]):                                 # single flips whose size change is inside the noise
          fl = [d for b in ('map', 'photo') for t in TOOLS for i, d in enumerate(self.flip[b][t]) if d and D.provider[i] == p and 0 < abs(d['ds']) < e['ds']]
          e[k] = rsd(self.arr(fl, 'dr', k)) if len(fl) >= 5 else float('nan')
      out[p] = e
    for k in ['ds'] + READ:                                  # layers without an estimate: median over layers
      vals = [out[p][k] for p in D.layers() if not math.isnan(out[p][k])]
      fill = float(np.median(vals)) if vals else (0.003 if k == 'ds' else 0.0)
      for p in D.layers():
        if math.isnan(out[p][k]): out[p][k] = fill
    out['_pooled'] = pooled
    return out


# ---------------------------------------------------------------- outcome of a tool vector per tile (relative to today)
def outcomes(Lb, V):
  """V: (n, 8) int tool vectors (1 = photo behaviour / tool on). Returns dict of arrays (n,) relative to today's encode:
  ds, dc, dr[k] and nflip (flips counted from the baseline used). Estimate: start from the baseline (map / photo) nearer to
  V in Hamming distance (ties: today's), add the single-flip deltas of that baseline for the tools where V differs, and
  the measured photo-vs-map delta when that baseline is not today's. Exact for V = either baseline or one flip from it;
  for more flips it assumes additivity (phase c measures the interactions)."""
  D = Lb.D; n = D.n
  vm, vp = np.array(D.base['map']), np.array(D.base['photo'])
  dm, dp = (V != vm).sum(1), (V != vp).sum(1)
  usep = np.where(dm == dp, D.today == 1, dp < dm)
  out = dict(ds=np.zeros(n), dc=np.zeros(n), dr={k: np.zeros(n) for k in READ}, nflip=np.zeros(n, int), unknown=np.zeros(n, bool))
  for i in range(n):
    m = 'photo' if usep[i] else 'map'; vb = vp if usep[i] else vm
    parts = []
    if (m == 'photo') != bool(D.today[i]):        # today -> other baseline
      d = Lb.mp[i]
      if d is None: out['unknown'][i] = True; continue
      parts.append((d, 1 if m == 'photo' else -1))
    for j, t in enumerate(TOOLS):
      if V[i, j] != vb[j]:
        d = Lb.flip[m][t][i]
        if d is None: out['unknown'][i] = True; break
        parts.append((d, 1))
    for d, s in parts:
      out['ds'][i] += s * d['ds']; out['dc'][i] += s * (0 if math.isnan(d['dc']) else d['dc'])
      for k in READ: out['dr'][k][i] += s * d['dr'][k]
    out['nflip'][i] = len(parts)
  return out


def today_vectors(D):
  vm, vp = np.array(D.base['map']), np.array(D.base['photo'])
  return np.where(D.today[:, None] == 1, vp[None], vm[None])


# ---------------------------------------------------------------- reports
def report(Lb):
  D = Lb.D
  print(f'tier {D.tier}: {D.n} tiles with complete phase-b ladders, build {D.bid[:12]}; today photo on {int(D.today.sum())}')
  nz = Lb.noise['_pooled']
  print('noise (null toggles lam x1.005/x0.995 vs default; robust sd of per-tile values): ' +
        (f"ds {100 * nz['ds']:.2f} %, " + ', '.join(f'{k} {nz[k]:.4g}' for k in READ) if nz else 'no null-toggle rows yet'))
  print(f'\n{"layer":11s} {"n":>3s} {"today":>5s} {"null sd%":>8s} {"fit res%":>8s} {"tile se%":>8s} | mean per-tile ds % of each single flip from the MAP baseline (photo behaviour on)')
  print(f'{"":11s} {"":>3s} {"photo":>5s} {"":>8s} {"":>8s} {"":>8s} | ' + ' '.join(f'{t[:7]:>7s}' for t in TOOLS) + f' {"photo":>7s}')
  for p in D.layers():
    m = D.provider == p; e = Lb.noise[p]
    se = np.nanmedian(np.concatenate([Lb.arr([Lb.flip[b][t][i] for i in np.flatnonzero(m)], 'se') for b in ('map', 'photo') for t in TOOLS]))
    row = [100 * np.nanmean(Lb.arr([Lb.flip['map'][t][i] for i in np.flatnonzero(m)], 'ds')) for t in TOOLS]
    row.append(100 * np.nanmean(Lb.arr([Lb.mp[i] for i in np.flatnonzero(m)], 'ds')))
    print(f'{p:11s} {m.sum():3d} {int(D.today[m].sum()):5d} {100 * e["ds"]:8.2f} {100 * e["resid"]:8.2f} {100 * se:8.2f} | ' + ' '.join(f'{x:+7.2f}' for x in row))
  print(f'\n{"layer":11s} | mean per-tile ds % of each single flip from the PHOTO baseline (map behaviour / tool off)')
  for p in D.layers():
    m = np.flatnonzero(D.provider == p)
    print(f'{p:11s} | ' + ' '.join(f'{100 * np.nanmean(Lb.arr([Lb.flip["photo"][t][i] for i in m], "ds")):+7.2f}' for t in TOOLS))


def write_csv(Lb, path):
  import csv
  D = Lb.D; rows = []
  for i, tid in enumerate(D.ids):
    for m in ('map', 'photo'):
      for t in TOOLS + ['mode']:
        d = Lb.mp[i] if t == 'mode' else Lb.flip[m][t][i]
        if t == 'mode' and m == 'photo': continue
        if d is None: continue
        r = dict(tile_id=tid, provider=D.provider[i], kind=D.kind[i], holdout=D.holdout[i], tier=D.tier, base=m, tool=t, today=D.today[i],
                 ds_pct=100 * (math.exp(d['ds']) - 1), se_pct=100 * d['se'], dc_pct=100 * (math.exp(d['dc']) - 1) if not math.isnan(d['dc']) else '',
                 noise_pct=100 * Lb.noise[D.provider[i]]['ds'])
        r.update({'d_' + k: d['dr'][k] for k in READ})
        r.update({k: int(D.feat[k][i]) for k in F.FEATURES + F.DERIVED})
        rows.append(r)
  with open(path, 'w', newline='') as f:
    w = csv.DictWriter(f, fieldnames=list(rows[0])); w.writeheader(); w.writerows(rows)
  print(f'{len(rows)} rows -> {path}', file=sys.stderr)


def merge(src, dst):
  """Copy a side database (e.g. dev labels logged with logrun --db side.sqlite) into the main log: tiles, builds and
  encodes INSERT OR IGNORE (their keys are content hashes), runs appended with new run ids. One short transaction
  per table, so concurrent loggers wait at most seconds."""
  import sqlite3
  d = sqlite3.connect(dst, timeout=120); d.execute('ATTACH ? AS s', (src,))
  enc_cols = [r[1] for r in d.execute('PRAGMA s.table_info(encodes)')]
  have = {r[1] for r in d.execute('PRAGMA main.table_info(encodes)')}
  for c in enc_cols:
    if c not in have: d.execute(f'ALTER TABLE main.encodes ADD COLUMN {c} {"INT" if c.startswith(("s_", "w_")) else "REAL"}')
  d.commit()
  for tab in ('tiles', 'builds'):
    cols = ','.join(r[1] for r in d.execute(f'PRAGMA s.table_info({tab})'))
    n = d.execute(f'INSERT OR IGNORE INTO main.{tab} ({cols}) SELECT {cols} FROM s.{tab}').rowcount; d.commit(); print(f'{tab}: {n} new', file=sys.stderr)
  rmap = {}
  rcols = [r[1] for r in d.execute('PRAGMA s.table_info(runs)') if r[1] != 'run_id']
  for r in d.execute(f'SELECT run_id, {",".join(rcols)} FROM s.runs').fetchall():
    rr = dict(zip(rcols, r[1:]))
    old = d.execute('SELECT run_id FROM main.runs WHERE started=? AND argv=? AND host=?', (rr['started'], rr['argv'], rr['host'])).fetchone()
    if old: rmap[r[0]] = old[0]; d.execute('UPDATE main.runs SET finished=?, encodes=? WHERE run_id=?', (rr['finished'], rr['encodes'], old[0])); continue
    cur = d.execute(f'INSERT INTO main.runs ({",".join(rcols)}) VALUES ({",".join("?" * len(rcols))})', r[1:]); rmap[r[0]] = cur.lastrowid
  d.commit()
  cols = ','.join(enc_cols); n = 0
  for old, new in rmap.items():
    sel = ','.join(str(new) if c == 'run_id' else c for c in enc_cols)
    n += d.execute(f'INSERT OR IGNORE INTO main.encodes ({cols}) SELECT {sel} FROM s.encodes WHERE run_id=?', (old,)).rowcount; d.commit()
  print(f'runs {rmap}; encodes: {n} new', file=sys.stderr)


def main():
  ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
  ap.add_argument('--db', default=L.DB_PATH); ap.add_argument('--tier', default='bal'); ap.add_argument('--origin', default='bench')
  ap.add_argument('--build'); ap.add_argument('--csv')
  ap.add_argument('--also', action='append', default=[], metavar='DB:ORIGIN', help='more label sources, e.g. the main log\'s streamed tiles')
  ap.add_argument('--merge', metavar='SIDE_DB', help='copy a side log (e.g. dev labels) into --db and exit')
  a = ap.parse_args()
  if a.merge: return merge(a.merge, a.db)
  D = load(a.db, a.tier, a.origin, a.build, a.also); Lb = Labels(D)
  report(Lb)
  if a.csv: write_csv(Lb, a.csv)


if __name__ == '__main__':
  main()
