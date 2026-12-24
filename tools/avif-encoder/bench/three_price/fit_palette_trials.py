#!/usr/bin/env python3
"""fit_palette_trials.py LOG...   rewrites the palette rows of tiny/src/three_price_trials.inc.
LOG: "TPT" lines of a -DTP_TRIAL_LOG=2 -include stdio.h build, where every step of a palette is bought: kind, block size,
class, qindex, bytes offered, bytes saved, work. A trial's steps come innermost first: code, search, the whole trial.
Encode at every qindex of leaf_trial_knots (qualities 15, 40, 80 of ../quality_scale.h), at least.
A step's yield counts what the steps inside it bring and cost at PRICE, where they are bought by their own yields.
Yields and levels are smoothed as in fit_trials.py."""
import sys, os, re, math, collections
PRICE = 2 ** (-170 / 16)   # bytes per work unit: a setting of about .8
INC = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'tiny', 'src', 'three_price_trials.inc')
names = {4: 'palette', 5: 'chroma_palette', 11: 'palette_search', 12: 'chroma_palette_search', 13: 'palette_code', 14: 'chroma_palette_code'}
text = open(INC).read(); knots = [int(v) for v in re.search(r'knots\[3\] = \{(.*?)\}', text)[1].split(',')]
trials, open_steps = [], {}     # [whole, search or None, code or None], a step: (kind, size, class, qindex, offered, saved, work)
for path in sys.argv[1:]:
  open_steps = {}
  for line in open(path):
    p = line.split()
    if not p or p[0] != 'TPT': continue
    k, n, c, q = map(int, p[1:5]); step = (k, int(math.log2(n)) - 3, c, q, *map(float, p[5:8]))
    if k in (11, 12, 13, 14): open_steps[k] = step
    elif k in (4, 5):
      search, code = open_steps.pop(k + 7, None), open_steps.pop(k + 9, None)
      if step[4] < 1e5 and (not code or search): trials.append([step, search, code])
steps = lambda v: round(4 * math.log2(max(v, 1e-6)))      # quarter octaves
def fit(rows):   # of one kind: size, class, qindex, offered, saved, work
  cell = collections.defaultdict(lambda: [0, 0, 0, 0])
  for n, c, q, o, s, w in rows:
    for key in ((n, c, None), (n, c, q)):
      e = cell[key]; e[0] += 1; e[1] += o; e[2] += s; e[3] += w
  def yield_of(n, c):
    e = cell[n, c, None]; near = [cell[n, i, None] for i in (c - 1, c + 1) if 0 <= i < 8 and cell[n, i, None][1] > 0]
    row = [sum(cell[n, i, None][j] for i in range(8)) for j in range(4)]
    prior = sum(x[2] for x in near) / sum(x[1] for x in near) if near else row[2] / row[1] if row[1] else .02
    mean = e[1] / e[0] if e[0] else 1
    return (e[2] + prior * 50 * mean) / (e[1] + 50 * mean + 1e-9)
  table = {(n, c): min(60, max(0, -steps(yield_of(n, c)))) for n in range(4) for c in range(8)}
  def level(n, q):
    count, expected, saved = (sum(f(n, c, cell[n, c, q]) for c in range(8)) for f in (lambda n, c, e: e[0], lambda n, c, e: e[1] * 2 ** (-table[n, c] / 4), lambda n, c, e: e[2]))
    if not count or not expected: return 0
    extra = expected * 200 / count
    return max(-60, min(60, steps((saved + extra) / (expected + extra))))
  levels = {(n, q): level(n, q) for n in range(4) for q in knots}
  work = {q: round(sum(cell[n, c, q][3] for n in range(4) for c in range(8)) / max(1, sum(cell[n, c, q][0] * 4 ** n for n in range(4) for c in range(8)))) for q in knots}
  return table, levels, work
def buys(model, step):   # by the prior alone, as the encoder starts
  table, levels, work = model; _, n, c, q, offered = step[:5]
  i = q < knots[1]; t = min(1, max(0, (knots[i] - q) / (knots[i] - knots[i + 1]))); mid = lambda f: f(knots[i]) * (1 - t) + f(knots[i + 1]) * t
  return offered * 2 ** ((mid(lambda k: levels[n, k]) - table[n, c]) / 4) > PRICE * mid(lambda k: work[k]) * 4 ** n
models = {}
for uv in (0, 1):
  own = [t for t in trials if t[0][0] == 4 + uv]
  models[13 + uv] = fit([t[2][1:] for t in own if t[2]])
  for t in own:   # what the search brings and costs when the code step is bought by its own yield
    if t[2] and not buys(models[13 + uv], t[2]): t[1] = (*t[1][:5], 0, t[1][6] - t[2][6]); t[0] = (*t[0][:5], 0, t[0][6] - t[2][6])
  models[11 + uv] = fit([t[1][1:] for t in own if t[1]])
  for t in own:
    if t[1] and not buys(models[11 + uv], t[1]): t[0] = (*t[0][:5], 0, max(0, t[0][6] - t[1][6]))
  models[4 + uv] = fit([t[0][1:] for t in own])
  print(4 + uv, len(own), 'trials; work per 8x8 block', {names[k]: models[k][2] for k in (4 + uv, 11 + uv, 13 + uv)}, file=sys.stderr)
rows = lambda f, inner: ', '.join('{' + ', '.join(str(f(n, i)) for i in inner) + '}' for n in range(4))
part = text.split('static constexpr '); assert len(part) == 5
def put(block, k, row): return re.sub(r'  \{.*\},   // %s\n' % names[k].replace('_', '[ _]'), lambda m: '  {' + row + '},   // ' + names[k] + '\n', block)
for k, (table, levels, work) in models.items():
  part[2] = put(part[2], k, rows(lambda n, c: table[n, c], range(8))); part[3] = put(part[3], k, rows(lambda n, q: levels[n, q], knots))
head, body = part[4].split(' = ', 1); w = [r.split(',') for r in re.findall(r'\{([\d, ]+)\}', body)]
for k, m in models.items(): w[k] = [str(min(65535, m[2][q])) for q in knots]
part[4] = head + ' = {' + ', '.join('{' + ', '.join(x.strip() for x in r) + '}' for r in w) + '};\n'
open(INC, 'w').write('static constexpr '.join(part))
