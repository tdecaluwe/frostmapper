"""PSNR at equal size against CPU time across the speed range, both encoders, per layer.
usage: plot_psnr_cpu.py BASE_SCORED.jsonl TP_SCORED.jsonl OUT.png [--before TP_BEFORE_SCORED.jsonl LABEL]
                        [--label TP_LABEL] [--title TITLE] [--xlabel XLABEL] [--aom AOM_SCORED.jsonl LABEL] [--focus]
--focus fits each panel's y axis to our encoders and the top of libaom; libaom below it is cut off and said so.
--before adds an earlier TP run as a grey dashed curve (what a change moved).
--aom adds libaom (fmavif-cli, s = cpu-used, labelled cpuN) on the same axes.
Every encode is moved to a common size per (tile, quality) along its local rate slope:
    PSNR_eq = PSNR - ln(bytes / bytes_ref) / k,   bytes_ref = geometric mean of the baseline's sizes,
so a point's height is the PSNR it would have at that size. Per speed: mean CPU ms (x, log) and mean
PSNR_eq relative to the baseline at speed 1 (y), over the layer's tiles and qualities."""
import json, math, sys, collections
import matplotlib
matplotlib.use('Agg')
import matplotlib.pyplot as plt

K = {40: 0.085, 50: 0.080, 60: 0.078, 70: 0.073, 80: 0.073, 90: 0.078}
BLUE, ORANGE, AQUA = '#257de0', '#f47230', '#00b894'   # categorical slots 1-3 (light)
INK, INK2, GRID = '#191919', '#666666', '#e6e6e6'

def load(p): return [json.loads(l) for l in open(p)]
def opt(name, n=1, default=None):
  if name not in sys.argv: return default
  i = sys.argv.index(name); return sys.argv[i + 1:i + 1 + n] if n > 1 else sys.argv[i + 1]
base, tp = load(sys.argv[1]), load(sys.argv[2])
before = opt('--before', 2)
aom = opt('--aom', 2)
aom_rows = load(aom[0]) if aom else None
tp_label = opt('--label', 1, 'three-price')
title = opt('--title', 1, 'PSNR at equal size against CPU time, across each encoder\'s speed range (bm7, qualities 40-90)')
xlabel = opt('--xlabel', 1, 'CPU ms per encode (mean, log)')
base = [r for r in base if r['s'] != 0.3]      # the baseline clamps below 0.5: 0.3 repeats 0.5
ref = collections.defaultdict(list)
for r in base: ref[(r['id'], r['q'])].append(math.log(r['bytes']))
ref = {k: sum(v) / len(v) for k, v in ref.items()}

def curve(rows, layer):
  acc = collections.defaultdict(lambda: [0.0, 0.0, 0])
  for r in rows:
    if layer != 'all layers' and r['id'].split('__')[0] != layer: continue
    if layer == 'all layers' and r['id'].startswith('kodak'): continue
    k = (r['id'], r['q'])
    if k not in ref: continue
    eq = r['psnr'] - (math.log(r['bytes']) - ref[k]) / K[r['q']]
    a = acc[r['s']]; a[0] += r['ms']; a[1] += eq; a[2] += 1
  return sorted(((s, a[0] / a[2], a[1] / a[2]) for s, a in acc.items()), key=lambda t: -t[0])

layers = ['all layers'] + sorted({r['id'].split('__')[0] for r in base} - {'kodak'}) + ['kodak']
fig, axes = plt.subplots(4, 4, figsize=(15, 12.5))
plt.rcParams.update({'font.size': 9})
for ax, layer in zip(axes.flat, layers):
  b, t = curve(base, layer), curve(tp, layer)
  y0 = b[0][2]                                   # baseline, speed 1
  if before:
    c = curve(load(before[0]) if isinstance(before[0], str) else before[0], layer)
    ax.plot([p[1] for p in c], [p[2] - y0 for p in c], '--', color='#9c9c9c', lw=1.4, marker='o', ms=3.5,
            mec='white', mew=0.8, label=before[1], zorder=2)
  series = [(b, BLUE, '1b314b1', 's'), (t, ORANGE, tp_label, 's')]
  if aom_rows: series.append((curve(aom_rows, layer), AQUA, aom[1], 'cpu'))
  for c, col, lab, pre in series:
    xs = [p[1] for p in c]; ys = [p[2] - y0 for p in c]
    ax.plot(xs, ys, '-', color=col, lw=2, marker='o', ms=5, mec='white', mew=1.2, label=lab, zorder=3)
    for s, x, y in ((c[0][0], xs[0], ys[0]), (c[-1][0], xs[-1], ys[-1])):   # label the speed range ends
      ax.annotate(f'{pre}{s:g}', (x, y), textcoords='offset points', xytext=(4, -11 if col == ORANGE else 6),
                  fontsize=7.5, color=INK2, annotation_clip=True)
  ax.set_xscale('log')
  if '--focus' in sys.argv:
    own = [p[2] - y0 for c in ([b, t] + ([curve(load(before[0]), layer)] if before else [])) for p in c]
    ao = [p[2] - y0 for p in series[-1][0]] if aom_rows else []
    span = max(max(own) - min(own), 0.3)
    lo, hi = min(own) - 0.45 * span, max(own + ao) + 0.12 * span
    ax.set_ylim(lo, hi)
    below = [f"cpu{p[0]:g}" for p, y in zip(series[-1][0], ao) if y < lo] if aom_rows else []
    if below: ax.text(0.98, 0.02, 'libaom ' + (f'{below[0]}-{below[-1][3:]}' if len(below) > 1 else below[0]) + ' below view', transform=ax.transAxes, ha='right', va='bottom', fontsize=7.5, color=INK2)
  ax.set_title(layer + (' (12 map layers)' if layer == 'all layers' else ''), fontsize=10, color=INK, loc='left')
  ax.grid(True, which='both', color=GRID, lw=0.6); ax.set_axisbelow(True)
  for sp in ('top', 'right'): ax.spines[sp].set_visible(False)
  for sp in ('left', 'bottom'): ax.spines[sp].set_color('#bbbbbb')
  ax.tick_params(colors=INK2, labelsize=8)
  ax.xaxis.set_major_formatter(matplotlib.ticker.FuncFormatter(lambda v, _: f'{v:g}'))
  ax.xaxis.set_minor_formatter(matplotlib.ticker.FuncFormatter(lambda v, _: f'{v:g}' if str(int(v))[0] in '25' and v == int(v) else ''))
for ax in axes.flat[len(layers):]: ax.axis('off')
for ax in axes[-1]: ax.set_xlabel(xlabel, color=INK2)
for ax in axes[:, 0]: ax.set_ylabel('dB at equal size vs 1b314b1 s1', color=INK2)
h, l = axes.flat[0].get_legend_handles_labels()
axes.flat[len(layers)].legend(h, l, frameon=False, loc='center left', fontsize=11)
fig.suptitle(title, x=0.01, ha='left', fontsize=12, color=INK)
fig.text(0.01, 0.955, 'Each encode moved to a common size per tile and quality: PSNR - ln(bytes/ref)/k, '
         'ref = geometric mean of the baseline\'s sizes. Higher and further left is better.', fontsize=9, color=INK2)
fig.tight_layout(rect=(0, 0, 1, 0.95))
fig.savefig(sys.argv[3], dpi=160)
print('wrote', sys.argv[3])
