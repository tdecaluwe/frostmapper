# Offline test of a factored (per-knob ladder) model vs the 16 joint options.
import sys, json, math, collections, statistics, zlib, os, re
import numpy as np
S=os.environ['TP_SCRATCH']
src='/home/user/fm/tools/avif-encoder/tiny/src'
QUALITIES=[35,45,55,65,75,85,95]; REF=128
weights=np.array([int(v) for v in re.findall(r'WKW\(\w+, (\d+)\)', open(src+'/three_price_work.inc').read())],dtype=np.int64)
feat={r['id']:np.array(r['f'],float) for r in map(json.loads,open(sys.argv[2]))}
by=collections.defaultdict(dict)
for path in sys.argv[1].split(','):
  for r in map(json.loads,open(path)):
    if r.get('mask') or r['id'] not in feat or r['c']>128: continue
    by[(r['id'],r['q'])][r['c']]=(r['bytes'],r['psnr'],int(sum(int(w)*int(x) for w,x in zip(weights,r['wk'])))/4096)
configs=list(range(129))
complete={k:cs for k,cs in by.items() if all(c in cs for c in configs)}
print(len(complete),'cells')
def slope(t,qi):
  lo,hi=QUALITIES[max(qi-1,0)],QUALITIES[min(qi+1,6)]
  a,b=complete.get((t,lo),{}).get(REF),complete.get((t,hi),{}).get(REF)
  if not a or not b or abs(b[1]-a[1])<0.05: return None
  return (math.log(b[0])-math.log(a[0]))/(b[1]-a[1])
lv=np.array([[c//32,c//8%4,c//2%4,c%2] for c in range(128)])
# design for lattice configs: base(1) + partition 1..3 + chroma 1..3 + luma 1..3 + extras 1  -> 11 indicator columns
def ind(inter):
  cols=[np.ones(128)]
  for d,n in ((0,4),(1,4),(2,4),(3,2)):
    for l in range(1,n): cols.append((lv[:,d]==l).astype(float))
  if inter:
    for d1,d2 in inter:
      for l1 in range(1,4 if d1<3 else 2):
        for l2 in range(1,4 if d2<3 else 2): cols.append(((lv[:,d1]==l1)&(lv[:,d2]==l2)).astype(float))
  return np.array(cols).T   # 128 x K
INTER=[(0,1),(0,2),(0,3),(1,2),(1,3),(2,3)]
tot={}
for qi,q in enumerate(QUALITIES):
  tiles=sorted(t for (t,qq) in complete if qq==q)
  k=statistics.median([s for s in (slope(t,qi) for t in tiles) if s and s>0])
  R=np.array([[complete[(t,q)][c][0]*math.exp(-k*(complete[(t,q)][c][1]-complete[(t,q)][REF][1])) for c in configs] for t in tiles])
  W=np.array([[complete[(t,q)][c][2] for c in configs] for t in tiles])
  F=np.array([feat[t] for t in tiles])
  # 1. structural additivity: per-tile least squares of log(R_c/R_ref) on indicators; regret of decisions from the fit
  out=[]
  for name,inter in (('add',None),('add+pairs',INTER)):
    X=ind(inter); P=np.linalg.pinv(X)
    regs=[]
    for price in (3,1,0.3,0.1,0.03):
      scale=np.median(R[:,REF]/W[:,REF]); mu=price*scale
      tr=to=0
      for i in range(len(tiles)):
        yr=np.log(R[i,:128]/R[i,REF]); yw=np.log(W[i,:128]/W[i,REF])
        hr=X@(P@yr); hw=X@(P@yw)
        cost=R[i]+mu*W[i]
        mod=np.concatenate([R[i,REF]*np.exp(hr)+mu*W[i,REF]*np.exp(hw),[cost[REF]]])
        tr+=cost[int(np.argmin(mod))]; to+=cost.min()
      regs.append(100*(tr/to-1))
    res=np.sqrt(np.mean([np.mean((X@(P@np.log(R[i,:128]/R[i,REF]))-np.log(R[i,:128]/R[i,REF]))**2) for i in range(len(tiles))]))
    spread=np.sqrt(np.mean([np.var(np.log(R[i,:128])) for i in range(len(tiles))]))
    out.append(f'{name}: resid {100*res:.2f}% of spread {100*spread:.2f}%, oracle-additive regret '+' '.join(f'{r:.2f}' for r in regs))
  print(f'q{q}: '+' | '.join(out))
