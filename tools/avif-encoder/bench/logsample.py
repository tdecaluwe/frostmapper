#!/usr/bin/env python3
"""Sampling design of the streamed tile log (~30k tiles), deterministic (fixed seed). Writes the plan into the log
database (table plan) and a summary to bench/log_design.md (committed; the plan itself is regenerated from the seed).

    python3 logsample.py [--seed 20261204] [--scale 1.0] [--dry-run]

Design (see log_design.md for the realised counts):
* Layers: every cartography layer (common.PROVIDERS + CARTO_MORE) and the aerial layers; no data layers. Base maps get the
  most tiles; OpenTopoMap is capped at 1,000 (OSM tile-usage policy); aerial ~10% (tie-breaker only).
* Zoom: each layer's useful range (topographic maps z12-17, weighted to z14-16; slope / shading layers z12-16; BAS z8-11).
* Strata: per layer, ~75% of tiles around named anchor areas of a terrain class (city, mountain, forest, coast, glacier,
  farmland, water, edge = coverage border / sea, which gives the partly transparent tiles), equal shares per class
  present, and ~25% 'random' tiles uniform over the service's extent (real-use background). Positions are Gaussian
  around the anchor (sigma 10-40 km by zoom).
* Holdout (~15%): whole regions first (z10 Web Mercator cells, ~25-40 km, seeded-hash order up to 10% of tiles, the same cells for
  every layer of a country so no layer leaks a held-out area), then topped up per (layer, stratum) with random tiles to 15%.
* Phase subsets, fixed up front (tiles are fetched once and deleted after logging): every tile is in phase a (three tiers
  x q ladder, defaults); phase b (single-tool flips) and phase c (2^8 factorial, one tier) are stratified subsets per
  layer (nested: c within b), holdout tiles included in proportion so heuristics can be tested on them.
"""
import argparse, collections, hashlib, json, math, os, random, sys
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import logdb as L
from fetch_tiles import tile_xy, PROVIDERS as P1
from fetch_more import P as P2, polar_xy, MH

# ---------------------------------------------------------------- anchor areas (terrain, lat, lon)
NO = dict(city=[(59.913, 10.739), (60.392, 5.324), (63.43, 10.39), (69.65, 18.96), (58.97, 5.73)],
          mountain=[(61.636, 8.312), (62.45, 7.75), (69.60, 20.20), (61.90, 9.80), (60.10, 7.50), (68.30, 17.50)],
          forest=[(60.95, 11.75), (61.30, 12.20), (59.40, 8.60), (64.00, 11.50), (60.20, 9.50)],
          coast=[(67.93, 13.09), (62.47, 6.15), (66.00, 12.60), (70.60, 23.70), (58.10, 7.20)],
          glacier=[(61.70, 7.00), (60.03, 6.33), (66.60, 13.80), (61.65, 8.20)],
          farmland=[(58.75, 5.65), (59.30, 11.00), (60.70, 10.80), (63.75, 11.30)],
          water=[(60.85, 10.85), (59.60, 10.60), (62.00, 4.50), (69.20, 16.00)],
          edge=[(63.32, 12.17), (61.95, 4.40), (59.10, 11.45), (69.00, 28.90), (65.00, 14.40)])
CH = dict(city=[(47.37, 8.54), (46.95, 7.45), (46.20, 6.15), (46.00, 8.95), (47.05, 8.31)],
          mountain=[(46.02, 7.75), (46.58, 8.00), (46.50, 9.85), (46.95, 9.00), (46.30, 7.20), (46.65, 8.80)],
          forest=[(47.20, 7.10), (46.95, 7.80), (47.00, 7.94), (47.45, 8.25)],
          coast=[(46.51, 6.63), (47.60, 9.40), (47.00, 8.40), (46.17, 8.80)],
          glacier=[(46.47, 8.06), (46.60, 8.38), (46.42, 9.93), (45.95, 7.85)],
          farmland=[(47.10, 7.30), (47.55, 9.00), (46.80, 6.95), (47.30, 8.00)],
          water=[(46.45, 6.50), (46.90, 6.85), (47.25, 8.70)],
          edge=[(47.56, 7.59), (46.30, 6.40), (45.83, 9.00), (47.75, 8.60), (46.60, 10.45)])
