import os
# Lattice oracle vs baseline at matched instruction count, per layer and quality (evaluate.py method).
# Lattice config IR = per-tile linear fit of IR on work from the TP encodes (11 speeds) of that tile/q.
import sys, json, math, collections, statistics, glob
import numpy as np
S=os.environ['TP_SCRATCH']
info=json.load(open(sys.argv[1]))
base=[json.loads(l) for l in open(S+'/irb/base_s.jsonl')]
tp=[json.loads(l) for l in open(S+'/irpr5/tp_s.jsonl')]
lat=[json.loads(l) for f in sorted(glob.glob(S+'/latir/raw_s.jsonl')) for l in open(f) if l.startswith('{')]
qs=[40,60,80]
OPTSET=[int(x) for x in os.environ["OPTSET"].split(",")] if os.environ.get("OPTSET") else list(range(129))
B={(r['id'],r['q'],r['s']):r for r in base}
bs=sorted({r['s'] for r in base}); mid=bs[len(bs)//2]
L=collections.defaultdict(dict)
for r in lat:
  if r.get('mask'): continue
  L[(r['id'],r['q'])][r['c']]=r
fitir={}
T=collections.defaultdict(list)
for r in tp: T[(r['id'],r['q'])].append(r)
for key,rs in T.items():
  w=np.array([r['work'] for r in rs]); ir=np.array([r['ir'] for r in rs])
  a,b=np.polyfit(w,ir,1) if np.ptp(w)>0 else (ir.mean()/w.mean(),0)
  fitir[key]=(a,b)
ids=sorted({i for (i,q) in L if (i,q) in fitir})
layers=sorted({info[i]['layer'] for i in ids})
allq=sorted({r['q'] for r in base})
def kof(Lr,q):
  qi=allq.index(q); lo,hi=allq[max(qi-1,0)],allq[min(qi+1,len(allq)-1)]; ks=[]
  for i in ids:
    if info[i]['layer']!=Lr: continue
    a,b=B.get((i,lo,mid)),B.get((i,hi,mid))
    if a and b and abs(b['psnr']-a['psnr'])>0.05:
      v=(math.log(b['bytes'])-math.log(a['bytes']))/(b['psnr']-a['psnr'])
      if v>0: ks.append(v)
  return statistics.median(ks) if ks else 0.1
# psnr for lattice rows: needs scoring; bench prints psnr? fall back to score fields
cells=[]
for Lr in layers:
  tiles=[i for i in ids if info[i]['layer']==Lr]
  for q in qs:
    kk=kof(Lr,q); ref={i:B[(i,q,mid)]['psnr'] for i in tiles}
    req=lambda r,i: r['bytes']*math.exp(-kk*(r['psnr']-ref[i]))
    # per tile lattice points (IR, Req)
    pts={}
    for i in tiles:
      a,b=fitir[(i,q)]
      pts[i]=np.array([[a*L[(i,q)][c]['work']+b, req(L[(i,q)][c],i)] for c in OPTSET if c in L[(i,q)]])
    curve=[]
    for lm in np.exp(np.linspace(math.log(1e-9),math.log(1e-3),200)):
      t=rr=0
      for i in tiles:
        P=pts[i]; j=int(np.argmin(P[:,1]+lm*P[:,0])); t+=P[j,0]; rr+=P[j,1]
      curve.append((t/len(tiles)/1e6,rr))
    curve.sort()
    front=[]
    for p in curve:
      if not front or p[1]<front[-1][1]: front.append(p)
    def at(t):
      if t<front[0][0]: return None
      if t>=front[-1][0]: return front[-1][1]
      for a,b in zip(front,front[1:]):
        if a[0]<=t<=b[0]:
          f=(math.log(t)-math.log(a[0]))/(math.log(b[0])-math.log(a[0])); return a[1]+f*(b[1]-a[1])
    row=[]
    for s in bs:
      rs=[B[(i,q,s)] for i in tiles]; t=statistics.mean(r['ms'] for r in rs); tot=sum(req(r,r['id']) for r in rs)
      v=at(t); row.append(None if v is None else 100*(v/tot-1)); cells.append((Lr,q,s,row[-1]))
    print(f'{Lr:11s} {q:3d} | '+' '.join('  n/a ' if x is None else f'{x:+5.1f} ' for x in row),flush=True)
v=[c[3] for c in cells if c[3] is not None]
print('speeds',bs); print(f'oracle cells {len(v)}: mean {statistics.mean(v):+.2f}%, >1% {sum(x>1 for x in v)}, >2% {sum(x>2 for x in v)}, n/a {sum(c[3] is None for c in cells)}')
