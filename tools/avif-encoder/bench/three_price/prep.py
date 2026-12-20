"""Write the benchmark corpus as raw RGBA plus train/test lists.
usage: prep.py OUTDIR PER_LAYER
Tiles come from the bench cache manifest. Uniform tiles are dropped (the JS wrapper caches them by colour).
Split: by area (provider, terrain, zoom): alternate areas go to train and test, so no test tile shares a
neighbourhood with a training tile."""
import os, sys, json, hashlib
import numpy as np
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))
import common as C
out, per = sys.argv[1], int(sys.argv[2])
os.makedirs(os.path.join(out, 'rgba'), exist_ok=True)
man = C.manifest()
by = {}
for t in man: by.setdefault(t['provider'], []).append(t)
train, test, info = [], [], {}
for prov, tiles in sorted(by.items()):
  if C.kind(prov) == 'data': continue
  areas = {}
  for t in tiles:
    areas.setdefault((t.get('terrain', ''), t['file'].split('/')[-1].split('_')[0]), []).append(t)
  keys = sorted(areas)
  picked = {'train': [], 'test': []}
  for i, k in enumerate(keys):
    picked['test' if i % 2 else 'train'] += sorted(areas[k], key=lambda t: t['file'])
  for split, lst in picked.items():
    # stratify: round-robin over areas until PER tiles
    groups = {}
    for t in lst: groups.setdefault((t.get('terrain', ''), t['file'].split('/')[-1].split('_')[0]), []).append(t)
    order, i = [], 0
    while len(order) < per and any(groups.values()):
      for g in sorted(groups):
        if groups[g] and len(order) < per:
          t = groups[g].pop(0)
          try: a = C.load_rgba(t)
          except Exception: continue
          if a.shape != (256, 256, 4) or (a == a[0, 0]).all(): continue
          order.append((t, a))
    for t, a in order:
      tid = prov + '__' + C.tile_name(t).replace('.', '_')
      p = os.path.join(out, 'rgba', tid + '.rgba'); a.tofile(p)
      (train if split == 'train' else test).append(f'{tid} {p}')
      info[tid] = dict(layer=prov, terrain=t.get('terrain'), alpha=bool((a[:, :, 3] < 255).any()))
open(os.path.join(out, 'train.txt'), 'w').write('\n'.join(train) + '\n')
open(os.path.join(out, 'test.txt'), 'w').write('\n'.join(test) + '\n')
json.dump(info, open(os.path.join(out, 'tiles.json'), 'w'))
cnt = {}
for tid, i in info.items(): cnt[i['layer']] = cnt.get(i['layer'], 0) + 1
print(len(train), 'train', len(test), 'test', cnt)