FR = dict(city=[(48.857, 2.35), (45.76, 4.83), (43.30, 5.37), (43.60, 1.44), (45.19, 5.72), (47.22, -1.55)],
          mountain=[(45.92, 6.87), (42.80, 0.15), (44.95, 5.50), (44.90, 6.30), (42.20, 9.00), (45.50, 2.80)],
          forest=[(48.41, 2.67), (44.20, -0.90), (48.00, 7.00), (47.20, 4.00), (47.60, 1.60)],
          coast=[(48.82, -3.45), (43.21, 5.45), (49.40, 0.20), (46.00, -1.30), (43.45, 3.60)],
          glacier=[(45.88, 6.93), (45.33, 6.82), (44.93, 6.36), (42.65, 0.65)],
          farmland=[(48.30, 1.60), (49.00, 4.00), (49.90, 2.50), (46.50, 0.40)],
          water=[(45.73, 5.87), (45.85, 6.17), (43.00, 6.00), (46.40, 6.45)],
          edge=[(46.20, 6.15), (47.50, -4.60), (49.50, 7.20), (42.50, 2.50), (50.95, 1.70)])
BE = dict(city=[(50.85, 4.35), (51.22, 4.40), (50.63, 5.57), (51.05, 3.72)],
          mountain=[(50.50, 6.07), (50.25, 5.80)], forest=[(50.20, 5.60), (49.90, 5.20), (50.00, 4.70)],
          coast=[(51.20, 2.90), (51.33, 3.25)], farmland=[(50.65, 5.10), (51.00, 3.50), (50.55, 4.00)],
          water=[(50.18, 4.40), (51.35, 4.25)], edge=[(50.70, 6.20), (51.40, 4.90), (49.55, 5.80)])
DE = dict(mountain=[(47.42, 10.98), (48.00, 8.20)], forest=[(48.00, 8.20), (50.60, 10.70)], city=[(48.14, 11.58), (52.52, 13.40)],
          farmland=[(51.50, 11.00)], water=[(47.65, 9.30)], coast=[(54.40, 13.40)])
AQ = dict(mountain=[(-64.80, -62.90), (-85.00, 170.00), (-72.00, 2.00)], coast=[(-77.70, 166.70), (-66.00, 110.00), (-67.50, -68.00)],
          ice=[(-71.50, 10.00), (-80.00, 0.00), (-75.00, 120.00)], edge=[(-78.50, -170.0), (-62.20, -58.90)])
# extents for the 'random' stratum: (lat0, lon0, lat1, lon1) boxes
EXT = dict(NO=[(58.0, 6.0, 62.5, 11.5), (62.5, 8.0, 65.5, 14.0), (65.5, 12.5, 69.5, 19.5), (69.0, 18.0, 70.8, 30.0)],
           CH=[(45.85, 6.0, 47.75, 10.45)], FR=[(43.3, -1.0, 49.5, 7.5), (42.4, -1.5, 43.3, 3.0)], BE=[(49.5, 2.6, 51.4, 6.3)],
           OTM=[(58.0, 6.0, 62.5, 11.5), (45.85, 6.0, 47.75, 10.45), (43.3, -1.0, 49.5, 7.5), (47.5, 7.5, 51.0, 13.0)], AQ=[])
GROUPS = dict(NO=NO, CH=CH, FR=FR, BE=BE, AQ=AQ, OTM={k: NO.get(k, []) + CH.get(k, []) + FR.get(k, []) + DE.get(k, []) for k in set(NO) | set(CH) | set(FR) | set(DE)},
              STEEP={k: v for k, v in {**{'mountain': NO['mountain'] + CH['mountain'] + FR['mountain'], 'glacier': CH['glacier'] + FR['glacier'],
                                         'forest': CH['forest'] + FR['forest'], 'coast': NO['coast'], 'city': FR['city'][:3]}}.items()})
