"""eqt.py BASE.jsonl CAND.jsonl [-w] [-q30,60]: size of CAND per layer at the modelled time of BASE (runs with --ir), or at equal work (-w).
BASE needs settings close together: between two far apart the straight line flatters CAND by up to .15 %. Several files: a,b."""
import json,math,sys,collections
a=[x for x in sys.argv[1:] if not x.startswith('-q')]; q=[x[2:] for x in sys.argv if x.startswith('-q')]; Q=set(map(int,q[0].split(','))) if q else None
def L(n):
  d={}
  for m in n.split(','):
    for l in open(m):
      if l[0]=='{': r=json.loads(l); d[r['id'],r['q'],r['s']]=r
  return d
A,B=L(a[0]),L(a[1]); lay=lambda i:i.split('__')[0]
W='work' if '-w' in sys.argv else 'ms'
keys={k[:2] for k in A}&{k[:2] for k in B}; keys={k for k in keys if not Q or k[1] in Q}; SA=sorted({k[2] for k in A}); SB=sorted({k[2] for k in B},reverse=True)
SA=[s for s in SA if all(k+(s,) in A for k in keys)]
T0=max(s for s in SA)
P=collections.defaultdict(list)
for (i,qq,s),r in A.items():
  if s==T0: P[i].append((qq,r['psnr'],math.log(r['bytes'])))
sl={}
for i,l in P.items():
  l.sort()
  for n,(qq,p,b) in enumerate(l):
    u,v=l[max(0,n-1)],l[min(len(l)-1,n+1)]; sl[i,qq]=min(.3,max(.002,(v[2]-u[2])/(v[1]-u[1]))) if v[1]-u[1]>.3 else .08
def point(D,ks,s):
  t=by=b0=0; z=[]
  for qq in {k[1] for k in ks}:
    n=d=0
    for k in ks:
      if k[1]!=qq: continue
      r,o=D[k+(s,)],A[k+(T0,)]; t+=r[W]; n+=r['bytes']*math.exp(-sl[k]*(r['psnr']-o['psnr'])); d+=o['bytes']
    z.append(math.log(n/d))
  return t/len(ks),100*sum(z)/len(z)
G=['maps']+sorted({lay(k[0]) for k in keys}); print('%-11s'%W,*['%17s'%('s%g'%s) for s in SB])
for g in G:
  ks={k for k in keys if (lay(k[0])!='kodak' if g=='maps' else lay(k[0])==g)}
  if not ks: continue
  c=sorted(point(A,ks,s) for s in SA); o=[]
  for s in SB:
    t,z=point(B,ks,s); m=' '
    if t<=c[0][0]: b=c[0][1]; m='<'
    elif t>=c[-1][0]: b=min(x[1] for x in c); m='*'
    else:
      for p,n in zip(c,c[1:]):
        if p[0]<=t<=n[0]: b=p[1]+(n[1]-p[1])*math.log(t/p[0])/math.log(n[0]/p[0]) if n[0]>p[0] else p[1]; break
    o.append('%7.2f  %+6.2f%s '%(t/(1 if W=='ms' else 1e6),z-b,m))
  print('%-11s'%g,*['%17s'%x for x in o])
print('each cell: ms per tile of the candidate, size against the base curve at that ms (< faster than its fastest, * slower than its slowest)')
