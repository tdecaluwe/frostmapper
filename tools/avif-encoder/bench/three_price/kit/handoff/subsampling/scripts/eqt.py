# eqt.py: size at equal quality AND equal modelled time, per layer. Reads what measure.sh wrote.
#   ours, 4:2:0 and 4:2:2 against our 4:4:4; and, where r/aom* exist, libaom's 4:2:0 against its 4:4:4 at equal speed setting
#   and our 4:2:0 against libaom's 4:2:0 at equal modelled time.
# Both sides of a comparison get the same weights (the mode's: 4:1:1 or 2:1:1; then 6:1:1; then RGB PSNR). opsnr of two files in
# different modes must never be compared directly: its weights follow the file.
import collections, glob, json, math, os, re
import numpy as np
from scipy.interpolate import PchipInterpolator
ROOT = os.environ['SUB_WORK'] + '/r/'
PHOTOS = 'kodak', 'ch-winter', 'ign-ortho', 'swisstopo'   # the Swiss two are shaded map drawings, stored as JPEG
load = lambda name: [r for r in map(json.loads, open(ROOT + name + '.j')) if r.get('work', 1)]   # no work: turned lossless
layer = lambda i: i.split('__')[0] if '__' in i else 'kodak'
key = lambda s: round(float(s), 3)

def quality(r, weight, mode):   # luma : 1 : 1 with luma `weight`; 0: RGB PSNR
  if not weight: return r['psnr']
  mse = lambda d: 65025 * 10 ** (-d / 10)
  w, own, luma = 8 * mse(r['wpsnr']), mse(r['opsnr']), {'444': 0, '422': 2, '420': 4}[mode]
  # wpsnr: 6 y + c. opsnr: y + c / luma for a subsampled file; for 4:4:4, and grey, the RGB error, about y + c.
  if luma and abs(r['opsnr'] - r['psnr']) > 1e-9: y = (w - luma * own) / (6 - luma); c = w - 6 * y
  else: y = (w - own) / 5; c = max(0, own - y)
  return 10 * math.log10(65025 / max(1e-4, y + c / weight))
def curves(rows, weight, mode):
  d = collections.defaultdict(list)
  for r in rows: d[r['id'], key(r['s'])].append((quality(r, weight, mode), math.log(r['bytes'])))
  return d
def loss(a, b):   # mean of log size of b over a, over the qualities both reach
  def curve(p):
    p = sorted(p); q = p[:1]
    for x in p[1:]:
      if x[0] > q[-1][0] + 1e-6: q.append(x)
    return (PchipInterpolator(*zip(*q)), q[0][0], q[-1][0]) if len(q) > 1 else None
  a, b = curve(a), curve(b)
  if not a or not b: return None
  low, high = max(a[1], b[1]), min(a[2], b[2])
  if high - low < .3: return None
  x = np.linspace(low, high, 60); return float(np.mean(b[0](x) - a[0](x)))
def table(title, names, columns):
  print('\n' + title); print(f"{'':12}" + ''.join(f'{n:>10}' for n in names))
  found = {l for c in columns for l in c}; order = [l for l in PHOTOS if l in found] + sorted(found - set(PHOTOS))
  percent = lambda v: f'{100 * math.expm1(np.mean(v)):+10.2f}' if len(v) else f"{'-':>10}"
  for l in order: print(f'{l:12}' + ''.join(percent(c.get(l, [])) for c in columns))
  for n, some in ('photos', [l for l in order if l in PHOTOS]), ('maps', [l for l in order if l not in PHOTOS]):
    print(f'{n:12}' + ''.join(percent([np.mean(c[l]) for l in some if c.get(l)]) for c in columns))

