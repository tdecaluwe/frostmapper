"""equal_work_common.py BASE CAND [-t] [-v]: size at equal work (-t: equal ms), mean per setting (-v: per picture), from rows of bq.py. Every curve of a picture is averaged over
one PSNR range, common to all its settings and both encoders: with a range per pair of curves two averages can cover different qualities."""
import json,math,sys,collections
import numpy as np
from scipy.interpolate import PchipInterpolator as P
a=[x for x in sys.argv[1:] if x[0]!='-']; W='ms' if '-t' in sys.argv else 'work'
def L(n):
  d=collections.defaultdict(dict)
  for l in open(n):
    if l[0]=='{': r=json.loads(l); d[r['id'],r['s']][r['q']]=r
  return d
A,B=map(L,a); S=sorted({k[1] for k in A},reverse=True); M=collections.defaultdict(list); w=lambda x:math.log(sum(r[W] for r in x.values()))
print('%-26s'%'',*['%9s'%('s%g'%s) for s in S])
for i in sorted({k[0] for k in A}):
  c={(n,s):sorted({round(r['psnr'],4):math.log(r['bytes']) for r in D[i,s].values()}.items()) for n,D in enumerate((A,B)) for s in S}
  lo,hi=max(v[0][0] for v in c.values()),min(v[-1][0] for v in c.values())
  if hi-lo<.3 or min(map(len,c.values()))<2: continue
  g=np.linspace(lo,hi,200); m={k:P(*zip(*v))(g).mean() for k,v in c.items()}; pts=sorted((w(A[i,s]),m[0,s]) for s in S); o=[]
  for s in S:
    x=w(B[i,s]); e=100*(math.exp(m[1,s]-np.interp(x,*zip(*pts)))-1); M[s].append(e); o.append('%+8.2f%s'%(e,' ' if pts[0][0]-.001<=x<=pts[-1][0]+.001 else '*'))
  if '-v' in sys.argv: print('%-26s'%i[:26],*o,' %.1f-%.1f dB'%(lo,hi))
print('%-26s'%'MEAN',*['%+8.2f '%np.mean(M[s]) for s in S])