EXT['STEEP'] = EXT['CH'] + EXT['FR'] + EXT['NO']

Z_TOPO = {12: 1, 13: 2, 14: 3, 15: 3, 16: 3, 17: 2}
Z_16 = {12: 1, 13: 2, 14: 3, 15: 3, 16: 2}
# provider: (tiles, country group, zoom weights)
LAYERS = {
  'kartverket': (4300, 'NO', Z_TOPO), 'swisstopo': (4300, 'CH', Z_TOPO), 'ign': (4300, 'FR', Z_TOPO), 'otm': (1000, 'OTM', Z_TOPO),
  'ign-scan25': (1500, 'FR', {12: 1, 13: 2, 14: 3, 15: 3, 16: 3}), 'kv-grey': (1200, 'NO', Z_TOPO), 'kv-raster': (1200, 'NO', Z_16),
  'ch-grey': (1000, 'CH', Z_TOPO), 'ch-winter': (1000, 'CH', Z_TOPO), 'ngi': (1200, 'BE', Z_TOPO), 'bas': (800, 'AQ', {8: 1, 9: 2, 10: 2, 11: 2}),
  'ign-slopes': (1000, 'FR', {13: 2, 14: 3, 15: 3, 16: 2}), 'nve-steep': (1000, 'NO', Z_16), 'ch-slope30': (1000, 'CH', Z_16),
  'steep-app': (400, 'STEEP', {13: 2, 14: 3, 15: 2}), 'ign-shade': (1000, 'FR', Z_16), 'ch-relief': (1000, 'CH', Z_16),
  'ign-ortho': (1500, 'FR', {14: 2, 15: 3, 16: 3, 17: 2}), 'ch-aerial': (1500, 'CH', {14: 2, 15: 3, 16: 3, 17: 2}),
}
B_SHARE = 0.085        # phase b subset share per layer (min 60 tiles per layer)
C_SHARE = 0.0075       # phase c share (min 6 per layer), nested in b
HOLDOUT, REGION_P = 0.15, 0.10
NO_SEA_TERRAIN = {'bas': {'farmland', 'water'}}