FULL, TIME, MEAN = {}, {}, {}   # rows; log ms per tile and setting; log ms per setting over the --ir tiles
for m in '444', '420', '422':
  FULL[m] = load('full_' + m); timed = load('t_' + m)
  fit = np.polyfit(np.log([r['work'] for r in timed]), np.log([r['ms'] for r in timed]), 1)
  spread = np.std(np.log([r['ms'] for r in timed]) - np.polyval(fit, np.log([r['work'] for r in timed])))
  d = collections.defaultdict(list)
  for r in FULL[m]: d[r['id'], key(r['s'])].append(np.polyval(fit, math.log(r['work'])))
  TIME[m] = {k: float(np.mean(v)) for k, v in d.items()}
  ids = {r['id'] for r in timed}; MEAN[m] = {s: float(np.mean([v for (i, t), v in TIME[m].items() if t == s and i in ids])) for s in {k[1] for k in TIME[m]}}
  own = {s: math.exp(np.mean([math.log(r['ms']) for r in timed if key(r['s']) == s])) for s in sorted({key(r['s']) for r in timed}, reverse=True)}
  print(m, 'modelled ms by setting', {s: round(v, 2) for s, v in own.items()}, 'ms = work ^ %.2f, spread %.1f %%' % (fit[0], 100 * spread))

def at_time(points, x):   # points: (log ms, loss); nothing beyond 5 % outside
  points.sort()
  return float(np.interp(x, *zip(*points))) if len(points) > 1 and points[0][0] - .05 <= x <= points[-1][0] + .05 else None
for m, luma in ('420', 4), ('422', 2):
  for weight, name in (luma, f'{luma}:1:1'), (6, '6:1:1'), (0, 'RGB PSNR'):
    A, B = curves(FULL['444'], weight, '444'), curves(FULL[m], weight, m)
    settings = sorted({k[1] for k in A}, reverse=True); time, setting = {s: collections.defaultdict(list) for s in settings}, collections.defaultdict(list)
    for i, s in A:
      points = [(TIME[m][i, t], l) for t in settings if (l := loss(A[i, s], B[i, t])) is not None]
      if (l := at_time(points, TIME['444'][i, s])) is not None: time[s][layer(i)].append(l)
      if (l := loss(A[i, s], B[i, s])) is not None: setting[layer(i)].append(l)
    table(f'{m} against our 444, {name}: size %, at the time of 444 at each setting; last, at equal setting', [f's{s:g}' for s in settings] + ['setting'], [time[s] for s in settings] + [setting])

speeds = sorted({int(re.search(r'aom0-(\d+)\.j$', f)[1]) for f in glob.glob(ROOT + 'aom0-*.j')}, reverse=True)
if speeds:
  aom = {(x, s): load(f'aom{x}-{s}') for x in (0, 1) for s in speeds}
  ms = {k: float(np.mean([math.log(r['ms']) for r in load(f'taom{k[0]}-{k[1]}')])) for k in aom}
  print('\nlibaom modelled ms, 444 and 420 by speed', {s: (round(math.exp(ms[0, s]), 1), round(math.exp(ms[1, s]), 1)) for s in speeds})
  own = []
  for s in speeds:
    a, b = curves(aom[0, s], 4, '444'), curves(aom[1, s], 4, '420'); o = collections.defaultdict(list)
    for k in a:
      if (l := loss(a[k], b[k])) is not None: o[layer(k[0])].append(l)
    own.append(o)
  table('libaom 420 against its 444 at the same speed, 4:1:1: size %', [f'speed {s}' for s in speeds], own)
  for x, m, weight, name in (1, '420', 4, '4:1:1'), (0, '444', 0, 'RGB PSNR'):
    B, against = curves(FULL[m], weight, m), []
    for s in speeds:
      a, g = curves(aom[x, s], weight, m), collections.defaultdict(list)
      for k in a:
        points = [(MEAN[m][t], l) for t in MEAN[m] if (l := loss(a[k], B[k[0], t])) is not None]
        if (l := at_time(points, ms[x, s])) is not None: g[layer(k[0])].append(l)
      against.append(g)
    table(f'our {m} against libaom {m} at equal modelled time, {name}: size % ("-": outside our range of times)', [f'speed {s}' for s in speeds], against)
