#!/usr/bin/env python3
"""fine_ladder.py OUT LIST SETTING BASE BENCH..   size at equal PSNR over 22 qualities per picture, a cubic through each curve.
Four qualities are too few to judge one picture: the curves of tiles with few colours are jagged by 2 to 4 %, whatever the encoder,
and a picture that seems 3 % worse at 20/40/60/80 is often within .3 % here. Benches as for bq.py; OUT keeps the runs."""
import json, math, os, subprocess, sys, warnings, numpy as np
warnings.simplefilter('ignore')
HERE = os.path.dirname(os.path.abspath(__file__))
def difference(a, b):
  a, b = np.array(a), np.array(b); centre = (a[:, 0].mean() + b[:, 0].mean()) / 2; half = np.ptp(a[:, 0]) / 2
  if half < 1: return None   # hardly any range of quality
  pa, pb = (np.polyfit((z[:, 0] - centre) / half, z[:, 1], 3) for z in (a, b))
  at = (np.linspace(max(a[:, 0].min(), b[:, 0].min()), min(a[:, 0].max(), b[:, 0].max()), 50) - centre) / half
  return 100 * np.mean(np.polyval(pb, at) - np.polyval(pa, at))
def main():
  out, listing, setting, *benches = sys.argv[1:]; curves = []
  os.makedirs(out, exist_ok=True)
  for bench in benches:
    path = os.path.join(out, '%s_%s_%s.jsonl' % (os.path.basename(bench), setting, os.path.basename(listing)))
    if not os.path.exists(path): subprocess.run([sys.executable, 'bq.py', 'run', os.path.abspath(bench), os.path.abspath(listing), ','.join(map(str, range(18, 84, 3))), setting, os.path.abspath(path), '--env', 'TP_WITH_EFFORT=' + setting], cwd=HERE, check=True, stdout=subprocess.DEVNULL)
    curves.append({})
    for r in map(json.loads, open(path)): curves[-1].setdefault(r['id'].split('/')[-1], []).append((r['psnr'], math.log(r['bytes'])))
  for bench, curve in zip(benches[1:], curves[1:]):
    found = {i: difference(curves[0][i], c) for i, c in curve.items() if i in curves[0]}; found = {i: d for i, d in found.items() if d is not None}
    layers = {}
    for i, d in found.items(): layers.setdefault(i.split('__')[0], []).append(d)
    v = np.array(list(found.values())); worst = sorted(found, key=found.get)[-3:][::-1]
    print('%s %s: %+.3f %% (+- %.3f), %d pictures over +1 %%, %d under -1 %%; worst %s | %s' % (setting, os.path.basename(bench), np.mean([np.mean(d) for d in layers.values()]), v.std() / len(v) ** .5,
          (v > 1).sum(), (v < -1).sum(), ', '.join('%s %+.2f' % (i, found[i]) for i in worst), ' '.join('%s %+.2f' % (k, np.mean(d)) for k, d in sorted(layers.items()))))
if __name__ == '__main__': main()
