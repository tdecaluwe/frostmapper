"""Where bought palette trials spend their work, and what stopping them early would save.
usage: palette_exits.py LOG [NAME=substring,substring ...]     groups of tile ids; the rest is "other"

Line of the log: PAL chroma size photo limit pnu work [prep search finish code ranked final m  m:error:map:colours ...]
Work in units; costs in bytes (cost / 8 lambda). limit: the block's cost before the trial; ranked: squared error + map + colour
bits of the best palette before smoothing; final: the block's cost after the trial. pnu 0: too many colours, only prep was done."""
import sys, collections
def read(path, groups):
  trials = collections.defaultdict(list); group = None
  for line in open(path):
    p = line.split()
    if p[0] == 'T': group = next((g for g, keys in groups if any(k in p[1] for k in keys)), 'other'); continue
    if p[0] != 'PAL' or len(p) < 7: continue
    t = dict(chroma=int(p[1]), size=int(p[2]), limit=float(p[4]), m=0, tail=0, gain=0)
    if len(p) == 7: t.update(work=int(p[6]), prep=int(p[6]), search=0)
    else:
      work, prep, search, finish, code = map(int, p[6:11]); ranked, final = float(p[11]), float(p[12])
      t.update(work=work, prep=prep, search=search, tail=finish + code, m=int(p[13]), ratio=ranked / t['limit'], gain=max(0, t['limit'] - final))
    trials[group, t['chroma']].append(t)
  return trials
def main():
  groups = [(a.split('=')[0], a.split('=')[1].split(',')) for a in sys.argv[2:]]
  for (group, chroma), t in read(sys.argv[1], groups).items():
    s = lambda key, some: sum(x[key] for x in some); work, gain = s('work', t), s('gain', t); lost = [x for x in t if not x['gain']]
    print('%s, %s: %d trials, %.1f %% win, %.1f bytes per 1000 units' % (group, 'chroma' if chroma else 'luma', len(t), 100 - 100 * len(lost) / len(t), 1000 * gain / work))
    print('   losers, %% of all work: prep %.1f, search %.1f, tail (smoothing and coding) %.1f; without any palette under the limit %.1f' %
          (*(100 * s(k, lost) / work for k in ('prep', 'search', 'tail')), 100 * s('work', [x for x in lost if not x['m']]) / work))
    for low, high in ((0, .7), (.7, 1), (1, 1.2), (1.2, 1.5), (1.5, 2), (2, 1e9)):
      c = [x for x in t if x['m'] and low <= x['ratio'] < high]
      if c: print('   ranked / limit from %.1f: tail %5.1f %% of work, %5.1f %% win, %8.2f bytes per 1000 units of tail' % (low, 100 * s('tail', c) / work, 100 * sum(x['gain'] > 0 for x in c) / len(c), 1000 * s('gain', c) / max(1, s('tail', c))))
if len(sys.argv) < 2: sys.exit(__doc__)
main()
