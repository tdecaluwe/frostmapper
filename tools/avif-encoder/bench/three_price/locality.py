"""Is a superblock coded worse only because of what surrounds it? Compares every superblock of the stitched tiles
that lies wholly inside one source with the same superblock in that source's own tile.
usage: locality.py DRIVER TILES.txt MIXED.txt [q,q] [s,s]    DRIVER: build.sh SRC OUT -DTINY_THREE_PRICE -DTINY_TP_SB_STATS
Cost = bytes + squared error / (8 lambda); superblocks next to a seam differ in their prediction too, so the figures are
for comparing two versions, and 'much worse' (over 1.25x and 16 bytes) is the one to watch."""
import collections, concurrent.futures as cf, json, os, subprocess, sys, tempfile
import numpy as np
drv, tiles, mixed = sys.argv[1:4]; Q, S = (sys.argv[4:] + ['40,60,80', '1,0.7,0.4'][len(sys.argv) - 4:])[:2]
rd = lambda f: [l.split() for l in open(f)]
src, mix = rd(tiles), rd(mixed); img = lambda p: np.fromfile(p, np.uint8).reshape(256, 256, 4)
cut = lambda a: [a[y:y + 64, x:x + 64].tobytes() for y in range(0, 256, 64) for x in range(0, 256, 64)]
where = collections.defaultdict(list)
for i, p in src:
  for b, h in enumerate(cut(img(p))): where[(b, h)].append(i)
pairs = [(i, b, where[(b, h)][0]) for i, p in mix for b, h in enumerate(cut(img(p))) if where.get((b, h))]
need = {i for i, _, _ in pairs} | {j for _, _, j in pairs}; todo = [t for t in src + mix if t[0] in need]
def run(k):
  with tempfile.TemporaryDirectory() as d:
    open(d + '/l', 'w').write('\n'.join(map(' '.join, todo[k::16])) + '\n')
    return subprocess.run([os.path.abspath(drv), d + '/l', Q, S, '1', d, '100'], capture_output=True, text=True, check=True).stdout
R = {}
with cf.ThreadPoolExecutor(os.cpu_count()) as ex:
  for o in ex.map(run, range(16)):
    for r in map(json.loads, o.splitlines()): R[(r['id'], r['q'], r['s'])] = r
lam = {q: None for q in map(int, Q.split(','))}
sys.path.insert(0, os.path.dirname(__file__))
per_byte = {40: 1500, 50: 850, 60: 425, 70: 200, 80: 90, 90: 25}   # squared error worth one byte
rows = collections.defaultdict(list); worst = []
for q in lam:
  for s in map(float, S.split(',')):
    for i, b, j in pairs:
      (w1, b1, e1), (w0, b0, e0) = R[(i, q, s)]['sb'][b], R[(j, q, s)]['sb'][b]
      c1, c0 = b1 + e1 / per_byte[q], b0 + e0 / per_byte[q]
      v = (c1, c0, w1, w0, c1 > 1.25 * c0 and c1 > c0 + 16)
      for k in ('all', i.split('__')[0], 'q%d' % q, 's%g' % s, 'of ' + j.split('__')[0]): rows[k].append(v)
      if v[4]: worst.append((round(c1 - c0), i, b, 'q%d s%g' % (q, s), '%d->%d bytes' % (b0, b1)))
print('superblocks in a stitched tile against the same ones at home: cost | work | much worse')
for k, v in sorted(rows.items()):
  a = np.array(v, float); print('  %-14s %+6.2f%% | %+5.1f%% | %4.1f%%  (n %d)' % (k, 100 * (a[:, 0].sum() / a[:, 1].sum() - 1), 100 * (a[:, 2].sum() / a[:, 3].sum() - 1), 100 * a[:, 4].mean(), len(a)))
for w in sorted(worst, reverse=True)[:12]: print('  ', *w)