def url(prov, z, x, y):
  if prov in P1: return P1[prov]['url'].format(z=z, x=x, y=y)
  if prov == 'steep-app': return MH.format(z=z - 1, x=x // 2, y=y // 2)
  c = P2[prov]; return c['url'].format(z=z, x=x, y=y, **c['kw'])


def region_cell(group, prov, lat, lon, z, x, y):
  if group == 'AQ': return f'AQ/{x >> max(0, z - 3)}/{y >> max(0, z - 3)}'
  cx, cy = tile_xy(lat, lon, 10)                     # z10 cells: ~25-40 km
  return f'{group if group not in ("OTM", "STEEP") else "EU"}/{cx}/{cy}'


def h01(*k):
  return int.from_bytes(hashlib.sha256('|'.join(map(str, k)).encode()).digest()[:8], 'big') / 2 ** 64


def sample_layer(rng, prov, n, group, zw, seed):
  anchors = {t: v for t, v in GROUPS[group].items() if v and t not in NO_SEA_TERRAIN.get(prov, set())}
  terrains = sorted(anchors)
  zs, zp = zip(*sorted(zw.items()))
  out = {}; tries = 0
  n_rand = 0 if not EXT[group] else int(round(0.25 * n))
  quota = {'random': n_rand, **{t: (n - n_rand) // len(terrains) + (1 if i < (n - n_rand) % len(terrains) else 0) for i, t in enumerate(terrains)}}
  for stratum, k in quota.items():
    got = 0
    while got < k and tries < 50 * n:
      tries += 1
      z = rng.choices(zs, zp)[0]
      if stratum == 'random':
        boxes = EXT[group]; b = rng.choices(boxes, [(b[2] - b[0]) * (b[3] - b[1]) for b in boxes])[0]
        lat, lon = rng.uniform(b[0], b[2]), rng.uniform(b[1], b[3]); terrain = 'random'
      else:
        lat0, lon0 = rng.choice(anchors[stratum]); terrain = stratum
        sig = 10 if z >= 15 else 20 if z >= 13 else 40                     # km
        lat = lat0 + rng.gauss(0, sig) / 111.0; lon = lon0 + rng.gauss(0, sig) / (111.0 * max(0.05, math.cos(math.radians(lat0))))
        if group == 'AQ': lat = max(-89.5, min(-60.0, lat))
      x, y = polar_xy(lat, lon, z) if group == 'AQ' else tile_xy(lat, lon, z)
      key = f'{prov}/{z}/{x}/{y}'
      if key in out: continue
      out[key] = dict(key=key, provider=prov, z=z, x=x, y=y, terrain=terrain, stratum=f'{prov}:{terrain}', lat=lat, lon=lon,
                      region=region_cell(group, prov, lat, lon, z, x, y))
      got += 1
  return list(out.values())


def design(seed, scale=1.0):
  rng = random.Random(seed); rows = []
  for prov, (n, group, zw) in LAYERS.items():
    rows += sample_layer(random.Random(f'{seed}:{prov}'), prov, max(10, int(n * scale)), group, zw, seed)
  # holdout: regions, then top-up per stratum
  # whole regions per country group, in seeded-hash order until they hold ~REGION_P of the group's tiles (the same cells
  # for every layer of the group)
  grp = collections.defaultdict(list)
  for r in rows: r['holdout'] = 0; r['holdout_kind'] = None; grp[r['region'].split('/')[0]].append(r)
  for g, lst in sorted(grp.items()):
    cells = collections.Counter(r['region'] for r in lst); held = set(); n = 0
    for c in sorted(cells, key=lambda c: h01(seed, 'region', c)):
      if n + cells[c] > REGION_P * len(lst): continue
      held.add(c); n += cells[c]
    for r in lst:
      if r['region'] in held: r['holdout'] = 1; r['holdout_kind'] = 'region'
  by = collections.defaultdict(list)
  for r in rows: by[r['stratum']].append(r)
  for st, lst in sorted(by.items()):
    need = int(round(HOLDOUT * len(lst))) - sum(r['holdout'] for r in lst)
    free = sorted((r for r in lst if not r['holdout']), key=lambda r: h01(seed, 'top', r['key']))
    for r in free[:max(0, need)]: r['holdout'] = 1; r['holdout_kind'] = 'tile'
  # phase subsets, stratified per layer x terrain x holdout (nested: c in b)
  for prov in LAYERS:
    lst = [r for r in rows if r['provider'] == prov]
    nb = max(60, int(round(B_SHARE * len(lst)))); nc = max(6, int(round(C_SHARE * len(lst))))
    strata = collections.defaultdict(list)
    for r in lst: strata[(r['terrain'], r['holdout'])].append(r)
    order = []
    for k in sorted(strata): strata[k].sort(key=lambda r: h01(seed, 'sub', r['key']))
    # round-robin over strata in proportion: interleave by rank / stratum size
    order = sorted(lst, key=lambda r: (strata[(r['terrain'], r['holdout'])].index(r) + 0.5) / len(strata[(r['terrain'], r['holdout'])]))
    for i, r in enumerate(order): r['subsets'] = 'a,b,c' if i < nc else 'a,b' if i < nb else 'a'
  for r in rows:
    r['url'] = url(r['provider'], r['z'], r['x'], r['y'])
    r['host'] = r['url'].split('/')[2]
    r['block'] = f"mh/{r['z'] - 1}/{r['x'] // 2}/{r['y'] // 2}" if r['provider'] == 'steep-app' else None
  # fetch order: interleave layers (so a partial run covers every layer), b/c members first within each layer
  rng.shuffle(rows)
  rows.sort(key=lambda r: (0 if 'c' in r['subsets'] else 1 if 'b' in r['subsets'] else 2))
  for i, r in enumerate(rows): r['seq'] = i
  return rows


def summary(rows, seed):
  L_ = ['# Encode-log sampling design', '', f'Generated by `bench/logsample.py --seed {seed}` (deterministic; the plan lives in the log database, not in git).',
        'Design rationale: see the module docstring of logsample.py. Phase a = every tile (3 tiers x q 55/65/75/85, defaults);',
        'phase b = single-tool flips from the map and photo baselines (3 tiers x q ladder); phase c = 2^8 tool factorial at the balanced tier.', '']
  tot = len(rows); ho = sum(r['holdout'] for r in rows)
  L_ += [f'Total {tot} tiles; holdout {ho} ({100 * ho / tot:.1f}%, region {sum(r["holdout_kind"] == "region" for r in rows)}, tile top-up {sum(r["holdout_kind"] == "tile" for r in rows)}); '
         f'phase b {sum("b" in r["subsets"] for r in rows)}; phase c {sum("c" in r["subsets"] for r in rows)}.', '']
  zs = sorted({r['z'] for r in rows})
  L_ += ['| layer | class | tiles | holdout | b | c | ' + ' | '.join(f'z{z}' for z in zs) + ' | strata |', '|---|---|---|---|---|---|' + '---|' * len(zs) + '---|']
  import common as C
  for prov in LAYERS:
    lst = [r for r in rows if r['provider'] == prov]
    zc = collections.Counter(r['z'] for r in lst); tc = collections.Counter(r['terrain'] for r in lst)
    L_.append(f'| {prov} | {C.kind(prov)} | {len(lst)} | {sum(r["holdout"] for r in lst)} | {sum("b" in r["subsets"] for r in lst)} | {sum("c" in r["subsets"] for r in lst)} | '
              + ' | '.join(str(zc.get(z, '')) for z in zs) + ' | ' + ', '.join(f'{t} {c}' for t, c in sorted(tc.items())) + ' |')
  cls = collections.Counter(C.kind(r['provider']) for r in rows)
  L_ += ['', 'By class: ' + ', '.join(f'{k} {v} ({100 * v / tot:.1f}%)' for k, v in cls.items()) + '.', '',
         'Requests per host (planned): ' + ', '.join(f'{h} {n}' for h, n in collections.Counter(r['host'] for r in rows).most_common()) + ' (steep-app: 4 Mapterhorn tiles per 2x2 block).']
  return '\n'.join(L_) + '\n'


def main():
  ap = argparse.ArgumentParser(); ap.add_argument('--seed', type=int, default=20261204); ap.add_argument('--scale', type=float, default=1.0)
  ap.add_argument('--dry-run', action='store_true'); ap.add_argument('--max-per-layer', type=int, help='smoke tests: keep the first N planned tiles per layer'); ap.add_argument('--db', default=L.DB_PATH)
  a = ap.parse_args()
  rows = design(a.seed, a.scale)
  if a.max_per_layer:
    cnt = collections.Counter(); keep = []
    for r in rows:
      cnt[r['provider']] += 1
      if cnt[r['provider']] <= a.max_per_layer: keep.append(r)
    rows = keep
  s = summary(rows, a.seed); print(s)
  if a.dry_run: return
  if not a.max_per_layer and a.scale == 1.0: open(os.path.join(HERE, 'log_design.md'), 'w').write(s)
  db = L.connect(a.db)
  have = {k for (k,) in db.execute('SELECT key FROM plan')}
  cols = ['key', 'provider', 'z', 'x', 'y', 'terrain', 'region', 'stratum', 'holdout', 'holdout_kind', 'subsets', 'url', 'host', 'seq', 'block']
  db.executemany(f'INSERT INTO plan ({",".join(cols)}) VALUES ({",".join("?" * len(cols))})', [[r[c] for c in cols] for r in rows if r['key'] not in have])
  db.commit(); print(f'plan: {len(rows) - len(have & {r["key"] for r in rows})} new rows', file=sys.stderr)


if __name__ == '__main__':
  main()
