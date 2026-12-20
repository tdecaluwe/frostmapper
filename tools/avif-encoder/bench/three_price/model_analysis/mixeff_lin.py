import os
# TP encode vs the hull of the 16 options forced uniformly on the same tile/q, at the same work counter.
import json,math,collections,statistics,sys
import numpy as np
S=os.environ['TP_SCRATCH']+'/'
info=json.load(open(S+'fact/info.json'))
OPTS=[128,0,1,2,8,9,25,31,32,64,96,98,102,119,127,130]
tp=[json.loads(l) for l in open(sys.argv[1] if len(sys.argv)>1 else S+'irpr5/tp_s.jsonl')]
lat=collections.defaultdict(dict)
for l in open(S+'latir/raw_s.jsonl'):
  r=json.loads(l); lat[(r['id'],r['q'])][r['c']]=r
k={40:0.09,60:0.11,80:0.12}
ex=collections.defaultdict(list); rows=[]
for t in tp:
  key=(t['id'],t['q'])
  if key not in lat or t['q'] not in k: continue
  L=lat[key]; ref=L[128]['psnr']; kk=k[t['q']]
  pts=sorted((L[c]['work'],L[c]['bytes']*math.exp(-kk*(L[c]['psnr']-ref))) for c in OPTS if c in L and c<129)
  front=[]
  for p in pts:
    if not front or p[1]<front[-1][1]: front.append(p)
  # lower convex hull in (log w, R)
  h=[]
  for p in front:
    while len(h)>=2 and (h[-1][1]-h[-2][1])*(p[0]-h[-2][0])>=(p[1]-h[-2][1])*(h[-1][0]-h[-2][0]): h.pop()
    h.append(p)
  w=t['work']; req=t['bytes']*math.exp(-kk*(t['psnr']-ref))
  if w<h[0][0] or w>h[-1][0]: continue
  for a,b in zip(h,h[1:]):
    if a[0]<=w<=b[0]:
      f=(w-a[0])/(b[0]-a[0]); v=a[1]+f*(b[1]-a[1]); break
  e=100*(req/v-1); ex[t['s']].append(e); rows.append((e,info[t['id']]['layer'],t['q'],t['s'],t['id']))
allv=[r[0] for r in rows]
print(f'{len(allv)} TP encodes inside the uniform-16 hull range: mean excess {statistics.mean(allv):+.2f}%, median {statistics.median(allv):+.2f}, p90 {np.percentile(allv,90):+.2f}, share >1% {np.mean(np.array(allv)>1):.2f}')
for s in sorted(ex): print(f'  s{s}: mean {statistics.mean(ex[s]):+.2f}  p90 {np.percentile(ex[s],90):+.2f}  n {len(ex[s])}')
bl=collections.defaultdict(list)
for r in rows: bl[r[1]].append(r[0])
print(' '.join(f'{L}:{statistics.mean(v):+.1f}' for L,v in sorted(bl.items())))
for r in sorted(rows)[-8:]: print('  worst',r)
