"""fit_shape_yield.py LOG..: tables rect_yield, rect_plain, rect_mapped, rect_units of rect.inc from logs of trials (numpy).

Each LOG is one part of the tiles (use 8; each is left out once for the check). Lines, one per trial, printed just before
trial.learn() in decide_rect() (<stdio.h>; `bytes`, `density`, `band`, `palettes`, `kind`, `start` are there; `whole - cost` is the saving):
  fprintf(stderr, "K %d %d %d %d %.4g %.4g %llu\\n", kind, density, band, palettes, bytes, (whole - cost) / (8 * E.lambda), (unsigned long long)((tp_work - start) >> 12));
Run at a fixed price (TP_EFFORT=1, settings .6 and .3, q20 to 80), so that many trials are bought. Add tiles with few colours:
they decide rect_mapped."""
import sys, numpy as np
rows = [[i] + [float(x) for x in l.split()[1:]] for i, f in enumerate(sys.argv[1:]) for l in open(f, errors='replace') if l[:2] == 'K ' and len(l.split()) == 8]
part, kind, den, band, pal, offered, saved, units = np.array(rows).T; kind, den, band, pal = (x.astype(int) for x in (kind, den, band, pal))
KINDS = 5; level = np.array([1, 2, 3, 2, 3])[kind]; area = 4. ** (level - 1)
def fit(use, features, y, o, prior=60):   # kind x density, then a factor per feature; thin cells lean on the kind's mean
  base = np.zeros((KINDS, 8))
  for k in range(KINDS):
    m = use & (kind == k)
    if not m.any(): continue
    mean, weight = max(y[m].sum(), 1e-3) / o[m].sum(), prior * o[m].mean() / 2
    for d in range(8): i = m & (den == d); base[k, d] = max((y[i].sum() + mean * weight) / (o[i].sum() + weight), 1e-5)
  p, factors = base[kind, den] * o, {}
  for _ in range(3):
    for name, key in features.items():
      f = np.ones(key.max() + 1)
      for v in range(key.max() + 1):
        i = use & (key == v)
        if i.sum() > 50: f[v] = max(y[i].sum(), .01) / max(p[i].sum(), 1e-3)
      factors[name] = factors.get(name, 1) * f; p = p * f[key]
  return p, base, factors
everything = np.ones(len(part), bool); features = {'band': band, 'pal': pal}
predicted, cost = np.zeros(len(part)), np.zeros(len(part))
for t in np.unique(part):
  out = part == t; predicted[out] = fit(~out, features, saved, offered)[0][out]; cost[out] = fit(~out, {}, units, area)[0][out]
order = np.argsort(-predicted / cost); w, g = np.cumsum(units[order]) / units.sum(), np.cumsum(saved[order]) / saved.sum()
print(len(part), 'trials; parts left out: the best 10/20/35/50 % of the work bring', *('%.0f' % (100 * np.interp(x, w, g)) for x in (.1, .2, .35, .5)), '% of the saving')
_, base, factors = fit(everything, features, saved, offered); _, work, _ = fit(everything, {}, units, area)
quarters = lambda x: np.round(-4 * np.log2(np.maximum(x, 2.**-20))).astype(int)
b, p = quarters(factors['band']), quarters(factors['pal']); table = np.clip(quarters(base) + b.min() + p.min(), 0, 80); work = np.round(work).astype(int)
print('Cells below density 3 hold few trials: copy column 3 or 2 there by hand if they look wild.')
text = lambda m: '{' + ', '.join('{' + ', '.join(map(str, r)) + '}' for r in m) + '}'
print('rect_yield =', text(table)); print('rect_plain =', (b - b.min()).tolist(), 'rect_mapped =', (p - p.min()).tolist()); print('rect_units =', text(work))
