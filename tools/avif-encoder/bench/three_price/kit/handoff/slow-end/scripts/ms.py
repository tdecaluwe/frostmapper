"""ms.py BASE CAND [prefix] [-l per layer] : size at EQUAL MODELLED TIME. Time from the --ir runs per setting (r/PREFIX_BIN_S.j), size at equal quality from the same tiles;
the base's own time-size curve is interpolated in log time, end slopes extended."""
import json,math,sys,collections,bisect
import os
PL='-l' in sys.argv; sys.argv=[a for a in sys.argv if a!='-l']; pre=sys.argv[3] if len(sys.argv)>3 else 'irn'
S=['1','0.9','0.8','0.7','0.5','0.3','0']
def L(b):
  d={}
  for s in S:
    try:
      for l in open(f'r/{pre}_{b}_{s}.j'):
        if l[0]=='{': r=json.loads(l); d[r['id'],r['q'],s]=r
    except FileNotFoundError: pass
  return d
P=collections.defaultdict(list)
for r in map(json.loads,open(os.environ['REF_CURVE'])):
  if r['s']==1: P[r['id']].append((r['q'],r['psnr'],math.log(r['bytes'])))
for l in P.values(): l.sort()
def slope(i,q):
  l=P.get(i)
  if not l or len(l)<2: return .08
  k=min(max(bisect.bisect([a for a,_,_ in l],q),1),len(l)-1); a,b=l[k-1],l[k]
  return min(.2,max(.03,(b[2]-a[2])/(b[1]-a[1]))) if b[1]-a[1]>.05 else .08
A,B=L(sys.argv[1]),L(sys.argv[2])
def cell(D,s,g):
  n=0;b=b0=t=t0=w=w0=0
  for (i,q,ss),r in D.items():
    o=A.get((i,q,'1'))
    if ss!=s or not o or not (('kodak' not in i) if g=='maps' else i.split('__')[0]==g): continue
    n+=1; b+=r['bytes']*math.exp(-slope(i,q)*(r['psnr']-o['psnr'])); b0+=o['bytes']; t+=r['ms']; t0+=o['ms']; w+=r['work']; w0+=o['work']
  return (math.log(t/t0),math.log(b/b0),math.log(w/w0),n) if n else None
print('setting: time, work multiple; same-setting time change; size vs base AT EQUAL TIME')
for g in['maps','kodak']+(sorted({k[0].split('__')[0] for k in A}-{'kodak'}) if PL else []):
  c=sorted(cell(A,s,g)[:2] for s in S if cell(A,s,g))
  def at(x):
    k=min(max(bisect.bisect([u for u,_ in c],x),1),len(c)-1); (x0,y0),(x1,y1)=c[k-1],c[k]; return y0+(x-x0)*(y1-y0)/(x1-x0)
  for s in S:
    m,a=cell(B,s,g),cell(A,s,g)
    if m and a: print(g,s,m[3],'x%.2f x%.2f'%(math.exp(m[0]),math.exp(m[2])),'time %+.2f%% work %+.2f%%'%(100*(math.exp(m[0]-a[0])-1),100*(math.exp(m[2]-a[2])-1)),'size %+.2f%%'%(100*(math.exp(m[1]-at(m[0]))-1)))
