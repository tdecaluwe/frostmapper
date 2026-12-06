import sys, itertools, json
from multiprocessing import Pool
from sard import *
C = [(.5, .5), (.25, .25), (1, 1)]
def job(a):
    st, ls, ps = a
    return st, ls, ps, run(st, ls, ps, centres=C, tgrid=4)
cfgs = []
for st in sys.argv[1:]:
    for ls in itertools.product(range(3), repeat=4):
        for ps in itertools.product(range(2), repeat=2):
            if ((ls[3], ls[2], ls[1], ls[0]), (ps[1], ps[0])) < (ls, ps): continue
            cfgs.append((st, ls, ps))
worst = {}
with Pool(4) as p:
    for st, ls, ps, o in p.imap_unordered(job, cfgs):
        print(json.dumps([st, ls, ps, o]), flush=True)
        for g, v in o.items():
            k = (st[0], g)
            if v > worst.get(k, (0,))[0]: worst[k] = (v, st, ls, ps)
for k, v in sorted(worst.items()): print('WORST', k, v)
