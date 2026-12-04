"""argv: spec (g:bound,...), extra points as x,y;x,y;... -> per-config margin, worst."""
import os, sys, json, time
from multiprocessing import Pool
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pl_lib
spec = [tuple(g.split(':')) for g in sys.argv[1].split(',')]
extra = [tuple(map(float, p.split(","))) for p in sys.argv[2].split(";")] if len(sys.argv) > 2 and sys.argv[2] else [(0.5, 0.5)]
def f(ls): return ls, pl_lib.margin(ls, spec, extra)
t = time.time()
with Pool(4) as p: res = p.map(f, pl_lib.KEYS)
res.sort(key=lambda r: -r[1])
print(sys.argv[1:], "all", [(l, round(m, 2)) for l, m in res], "worst", [(l, round(m, 3)) for l, m in res[:4]], 'n', len(res), round(time.time() - t), 's', flush=True)
