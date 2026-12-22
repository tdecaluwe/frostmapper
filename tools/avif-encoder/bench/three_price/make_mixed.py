"""Artificial 256x256 tiles stitched from tiles of different layers, to test decisions that should be local.
usage: make_mixed.py TILES.txt OUT_DIR OUT.txt PER_SHAPE SEED
TILES.txt / OUT.txt: "id path.rgba" per line, layer = id before "__". Every part keeps its place in the tile, so the
8x8 / 16x16 grid of JPEG sources stays aligned; the seams do not have to. Never mix development and held-out sources.
Shapes, two versions of each pair with the parts swapped (order matters to anything learned from top left on):
  rows, columns   split at 128, on a superblock edge          quad     four layers, one per 128x128 quarter
  offset          split at 40..216 in steps of 8, off the 64 grid   slant    slanted seam, through superblocks
  inset           a 72..120 pixel patch of one layer in another     checker  two layers alternating per 64x64"""
import collections, os, random, sys
import numpy as np
tiles_txt, out_dir, out_txt, per_shape, seed = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5])
rng = random.Random(seed); layers = collections.defaultdict(list)
for line in open(tiles_txt):
  i, p = line.split(); layers[i.split('__')[0]].append((i, p))
for v in layers.values(): v.sort()
os.makedirs(out_dir, exist_ok=True)
names, y, x = sorted(layers), *np.mgrid[0:256, 0:256]
uses = collections.Counter()
def pick(n):   # n layers, least used first
  order = sorted(names, key=lambda l: (uses[l], rng.random()))[:n]; uses.update(order); rng.shuffle(order)
  return [rng.choice(layers[l]) for l in order]
def short(t): return t[0].split('__')[0]
rows = []
def save(shape, n, parts, which):
  a = np.stack([np.fromfile(p, np.uint8).reshape(256, 256, 4) for _, p in parts])
  i = f"mix-{shape}__{n:02d}_{'_'.join(map(short, parts))}"; path = os.path.abspath(os.path.join(out_dir, i + '.rgba'))
  a[which, y, x].tofile(path); rows.append(f'{i} {path}')
for shape in ('rows', 'columns', 'quad', 'offset', 'slant', 'inset', 'checker'):
  for n in range(0, per_shape, 2):
    parts = pick(4 if shape == 'quad' else 2)
    if shape == 'rows': m = y >= 128
    elif shape == 'columns': m = x >= 128
    elif shape == 'quad': m = (y >= 128) * 2 + (x >= 128)
    elif shape == 'offset': m = (x if n % 4 else y) >= 8 * rng.randint(5, 27)
    elif shape == 'slant': c = rng.uniform(-.8, .8); m = (x - 128) + c * (y - 128) >= rng.randint(-40, 40)
    elif shape == 'inset': s, t, u = rng.randint(72, 120), rng.randint(8, 128), rng.randint(8, 128); m = (y >= t) & (y < t + s) & (x >= u) & (x < u + s)
    else: m = (x // 64 + y // 64) % 2
    m = m.astype(int); save(shape, n, parts, m); save(shape, n + 1, parts[::-1], m)
open(out_txt, 'w').write('\n'.join(rows) + '\n'); print(len(rows), 'tiles', dict(uses))
